// The memory browser, through the owner view.

import {
  projectSlug, citationsIn, exportMemories, firstLine, kindOf, sentenceCiting, MEMORY_SORTS, type MemorySort, MEMORY_CAPS,
  ABOUT_USER, type Hit, type Item, type OwnerView, type Pool, type PoolStore,
} from "@lyrica/core";
import type * as Api from "../api.ts";
import { HttpError, route, sendStream, type Request, type Route } from "../http.ts";
import type { Lyricad } from "../lyricad.ts";
import { importMemoryFile, memoryExportInfo, memoryLyricaFile } from "../transfer.ts";
import { historyQuery } from "../history.ts";
import { useCounts } from "../memory-use.ts";
import { DISPLAY_DEFAULTS, author, checkPool, display, linkFor, owner, pick, poolOf, shownPools } from "./shared.ts";
import type { RouteContext } from "./context.ts";

const DISPLAY_DEFAULTS_ALL: Api.Display = { ...DISPLAY_DEFAULTS, showPrivate: true, showGeneral: true, showHidden: true };

function memoryId(o: OwnerView, r: Request): string {
  const id = r.params.id!;
  if (!o[poolOf(r)].get(id)) throw new HttpError(404, `no such memory: ${id}`);
  // A message is read here as short-term memory; it is changed in its thread.
  if (kindOf(id) === "entry") throw new HttpError(405, "a message can only be changed in its thread");
  return id;
}

/**
 * A memory with its lineage. `links` carries a title and first line for every
 * memory or thread the text, `cameFrom` and `usedIn` point at, from the pools
 * `show` shows; a general memory's detail never carries a private one's words,
 * so a private citer keeps its ID and gets no sentence.
 */
function memoryDetail(d: Lyricad, o: OwnerView, pool: Pool, id: string, show: Api.Display = DISPLAY_DEFAULTS_ALL): Api.MemoryDetail {
  const store: PoolStore = o[pool];
  const item = store.get(id, { raw: true });
  if (!item) throw new HttpError(404, `no such memory: ${id}`);
  // What cites it: a citing line shows as its page, once, with that line as the sentence.
  const own: Api.MemoryUse[] = [];
  for (const src of store.usedIn(id)) {
    const citer = store.get(src, { raw: true });
    const at = citer?.kind === "line" && citer.page ? citer.page : src;
    if (at === id || own.some((x) => x.id === at)) continue;
    const sentence = citer && sentenceCiting(citer.text, id);
    own.push({ id: at, ...(sentence ? { sentence } : {}) });
  }
  const other: Api.MemoryUse[] = pool === "general" ? o.private.usedIn(`general/${id}`).map((x) => ({ id: `private/${x}` })) : [];
  // A message came from its thread: the thread is its one source, so the browser can open it there.
  // A page's lines each show the messages they came from; together they are where the page came from.
  const sources = (item.lines ?? []).flatMap((l) => [...l.sources, ...citationsIn(l.text, pool)]);
  const cameFrom = item.kind === "entry" ? [`t:${id.slice(2, id.lastIndexOf("#"))}`] : item.kind === "page" ? [...new Set(sources)].filter((s) => s !== id) : store.cameFrom(id);
  const links: Record<string, Api.MemoryLink> = {};
  for (const ref of new Set([...citationsIn(item.text, pool), ...sources, ...cameFrom, ...own.map((x) => x.id)])) {
    const link = linkFor(o, pool, ref, show);
    if (link) links[ref] = link;
  }
  const users: Api.UserMap = Object.fromEntries(d.services!.users.all().map((u) => [u.id, { displayName: u.profile.displayName, pronouns: u.profile.pronouns }]));
  const { lines, ...rest } = item;
  return {
    item: { pool, ...rest, kind: item.kind as Api.MemoryKind, ...(alwaysRead(item) ? { always: true as const } : {}), ...(lines ? { lines: lines.map((l) => ({ ...l, revisions: store.revisionHistory(l.id, { limit: 0, offset: 0, q: "" }).total })) } : {}) },
    cameFrom,
    usedIn: [...own, ...other],
    links,
    revisions: store.revisionHistory(id, { limit: 2, offset: 0, q: "" }).entries.map((r) => ({ id: r.id, body: r.body, author: r.author, createdAt: r.createdAt })),
    users,
  };
}

/** A page every prompt of its scope reads whole: the page about the user, or a project's main page. */
const alwaysRead = (i: Pick<Item, "kind" | "id" | "project">) => i.kind === "page" && (i.id === ABOUT_USER || (!!i.project && i.id === `p:${projectSlug(i.project)}`));

/** Memory browser, through the owner view. */
export function memoryRoutes(c: RouteContext): Route[] {
  const { d, u } = c;
  return [
    route("GET", `${u}/memory`, (r) => {
      const user = d.userFor(r);
      const show = display(d, user.id);
      // One scope's counts: a pool outside projects, or one of its projects.
      const scope = r.query.get("pool") ? { pool: checkPool(r.query.get("pool")), areas: [r.query.get("project") || null] } : undefined;
      if (scope && !shownPools(show).includes(scope.pool)) throw new HttpError(404, "no such memory");
      return owner(d, user, (o): Api.MemoryOverview => {
        let pages = 0, lines = 0, slept: string | undefined;
        const embedded: Api.MemoryOverview["embedded"] = [];
        for (const pool of shownPools(show)) {
          if (!scope || scope.pool === pool) {
            const c = o[pool].counts(scope?.areas);
            pages += c.pages; lines += c.lines;
          }
          const last = o[pool].listSleepRuns(10).find((run) => run.finishedAt && run.status !== "skipped")?.finishedAt;
          if (last && (!slept || last > slept)) slept = last;
          // Counts only, never text; the model the embedder fills the pool from, also while it is away.
          const embedding = d.services!.models.indexModel(user.id, pool);
          const model = embedding?.model;
          const v = o[pool].vectorCount(model ?? "");
          const reranker = d.services!.models.rerankModel({ userId: user.id, pool, localOnly: pool === "private" });
          embedded.push({ pool, ...(model ? { model: embedding?.displayName ?? model } : {}), done: model ? v.done : 0, total: v.done + v.left, ...(model && v.refused ? { refused: v.refused } : {}), ...(reranker ? { reranker } : {}) });
        }
        return { pages, lines, caps: { ...MEMORY_CAPS }, ...(slept ? { slept } : {}), embedded };
      });
    }),
    route("GET", `${u}/memory/projects`, (r): Api.MemoryProject[] => {
      const user = d.userFor(r);
      const show = display(d, user.id);
      const q = r.query.get("q")?.trim();
      return owner(d, user, (o) => shownPools(show).flatMap((pool) => {
        const grouped = new Map<string, Api.MemoryProject>();
        for (const { project, name, createdAt, page, match } of o[pool].projectPages(show.showHidden, q)) {
          let entry = grouped.get(project);
          if (!entry) {
            const main = { id: `p:${projectSlug(project)}`, title: name, summary: "", lines: 0, updatedAt: createdAt, unsaved: true as const };
            entry = { pool, project, name, main, pages: [], lines: 0, updatedAt: page?.updatedAt ?? createdAt, ...(match ? { match } : {}) };
            grouped.set(project, entry);
          }
          if (!page) continue;
          if (page.id === entry.main.id) entry.main = page;
          else entry.pages.push(page);
          entry.lines += page.lines;
        }
        return [...grouped.values()];
      }));
    }),
    route("GET", `${u}/memory/search`, (r) => {
      const user = d.userFor(r);
      const q = r.query.get("q")?.trim() ?? "";
      const show = r.query.get("all") === "1" ? DISPLAY_DEFAULTS_ALL : display(d, user.id);
      const pools = (r.query.get("pool") ? [checkPool(r.query.get("pool"))] : (["general", "private"] as const))
        .filter((p) => (p === "general" ? show.showGeneral : show.showPrivate));
      const kinds = r.query.get("kinds")?.split(",").filter(Boolean) as Hit["kind"][] | undefined;
      const origin = (r.query.get("origin") ?? undefined) as Api.Origin | undefined;
      const before = r.query.get("before") || undefined;
      const after = r.query.get("after") || undefined;
      const limit = Math.min(100, Number(r.query.get("limit") ?? 30) || 30);
      const offset = Math.max(0, Number(r.query.get("offset") ?? 0) || 0);
      const sortWord = r.query.get("sort") || "changed";
      if (!(MEMORY_SORTS as readonly string[]).includes(sortWord)) throw new HttpError(400, `sort is one of ${MEMORY_SORTS.join(", ")}`);
      const layerWord = !q && kinds?.length === 1 ? kinds[0] : undefined;
      // Only pages have titles: another layer ordered by title reads as last changed.
      const sort = (sortWord === "title" && layerWord !== "page" ? "changed" : sortWord) as MemorySort;
      const layer = !q && kinds?.length === 1 && ["page", "wake", "journal", "entry"].includes(kinds[0]!) ? kinds[0] as "page" | "wake" | "journal" | "entry" : undefined;
      const toHit = (pool: Pool, h: Hit, item: Item | undefined): Api.MemoryHit => ({
        pool, id: h.id, kind: h.kind, snippet: h.snippet, score: h.score, ...(h.origin ? { origin: h.origin } : {}),
        // A line is shown under its page's title.
        ...(h.page ? { page: h.page } : {}), ...(h.title ?? item?.title ? { title: h.title ?? item!.title } : {}), ...(item ? { updatedAt: item.updatedAt } : {}),
      });
      const listed = (pool: Pool, i: Item): Api.MemoryHit => ({ ...toHit(pool, { id: i.id, kind: i.kind, snippet: i.kind === "page" ? i.summary || firstLine(i.text) : firstLine(i.text), score: 0, origin: i.origin, author: i.author }, i), createdAt: i.createdAt, ...(alwaysRead(i) ? { always: true as const } : {}) });
      // `project=` (empty) is outside projects; a project's ID, that project; absent, every page.
      const areas = r.query.has("project") ? [r.query.get("project") || null] : undefined;
      return owner(d, user, (o) => {
        // One layer in another order: each pool's first offset + limit, merged in the same order, then the page.
        if (layer && layer !== "entry" && (sort !== "changed" || offset)) {
          const uses = sort === "used" ? useCounts(o, pools) : undefined;
          const items = pools.flatMap((pool) => o[pool].listMemories(layer, { limit: offset + limit, sort, ...(uses ? { uses: uses[pool] } : {}), origin, ...(areas ? { areas } : {}) }).map((i) => ({ pool, i })));
          const key = ({ pool, i }: { pool: Pool; i: Item }) => ({ changed: i.updatedAt, added: i.createdAt, oldest: i.createdAt, used: uses?.[pool][i.id] ?? 0, title: (i.title ?? "").toLowerCase() })[sort];
          const desc = sort === "changed" || sort === "added" || sort === "used";
          items.sort((a, b) => {
            const x = key(a), y = key(b);
            const c = x < y ? -1 : x > y ? 1 : 0;
            return (desc ? -c : c) || (sort === "used" ? b.i.updatedAt.localeCompare(a.i.updatedAt) : 0);
          });
          return items.slice(offset, offset + limit).map(({ pool, i }) => listed(pool, i));
        }
        const hits = pools.flatMap((pool): Api.MemoryHit[] => {
          const store = o[pool];
          // The Recent layer: logged messages sleep hasn't covered yet, the browser's short-term memory.
          if (layer === "entry") return store.recentEntries({ limit, before, after, oldest: sort === "oldest" }).map((i) => listed(pool, i));
          if (layer) return store.listMemories(layer, { limit, before, origin, ...(areas ? { areas } : {}) }).map((i) => listed(pool, i));
          if (!q) return store.userIntroduced().map((id) => store.get(id)).filter((x): x is Item => !!x).map((i) => listed(pool, i));
          // The owner reads every area of the pool: lines and messages, by words.
          return store.search(q, { kinds, limit: limit * 2 })
            .filter((h) => !origin || h.origin === origin)
            .map((h) => toHit(pool, h, h.kind === "line" ? store.get(h.id) : undefined));
        });
        if (q) hits.sort((a, b) => b.score - a.score);
        else if (layer === "entry" && sort === "oldest") hits.sort((a, b) => (a.updatedAt ?? "").localeCompare(b.updatedAt ?? ""));
        else hits.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
        return hits.slice(0, limit);
      });
    }),
    route("GET", `${u}/memory/find`, async (r): Promise<Api.MemoryFind> => {
      const user = d.userFor(r);
      const q = r.query.get("q")?.trim() ?? "";
      const pool = checkPool(r.query.get("pool"));
      if (!shownPools(display(d, user.id)).includes(pool)) throw new HttpError(404, "no such memory");
      if (!q) return { lines: [], threads: [], wordsOnly: false };
      const areas = [r.query.get("project") || null];
      // By meaning too, when the model the pool's vectors were made with answers in a few seconds; Private's is a local
      // one. Without it, searched by words only, and the page says so.
      const vector = (await d.services!.models.queryVectors({ userId: user.id, pool, localOnly: pool === "private" }, q, [pool], { timeoutMs: 8_000 }))[pool];
      if (vector) {
        const o = d.services!.memory.openOwnerView(user.id);
        try { await o[pool].warmVectors(vector.model); } finally { o.close(); }
      }
      return owner(d, user, (o) => {
        const store = o[pool];
        const hits = store.search(q, { kinds: ["line", "entry"], areas, limit: 40, ...(vector ? { vector } : {}) });
        const hit = (h: Hit): Api.MemoryHit => {
          const thread = h.kind === "entry" ? store.getThread(h.id.slice(2, h.id.lastIndexOf("#"))) : undefined;
          const title = h.kind === "line" ? h.title : thread?.title;
          return { pool, id: h.id, kind: h.kind, snippet: h.snippet, score: h.score, ...(h.origin ? { origin: h.origin } : {}), ...(h.page ? { page: h.page } : {}), ...(title ? { title } : {}), ...(h.at ? { updatedAt: h.at } : {}) };
        };
        return { lines: hits.filter((h) => h.kind === "line").map(hit), threads: hits.filter((h) => h.kind === "entry").map(hit), wordsOnly: !vector };
      });
    }),
    route("GET", `${u}/memory/:pool/marked`, (r): Api.MemoryMarked[] => {
      const user = d.userFor(r), pool = poolOf(r);
      if (!shownPools(display(d, user.id)).includes(pool)) throw new HttpError(404, "no such memory");
      const ids = (r.query.get("ids") ?? "").split(",").map((x) => x.trim()).filter(Boolean).slice(0, 50);
      return owner(d, user, (o) => ids.flatMap((id): Api.MemoryMarked[] => {
        const store = o[pool], kind = kindOf(id);
        if (kind === "line") {
          const line = store.get(id), page = line?.page ? store.get(line.page) : undefined;
          return line && page ? [{ id, kind, page: page.id, title: page.title ?? "", text: line.text }] : [];
        }
        if (kind === "page") {
          const page = store.get(id);
          return page ? [{ id, kind, title: page.title ?? "", text: page.summary ?? "" }] : [];
        }
        if (kind === "entry") {
          const entry = store.get(id), thread = store.getThread(id.slice(2, id.lastIndexOf("#")));
          return entry && thread ? [{ id, kind, title: thread.title ?? "", text: firstLine(entry.text) }] : [];
        }
        if (id.startsWith("t:")) {
          const thread = store.getThread(id.slice(2));
          return thread ? [{ id, kind: "thread", title: thread.title ?? "", text: "" }] : [];
        }
        return [];
      }));
    }),
    route("POST", `${u}/memory/:pool/:id/lines`, async (r) => {
      const user = d.userFor(r);
      const { text } = await r.json<Api.NewLine>();
      if (typeof text !== "string") throw new HttpError(400, "text is the line's words");
      return owner(d, user, (o) => {
        const store = o[poolOf(r)], id = r.params.id!;
        if (kindOf(id) !== "page" || !store.get(id, { raw: true })) throw new HttpError(404, "no such memory");
        // A cap passed is said in the store's own words.
        try { store.addLine(id, text, { author: author(user) }); } catch (err) { throw new HttpError(409, (err as Error).message); }
        return memoryDetail(d, o, poolOf(r), id);
      });
    }),
    route("POST", `${u}/memory/:pool/pages`, async (r) => {
      const user = d.userFor(r);
      const p = await r.json<Api.NewPage>();
      return owner(d, user, (o) => {
        const store = o[poolOf(r)];
        try {
          const id = store.atomic(() => {
            const page = store.createPage({ title: String(p.title ?? ""), summary: String(p.summary ?? ""), ...(p.slug ? { slug: String(p.slug) } : {}), ...(p.project ? { project: String(p.project) } : {}) }, author(user));
            if (String(p.text ?? "").trim()) store.edit(page, { text: String(p.text) }, author(user));
            return page;
          });
          return memoryDetail(d, o, poolOf(r), id);
        } catch (err) {
          if (err instanceof HttpError) throw err;
          // A taken slug, or a cap: said in the store's own words.
          throw new HttpError(409, (err as Error).message);
        }
      });
    }),
    // Export and import (docs/memory.md): Markdown built in memory and sent to the browser, never written here.
    route("POST", `${u}/memory/export`, async (r): Promise<Api.MemoryExport> => {
      const user = d.userFor(r);
      const body = await r.json<Api.MemoryExportRequest>();
      const shown = shownPools(display(d, user.id));
      // Picked pages and lines, as Markdown for the terminal (`lyrica mem export`).
      if (!Array.isArray(body?.items) || !body.items.length) throw new HttpError(400, "items lists the pages and lines to export");
      const items = body.items.map((i) => ({ pool: checkPool(i?.pool), id: String(i?.id ?? "") }));
      if (items.some((i) => !shown.includes(i.pool))) throw new HttpError(404, "no such memory");
      return owner(d, user, (o) => exportMemories(o, items));
    }),
    route("GET", `${u}/memory/export`, (r): Api.MemoryExportInfo => {
      const user = d.userFor(r);
      const pool = checkPool(r.query.get("pool"));
      if (!shownPools(display(d, user.id)).includes(pool)) throw new HttpError(404, "no such memory");
      return memoryExportInfo(d, user, pool);
    }),
    // The Memory page's Export…: a pool's pages outside projects as a Lyrica file of pages only, saved as it arrives.
    route("GET", `${u}/memory/export/lyrica`, (r) => {
      const user = d.userFor(r);
      const pool = checkPool(r.query.get("pool"));
      if (!shownPools(display(d, user.id)).includes(pool)) throw new HttpError(404, "no such memory");
      const file = memoryLyricaFile(d, user, pool);
      r.res.writeHead(200, {
        "content-type": "application/gzip", "cache-control": "no-store", "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
        "content-security-policy": "default-src 'none'", "x-content-type-options": "nosniff",
      });
      sendStream(file.stream, r.res);
      return undefined;
    }),
    route("POST", `${u}/memory/import`, async (r): Promise<Api.MemoryImportResult> => {
      const user = d.userFor(r);
      d.refuseWhileDraining();
      const pool = r.query.get("pool") ? checkPool(r.query.get("pool")) : undefined;
      return importMemoryFile(d, user, r.req, { ...(pool ? { pool } : {}) });
    }),
    route("POST", `${u}/memory/:pool/forget`, async (r) => {
      const user = d.userFor(r);
      const { ids } = await r.json<Api.ForgetTopic>();
      if (!Array.isArray(ids)) throw new Error("ids is a list of memory IDs");
      owner(d, user, (o) => o[poolOf(r)].deleteMany(ids.map(String), author(user)));
      return { ok: true };
    }),
    route("GET", `${u}/memory/journal/history`, (r): Api.HistoryPage<Api.MemoryHit> => {
      const user = d.userFor(r), opts = historyQuery(r.query);
      const pools = shownPools(display(d, user.id)).filter((p) => !r.query.get("pool") || p === checkPool(r.query.get("pool")));
      return owner(d, user, (o) => {
        const pages = pools.map((pool) => {
          const page = o[pool].journalHistory({ ...opts, offset: 0, limit: Math.min(Number.MAX_SAFE_INTEGER, opts.offset + opts.limit) });
          return { total: page.total, entries: page.entries.map((item): Api.MemoryHit => ({ pool, id: item.id, kind: "journal", snippet: firstLine(item.text), score: 0, origin: "sleep", updatedAt: item.updatedAt })) };
        });
        return { total: pages.reduce((n, page) => n + page.total, 0), entries: pages.flatMap((page) => page.entries)
          .sort((a, b) => b.updatedAt!.localeCompare(a.updatedAt!) || b.id.localeCompare(a.id) || a.pool.localeCompare(b.pool)).slice(opts.offset, opts.offset + opts.limit) };
      });
    }),
    route("GET", `${u}/memory/:pool/:id/history`, (r): Api.MemoryHistory => {
      const user = d.userFor(r), pool = poolOf(r), id = r.params.id!, show = display(d, user.id);
      if (!shownPools(show).includes(pool)) throw new HttpError(404, "no such memory");
      const opts = historyQuery(r.query);
      return owner(d, user, (o) => {
        const detail = memoryDetail(d, o, pool, id, show);
        const page = o[pool].revisionHistory(id, opts);
        // Older citations need the same pool/display restrictions as the current text; a line's version names its thread.
        for (const revision of page.entries) for (const ref of [...citationsIn(revision.body.text, pool), ...(revision.body.thread ? [`t:${revision.body.thread}`] : [])]) {
          const link = linkFor(o, pool, ref, show);
          if (link) detail.links[ref] = link;
        }
        return { ...page, detail };
      });
    }),
    route("GET", `${u}/memory/:pool/:id`, (r) => { const user = d.userFor(r); return owner(d, user, (o) => memoryDetail(d, o, poolOf(r), r.params.id!, display(d, user.id))); }),
    route("PATCH", `${u}/memory/:pool/:id`, async (r) => {
      const user = d.userFor(r);
      const change = pick(await r.json<Api.MemoryEdit>(), ["text", "title", "summary"]);
      return owner(d, user, (o) => {
        // A refusal (a cap, with what to merge or shorten) is said in the store's own words.
        try { o[poolOf(r)].edit(memoryId(o, r), change, author(user)); } catch (err) { if (err instanceof HttpError) throw err; throw new HttpError(409, (err as Error).message); }
        return memoryDetail(d, o, poolOf(r), r.params.id!);
      });
    }),
    route("POST", `${u}/memory/:pool/:id/restore`, async (r) => {
      const user = d.userFor(r);
      const { revision } = await r.json<Api.MemoryRestore>();
      return owner(d, user, (o) => {
        o[poolOf(r)].restore(memoryId(o, r), Number(revision), author(user));
        return memoryDetail(d, o, poolOf(r), r.params.id!);
      });
    }),
    route("DELETE", `${u}/memory/:pool/:id`, (r) => {
      const user = d.userFor(r);
      owner(d, user, (o) => o[poolOf(r)].delete(memoryId(o, r), author(user)));
      return { ok: true };
    }),

  ];
}
