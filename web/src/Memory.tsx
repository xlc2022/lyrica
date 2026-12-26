// The Memory page (docs/ux.md, docs/memory.md): one scope at a time (General, Private, or a project),
// its pages listed beside the page being read, each page its short lines with the message each came from, and
// every line edited, restored or deleted in place. Everything comes from the owner view through lyricad; text lives
// in React state, never in browser storage.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Components } from "react-markdown";
import {
  del, get, patch, post, threadPath, u,
  type Display, type MemoryDetail, type MemoryExportInfo, type MemoryFind, type MemoryHistory, type MemoryHit, type MemoryItem, type MemoryLink, type MemoryOverview, type MemoryProject, type MemoryRevision, type Pool, type ThreadSummary, type UserMap,
} from "./api.ts";
import { HistoryHead, HistoryList } from "./History.tsx";
import { Icon } from "./icons.tsx";
import { JUMP_KEY, keep } from "./links.ts";
import { KIND_WORD, dateWord, linkCitations, longDate, plainWords, poolWord, wordDiff, type Word } from "./memory.ts";
import { OtherPages, ProjectIndex, useProjectIndex } from "./MemoryProjects.tsx";
import { fromEditable, readable, readableLinks, toEditable } from "./mentions.ts";
import { go, href, type Route } from "./route.ts";
import { Main, PageHead, usePanel, type ShellContext } from "./Shell.tsx";
import { ImportMemory } from "./Transfer.tsx";
import { clock, composing, ConfirmDialog, dateText, Dialog, ErrorText, hidden, Prose, useAction, useDismiss, useLoad, usePhone } from "./ui.tsx";

/** A scope: a pool outside projects, or one project of it. */
export interface Scope { pool: Pool; project?: string }
type Layer = "page" | "wake" | "journal";
const LAYERS: { layer: Layer; label: string }[] = [{ layer: "page", label: "Pages" }, { layer: "wake", label: "WAKE" }, { layer: "journal", label: "Journal" }];
type Sort = "changed" | "title";
const SORTS: { sort: Sort; label: string }[] = [{ sort: "changed", label: "Last changed" }, { sort: "title", label: "Title" }];
const LIST_SIZE = 100;
/** MEMORY_CAPS until the overview answers. */
const CAPS = { line: 500, page: 16000, about: 16000, index: 25000 };
const ABOUT_USER = "p:about-user";

/** Titles of pages read in this visit, for the panel's breadcrumb; nothing of a memory's text. */
const TITLES = new Map<string, string>();
export const memoryTitle = (pool: Pool, id: string) => TITLES.get(`${pool}/${id}`);

/** "13 Dec 09:12": the day and the time, the way the rest of the interface says them. */
const stamp = (iso: string) => `${dateText(iso, { day: "numeric", month: "short" })} ${clock(iso)}`;
const plural = (n: number, one: string, many = `${one}s`) => <><span className="num">{n.toLocaleString()}</span> {n === 1 ? one : many}</>;
/** A page's size as the store counts it: each line as "- text", one per row. */
const pageSize = (lines: readonly { text: string }[]) => lines.reduce((n, l, i) => n + l.text.length + 2 + (i ? 1 : 0), 0);
const sameScope = (a: Scope, b: Scope) => a.pool === b.pool && (a.project ?? "") === (b.project ?? "");
const scopeQuery = (s: Scope) => `pool=${s.pool}&project=${encodeURIComponent(s.project ?? "")}`;

/** Who wrote a version: you, another user by name, sleep, or the agent. */
function authorWord(author: string, userId: string, users: UserMap): string {
  const who = /^user:(.+)$/.exec(author)?.[1];
  if (who) return who === userId ? "you" : users[who]?.displayName ?? "another user";
  return author === "sleep" ? "sleep" : "the agent";
}

/** Every project of the thread list, children's included, for a link back to the project. */
function projectsOf(threads: ThreadSummary[]): ThreadSummary[] {
  return threads.flatMap((t) => [...(t.project ? [t] : []), ...projectsOf(t.children)]);
}

/** The words of `query` marked in `text`, as a search hit shows them. */
function Marked({ text, query }: { text: string; query: string }) {
  const words = query.toLowerCase().split(/\s+/).map((w) => w.replace(/[^\p{L}\p{N}]/gu, "")).filter((w) => w.length > 1);
  if (!words.length) return <>{text}</>;
  const parts: ReactNode[] = [];
  // Whole words only, checked one by one: no pattern runs over the text.
  for (const [i, piece] of (text.match(/[\p{L}\p{N}]+|[^\p{L}\p{N}]+/gu) ?? []).entries()) {
    const lower = piece.toLowerCase();
    parts.push(words.some((w) => lower.startsWith(w)) ? <mark key={i}>{piece}</mark> : piece);
  }
  return <>{parts}</>;
}

export function Memory({ ctx, pool, id, project, projects }: { ctx: ShellContext; pool?: Pool; id?: string; project?: string; projects?: true }) {
  const userId = ctx.user.id;
  const display = ctx.me.display;
  const inPanel = !!usePanel();
  const phone = usePhone();
  const firstPool: Pool = pool ?? (display.showGeneral || !display.showPrivate ? "general" : "private");
  const [edits, setEdits] = useState(0);
  const edited = useCallback(() => setEdits((n) => n + 1), []);
  // A citation names just a pool and an item. Let the item locate its project before offering scope actions.
  const [opened, setOpened] = useState<Scope & { id?: string }>();
  const onScope = useCallback((s: Scope) => setOpened((was) => was && was.id === id && sameScope(was, s) ? was : { ...s, id }), [id]);
  const resolved = !id || (opened?.id === id && opened.pool === pool);
  const [making, setMaking] = useState<Scope>();
  const wanted = id && opened?.pool === pool ? opened?.project : project;
  const browsing = !inPanel && !!(projects || wanted || (id && !resolved && opened?.project));
  const index = useProjectIndex(ctx, browsing, edits);
  // Keep the page being read through a resort or a live update. Only pick the first row if it left the results.
  const preview = projects && !phone ? index.rows.find(({ p }) => opened && sameScope(p, opened)) ?? index.rows[0] : undefined;
  const selected = making ? index.all.find((p) => sameScope(p, making)) : preview?.p ??
    (wanted && resolved ? index.all.find((p) => p.pool === pool && p.project === wanted) : undefined);
  const scope: Scope = { pool: selected?.pool ?? firstPool, project: selected?.project ?? wanted };
  const current = id ?? preview?.id ?? selected?.main.id;
  const [searching, setSearching] = useState(false);
  useEffect(() => { setMaking(undefined); setSearching(false); }, [id, pool, project, projects]);
  const [dialog, setDialog] = useState<{ localOnly: number } | { file: File }>();
  const [run, , exportError] = useAction();
  const picker = useRef<HTMLInputElement>(null);
  const plain = resolved && !browsing && !inPanel && !hidden(display, firstPool);
  const overview = useLoad(async () => plain ? get<MemoryOverview>(`${u(userId, "memory")}?${scopeQuery(scope)}`) : undefined,
    [userId, plain, scope.pool, scope.project], [edits, ctx.changed]);
  const caps = overview.data?.caps ?? CAPS;
  const newPage = () => setMaking(scope);
  const reading = !!(current || making || project);
  const detail = hidden(display, scope.pool) ? <p className="muted empty">{poolWord(scope.pool)} hidden. Shown from the Sort menu of the thread list.</p>
    : making ? <NewPage userId={userId} scope={making} onDone={(made) => { setMaking(undefined); if (made) { edited(); go({ page: "memory", userId, pool: made.pool, id: made.id }); } }} />
    : current ? <Reader key={`${scope.pool}/${current}`} ctx={ctx} pool={scope.pool} id={current} caps={caps} onScope={onScope} onEdited={edited}
        projectInfo={selected} onNew={newPage} />
    : project && index.error ? <ErrorText error={index.error} />
    : <p className="muted empty">{project ? index.loading ? "Loading…" : "Project memory unavailable." : browsing ? "" : "No page open."}</p>;

  if (inPanel) {
    return (
      <Main className="main memory">
        <PageHead ctx={ctx} title="Memory" />
        <div className="mem-read">{detail}</div>
      </Main>
    );
  }
  const facts = plain && overview.data && <>{plural(overview.data.pages, "page")} · {plural(overview.data.lines, "line")}</>;
  const back: Route = browsing ? { page: "memory", userId, projects: true } : { page: "memory", userId, pool: firstPool };
  return (
    <Main className="main memory">
      <PageHead ctx={ctx} title="Memory" facts={facts}>
        {!(phone && reading) && <div className="seg mem-tabs" role="group" aria-label="Scope">
          {(["general", "private"] as const).map((p) => !hidden(display, p) && (
            <button type="button" className={p} key={p} aria-pressed={!browsing && firstPool === p}
              onClick={() => go({ page: "memory", userId, pool: p })}>{poolWord(p)}</button>
          ))}
          <button type="button" aria-pressed={browsing} onClick={() => go({ page: "memory", userId, projects: true })}>Projects</button>
        </div>}
        <div className="head-actions mem-actions">
          {resolved && selected && !making && <button type="button" className="icon sm" aria-label="Search project memory" title="Search project memory"
            onClick={() => setSearching(true)}><Icon name="search" /></button>}
          {!making && (plain || (resolved && selected)) &&
            <button type="button" className="sm mem-new" aria-label="New page" title="New page" onClick={newPage}><Icon name="plus" /><span className="long">New page</span></button>}
          {/* A project's memory travels in the project's own export. */}
          {plain && (
            <MoreMenu label="Memory actions">
              <button type="button" role="menuitem" onClick={() => void run(async () => setDialog(await get<MemoryExportInfo>(`${u(userId, "memory", "export")}?pool=${scope.pool}`)))}>Export…</button>
              <button type="button" role="menuitem" onClick={() => picker.current?.click()}>Import…</button>
            </MoreMenu>
          )}
          <input ref={picker} type="file" hidden aria-label="Memory file" accept=".lyrica"
            onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) setDialog({ file: f }); }} />
        </div>
      </PageHead>
      <ErrorText error={exportError} />
      <div className="mem" data-reading={reading}>
        {browsing ? <ProjectIndex userId={userId} index={index} selected={selected} />
          : !hidden(display, firstPool) && <Browse key={firstPool} ctx={ctx} scope={scope} current={id} edits={edits} />}
        <div className="mem-read" key={making ? "new" : current}>
          {reading && !making && <a className="sm mem-back" aria-label={browsing ? "Projects" : "Memory"} href={href(back)}><Icon name="back" />{browsing ? "Projects" : "Memory"}
              {browsing && scope.pool === "private" && <span className="mp-private"><Icon name="lock" /> Private</span>}</a>}
          {detail}
        </div>
      </div>
      {searching && selected && (
        <Dialog labelledBy="search-project" className="mp-dialog" onCancel={() => setSearching(false)} onSubmit={() => {}}>
          <h2 id="search-project">Search project memory</h2>
          <div onClick={(e) => { if ((e.target as Element).closest("a")) setSearching(false); }}>
            <Browse ctx={ctx} scope={scope} current={current} edits={edits} />
          </div>
          <div className="actions"><button type="button" onClick={() => setSearching(false)}>Close</button></div>
        </Dialog>
      )}
      {dialog && "localOnly" in dialog && <ExportMemory userId={userId} pool={scope.pool} localOnly={dialog.localOnly} counts={overview.data} onClose={() => setDialog(undefined)} />}
      {dialog && "file" in dialog && <ImportMemory userId={userId} file={dialog.file} onImported={edited} onClose={() => setDialog(undefined)} />}
    </Main>
  );
}

/** The browse pane: search, the layer segment, Sort, and the list in its groups. */
function Browse({ ctx, scope, current, edits }: { ctx: ShellContext; scope: Scope; current?: string; edits: number }) {
  const userId = ctx.user.id;
  const { display } = ctx.me;
  const [q, setQ] = useState("");
  const [query, setQuery] = useState("");
  const [layer, setLayer] = useState<Layer>("page");
  const [sort, setSort] = useState<Sort>("changed");
  useEffect(() => { const t = setTimeout(() => setQuery(q.trim()), 250); return () => clearTimeout(t); }, [q]);
  const shown = query ? undefined : layer;
  const list = useLoad(async () => {
    if (!shown) return [];
    const params = `kinds=${shown}&pool=${scope.pool}&limit=${LIST_SIZE}${shown === "page" ? `&project=${encodeURIComponent(scope.project ?? "")}${sort === "title" ? "&sort=title" : ""}` : ""}`;
    return get<MemoryHit[]>(`${u(userId, "memory", "search")}?${params}`);
  }, [userId, scope.pool, scope.project, shown, sort, display.showGeneral, display.showPrivate, edits], [ctx.changed]);
  const found = useLoad(async () => (query ? get<MemoryFind>(`${u(userId, "memory", "find")}?q=${encodeURIComponent(query)}&${scopeQuery(scope)}`) : undefined),
    [userId, query, scope.pool, scope.project, edits]);

  const row = (h: MemoryHit) => (
    <a key={`${h.pool}/${h.id}`} href={href({ page: "memory", userId, pool: h.pool, id: h.id })} aria-current={current === h.id ? "true" : undefined}>
      <span className="t"><span>{h.kind === "wake" ? "WAKE" : h.kind === "journal" ? longDate(h.updatedAt ?? "") : h.title}</span>{h.updatedAt && <span className="when num">{dateWord(h.updatedAt)}</span>}</span>
      {h.snippet && <span className="s">{h.snippet}</span>}
    </a>
  );
  // The journal shows its newest entry; Show all opens the rest on Journal history.
  const all = list.data ?? [];
  const rows = layer === "journal" ? all.slice(0, 1) : all;
  const always = rows.filter((h) => h.always), others = rows.filter((h) => !h.always);
  return (
    <section className="mem-pane" aria-label="Browse memory">
      <input type="search" autoFocus={!!scope.project} aria-label="Search memory" placeholder="Search memory" value={q} onChange={(e) => setQ(e.target.value)} />
      {found.data?.wordsOnly && (
        <p className="warnline" role="status">Embeddings model not answering. Searching by words only. <a href={href({ page: "models", userId, tab: "tasks" })}>Models</a></p>
      )}
      {!query && !scope.project && (
        <div className="seg" role="group" aria-label="Layer">
          {LAYERS.map((l) => <button key={l.layer} type="button" aria-pressed={layer === l.layer} onClick={() => setLayer(l.layer)}>{l.label}</button>)}
        </div>
      )}
      {!query && layer === "page" && (
        <label className="mem-sort">Sort
          <select value={sort} onChange={(e) => setSort(e.target.value as Sort)}>{SORTS.map((o) => <option key={o.sort} value={o.sort}>{o.label}</option>)}</select>
        </label>
      )}
      <ErrorText error={list.error || found.error} />
      {query ? (
        <div className="mem-list" aria-label="Search results">
          {found.data && <>
            <div className="eyebrow">{plural(found.data.lines.length, "line")}</div>
            {found.data.lines.map((h) => (
              <a key={h.id} href={href({ page: "memory", userId, pool: h.pool, id: h.id })} aria-current={current === h.id ? "true" : undefined}>
                <span className="t"><span>{h.title}</span>{h.updatedAt && <span className="when num">{dateWord(h.updatedAt)}</span>}</span>
                <span className="hit"><Marked text={h.snippet} query={query} /></span>
              </a>
            ))}
            <div className="eyebrow">{plural(found.data.threads.length, "thread")}</div>
            {found.data.threads.map((h) => <ThreadHit key={h.id} userId={userId} hit={h} query={query} />)}
          </>}
        </div>
      ) : (
        <div className="mem-list" aria-label={LAYERS.find((l) => l.layer === layer)!.label}>
          {layer === "page" && always.length > 0 && <><div className="eyebrow">Always read</div>{always.map(row)}</>}
          {layer === "page" && always.length > 0 && others.length > 0 && <div className="eyebrow">Pages</div>}
          {others.map(row)}
          {list.data && !rows.length && <p className="muted empty">{layer === "wake" ? "No WAKE yet." : layer === "journal" ? "No journal yet." : "No pages yet."}</p>}
          {layer === "journal" && rows.length > 0 && <HistoryHead to={{ page: "history", userId, kind: "journal", pool: scope.pool }} count={all.length} />}
        </div>
      )}
    </section>
  );
}

/** A thread's message found by search: its thread's title and the message, opening the thread at it. */
function ThreadHit({ userId, hit, query }: { userId: string; hit: MemoryHit; query: string }) {
  const at = /^e:(.+)#(\d+)$/.exec(hit.id);
  if (!at) return null;
  const [, threadId, n] = at;
  return (
    <a href={href({ page: "thread", userId, pool: hit.pool, threadId: threadId! })} onClick={() => keep(JUMP_KEY, { base: threadPath(userId, hit.pool, threadId!), n: Number(n) })}>
      <span className="t"><span>{hit.title || "Untitled"}</span>{hit.updatedAt && <span className="when num">{dateWord(hit.updatedAt)}</span>}</span>
      <span className="hit"><Marked text={hit.snippet} query={query} /></span>
    </a>
  );
}

/** What the address opens: a page (or a line, on its page), WAKE or a journal entry. */
function Reader({ ctx, pool, id, caps, onScope, onEdited, projectInfo, onNew }: { projectInfo?: MemoryProject; onNew: () => void; ctx: ShellContext; pool: Pool; id: string; caps: MemoryOverview["caps"]; onScope: (s: Scope) => void; onEdited: () => void }) {
  const userId = ctx.user.id;
  const { display } = ctx.me;
  // A project can be browsed before its first memory is saved.
  const blank = projectInfo?.main.unsaved && projectInfo.main.id === id ? projectInfo : undefined;
  const d = useLoad(async () => {
    if (blank) {
      const { title, updatedAt } = blank.main;
      const detail: MemoryDetail = {
        item: { kind: "page", pool, id, project: blank.project, always: true, title, summary: "", text: "", createdAt: updatedAt, updatedAt },
        cameFrom: [], usedIn: [], links: {}, revisions: [], users: {},
      };
      return { detail, focus: undefined };
    }
    // A line opens its page, at the line.
    const first = await get<MemoryDetail>(u(userId, "memory", pool, id));
    return first.item.kind === "line" && first.item.page ? { detail: await get<MemoryDetail>(u(userId, "memory", pool, first.item.page)), focus: id } : { detail: first, focus: undefined };
  }, [userId, pool, id, display.showGeneral, display.showPrivate, blank?.project, blank?.main.title], [ctx.changed]);
  const item = d.data?.detail.item;
  useEffect(() => { if (item) onScope({ pool: item.pool, ...(item.project ? { project: item.project } : {}) }); }, [item?.pool, item?.project, onScope]);
  useEffect(() => { if (item?.kind === "page" && item.title) TITLES.set(`${pool}/${id}`, readable(item.title, d.data!.detail.users)); }, [item?.title, pool, id]);
  if (/^no such memory/i.test(d.error)) return <p className="muted empty">Deleted.</p>;
  if (!d.data || !item) return <ErrorText error={d.error} />;
  const set = (detail: MemoryDetail) => { d.set({ detail, focus: d.data!.focus }); onEdited(); };
  if (item.kind === "page") return <PageView ctx={ctx} projectInfo={projectInfo} onNew={onNew} detail={d.data.detail} focus={d.data.focus} caps={caps} onChange={set} onDeleted={() => { onEdited(); go({ page: "memory", userId, pool: item.pool, ...(item.project ? { project: item.project } : {}) }); }} />;
  return <TextView ctx={ctx} detail={d.data.detail} onChange={set} onDeleted={() => { onEdited(); go({ page: "memory", userId, pool: item.pool }); }} />;
}

const hasSource = (line: Line) => line.sources.some((id) => id.startsWith("e:"));
const sourceWarning = "The source messages stay in their threads. The agent won't save new memories from them.";

/** One page: its head, its facts, its lines and Add line. */
function PageView({ ctx, detail, focus, caps, onChange, onDeleted, projectInfo, onNew }: { projectInfo?: MemoryProject; onNew: () => void; ctx: ShellContext; detail: MemoryDetail; focus?: string; caps: MemoryOverview["caps"]; onChange: (d: MemoryDetail) => void; onDeleted: () => void }) {
  const userId = ctx.user.id;
  const { item, users } = detail;
  const lines = item.lines ?? [];
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [adding, setAdding] = useState(false);
  const [run, busy, error] = useAction();
  const path = u(userId, "memory", item.pool, item.id);
  const project = item.project ? projectsOf(ctx.threads).find((t) => t.id === item.project && t.pool === item.pool) : undefined;
  // A project's main page holds its instructions too: it goes only with the project.
  const main = !!item.project && !!item.always;
  const standalone = !usePanel();
  const child = !!item.project && !main;
  const unsaved = main && projectInfo?.main.unsaved;
  const create = (change: { title: string; summary: string } | { text: string }) => post<MemoryDetail>(u(userId, "memory", item.pool, "pages"),
    { project: item.project, slug: item.id.slice(2), title: item.title, summary: "", text: "", ...change });
  const cap = item.id === ABOUT_USER ? caps.about : caps.page;
  const title = readable(item.title ?? "", users);
  return (
    <article className="mem-item" aria-labelledby="mem-title">
      {standalone && <div className="mp-crumb">
        {child ? <a href={href({ page: "memory", userId, pool: item.pool, project: item.project })}>
          <Icon name="back" />{projectInfo?.main.title || project?.title || "Project memory"}
        </a> : main ? <a className="mp-home" href={href({ page: "project", userId, pool: item.pool, threadId: item.project!, section: "project" })}>
          <Icon name="folder" />Project memory{projectInfo?.name && projectInfo.name !== title ? ` · ${projectInfo.name}` : ""}
        </a> : <span className="mp-home"><Icon name="memory" />{poolWord(item.pool)} memory</span>}
        {item.project && item.pool === "private" && <span className="mp-private"><Icon name="lock" />Private</span>}
      </div>}
      <div className="pg-head">
        <h2 id="mem-title">{title}</h2>
        {!editing && (
          <div className="actions">
            <button type="button" className="sm" title="Title and summary" onClick={() => setEditing(true)}>{standalone && <Icon name="edit" />}Edit</button>
            {(!item.project || (!standalone && !main)) && <button type="button" className="sm danger" onClick={() => setDeleting(true)}>Delete…</button>}
          </div>
        )}
        {editing
          ? <PageEdit item={item} users={users} busy={busy} error={error} onCancel={() => setEditing(false)}
              onDelete={standalone && child ? () => setDeleting(true) : undefined}
              onSave={(change) => void run(async () => { onChange(await (unsaved ? create(change) : patch<MemoryDetail>(path, change))); setEditing(false); })} />
          : (item.summary || standalone) && <p className="sum">{item.summary ? readable(item.summary, users) : "No summary yet"}</p>}
        {(!standalone || !item.project || editing) && <div className="tfacts">
          <span className={`kind ${item.pool}`}>{item.pool}</span>
          {project && <a href={href({ page: "project", userId, pool: project.pool, threadId: project.id, section: "project" })}>{project.title || "New project"}</a>}
          <span>{plural(lines.length, "line")}</span>
          <span title={item.id === ABOUT_USER ? "Read whole by every thread outside projects." : main ? "Read whole by every thread of the project." : undefined}>
            <span className="num">{pageSize(lines).toLocaleString()} of {cap.toLocaleString()}</span> characters
          </span>
          <span>changed <span className="num">{dateWord(item.updatedAt)}</span></span>
        </div>}
      </div>
      {standalone && <div className="mp-section">
        <h3 title={`${pageSize(lines).toLocaleString()} of ${cap.toLocaleString()} characters · changed ${dateWord(item.updatedAt)}`}>
          {item.always ? "Always read" : "Memory lines"} <span className="num">{lines.length}</span>
        </h3>
        {!adding && <button type="button" className="sm" onClick={() => setAdding(true)}><Icon name="plus" />Add line</button>}
      </div>}
      {lines.length > 0 || adding ? (
        <ul className="lines" aria-label="Lines">
          {lines.map((l) => <LineRow key={l.id} ctx={ctx} detail={detail} line={l} focused={focus === l.id} cap={caps.line} onChange={onChange} />)}
          {adding && (
            <li className="ln">
              <LineBox label="New line" initial="" cap={caps.line} confirm="Add" users={users}
                onCancel={() => setAdding(false)} onSave={async (text) => { onChange(await (unsaved ? create({ text: `- ${text}` }) : post<MemoryDetail>(`${path}/lines`, { text }))); setAdding(false); }} />
            </li>
          )}
        </ul>
      ) : <p className="muted">No lines yet.</p>}
      {!standalone && !adding && <div className="pg-foot"><button type="button" className="sm" onClick={() => setAdding(true)}>Add line</button></div>}
      {standalone && main && projectInfo && <OtherPages userId={userId} project={projectInfo} onNew={onNew} />}
      {deleting && (
        <ConfirmDialog title={`Delete ${title}?`} confirm="Delete" danger error={error} onCancel={() => setDeleting(false)}
          sentence={lines.some(hasSource)
            ? `All lines on this page will be deleted. ${sourceWarning}`
            : "All lines on this page will be deleted."}
          onConfirm={() => void run(async () => { await del(path); setDeleting(false); onDeleted(); })} />
      )}
    </article>
  );
}

/** Edit on a page: its title and its one-line summary. */
function PageEdit({ item, users, busy, error, onSave, onCancel, onDelete }: { onDelete?: () => void; item: MemoryItem; users: UserMap; busy: boolean; error: string; onSave: (c: { title: string; summary: string }) => void; onCancel: () => void }) {
  const [title, setTitle] = useState(() => toEditable(item.title ?? "", users));
  const [summary, setSummary] = useState(() => toEditable(item.summary ?? "", users));
  return (
    <form className="mem-edit pg-edit" onSubmit={(e) => { e.preventDefault(); onSave({ title: fromEditable(title, users), summary: fromEditable(summary, users) }); }}>
      <label className="field"><span>Title</span><input value={title} onChange={(e) => setTitle(e.target.value)} autoFocus /></label>
      <label className="field"><span>Summary</span><input value={summary} title="One line, in the page index." onChange={(e) => setSummary(e.target.value)} /></label>
      <ErrorText error={error} />
      <div className="actions">
        {onDelete && <button type="button" className="sm danger" disabled={busy} onClick={onDelete}>Delete…</button>}
        <button type="button" className="sm" onClick={onCancel}>Cancel</button>
        <button type="submit" className="primary sm" disabled={busy || !title.trim()}>Save</button>
      </div>
    </form>
  );
}

/** A text box for one line, with its count against the cap; the store's refusal shows under it. */
function LineBox({ label, initial, cap, confirm, users, onSave, onCancel }: { label: string; initial: string; cap: number; confirm: string; users: UserMap; onSave: (text: string) => Promise<void>; onCancel: () => void }) {
  const [text, setText] = useState(() => toEditable(initial, users));
  const [run, busy, error] = useAction();
  const stored = fromEditable(text.replace(/\s+/g, " ").trim(), users);
  const over = stored.length > cap;
  const box = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { const el = box.current; if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); } }, []);
  return (
    <form className="lnedit" onSubmit={(e) => {
      e.preventDefault();
      // Enter asks for this itself, whatever the button's state.
      if (!busy && stored && !over) void run(() => onSave(stored));
    }}>
      <textarea ref={box} aria-label={label} rows={3} value={text} placeholder={initial ? undefined : "One fact"} onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => { if (composing(e)) return; if (e.key === "Escape") { e.preventDefault(); onCancel(); } else if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); e.currentTarget.form?.requestSubmit(); } }} />
      {over && <p className="error refuse" role="alert">{(stored.length - cap).toLocaleString()} characters over. Shorten the line, or split it in two.</p>}
      <ErrorText error={error} />
      <div className="actions">
        <span className={`num meta${over ? " error" : ""}`}>{stored.length.toLocaleString()} of {cap.toLocaleString()}</span>
        <button type="button" className="sm" onClick={onCancel}>Cancel</button>
        <button type="submit" className="primary sm" disabled={busy || !stored || over}>{confirm}</button>
      </div>
    </form>
  );
}

type Line = NonNullable<MemoryItem["lines"]>[number];

/** One line: its words, where it came from, its History, and its ⋯ (Edit, History, Delete…). */
function LineRow({ ctx, detail, line, focused, cap, onChange }: { ctx: ShellContext; detail: MemoryDetail; line: Line; focused: boolean; cap: number; onChange: (d: MemoryDetail) => void }) {
  const userId = ctx.user.id;
  const { display } = ctx.me;
  const { item, users } = detail;
  const [mode, setMode] = useState<"edit" | "history" | "delete">();
  const [run, busy, error] = useAction();
  const row = useRef<HTMLLIElement>(null);
  useEffect(() => { if (focused) row.current?.scrollIntoView({ block: "center" }); }, [focused]);
  const path = u(userId, "memory", item.pool, line.id);
  const links = useMemo(() => readableLinks(detail.links, users), [detail.links, users]);
  const reload = async () => onChange(await get<MemoryDetail>(u(userId, "memory", item.pool, item.id)));
  const inPanel = !!usePanel();
  const compact = !!item.project && !inPanel;
  const versions = line.revisions > 1;
  const sources = line.sources.filter((s) => links[s]).slice(0, 3);
  if (mode === "edit") return (
    <li className="ln" ref={row}>
      <LineBox label="Line" initial={line.text} cap={cap} confirm="Save" users={users} onCancel={() => setMode(undefined)}
        onSave={async (text) => { await patch(path, { text }); await reload(); setMode(undefined); }} />
    </li>
  );
  return (
    <li className="ln" ref={row} data-focused={focused || undefined}>
      <span className="tx"><MemoryProse text={line.text} pool={item.pool} userId={userId} links={links} users={users} display={display} /></span>
      <span className="src">
        {line.user
          ? !compact && <span className="yours" tabIndex={0} title="Own line. Never changed by the agent or sleep.">yours</span>
          : sources.map((s) => <SourceMark key={s} userId={userId} pool={item.pool} source={s} link={links[s]!} users={users} />)}
        {versions && <button type="button" className="link" aria-expanded={mode === "history"} onClick={() => setMode(mode === "history" ? undefined : "history")}>History <span className="num">{line.revisions}</span></button>}
      </span>
      <MoreMenu label="Line actions">
        {compact && line.user && <span role="presentation" className="cap" title="Own line. Never changed by the agent or sleep.">Written by you</span>}
        <button type="button" role="menuitem" onClick={() => setMode("edit")}>Edit</button>
        {versions && <button type="button" role="menuitem" onClick={() => setMode("history")}>History</button>}
        <button type="button" role="menuitem" className="danger" onClick={() => setMode("delete")}>Delete…</button>
      </MoreMenu>
      {mode === "history" && <LineHistory userId={userId} pool={item.pool} id={line.id} users={users} display={display} onRestored={reload} />}
      {mode === "delete" && (
        <Dialog labelledBy="del-line" onCancel={() => setMode(undefined)} onSubmit={() => void run(async () => { await del(path); await reload(); })}>
          <h2 id="del-line">Delete this line?</h2>
          <p>“{plainWords(readable(line.text, users), item.pool, links, display, userId)}”</p>
          {hasSource(line) && <p>{sourceWarning}</p>}
          <ErrorText error={error} />
          <div className="dlg-actions">
            <button type="button" autoFocus onClick={() => setMode(undefined)}>Cancel</button>
            <button type="submit" className="danger primary" disabled={busy}>Delete</button>
          </div>
        </Dialog>
      )}
    </li>
  );
}

let tipN = 0;
/** A message a line came from: its date in mono, previewing the thread and the message on hover or focus, opening the thread at it. */
function SourceMark({ userId, pool, source, link, users }: { userId: string; pool: Pool; source: string; link: MemoryLink; users: UserMap }) {
  const [tip] = useState(() => `src-${++tipN}`);
  const at = /^(?:(general|private)\/)?e:(.+)#(\d+)$/.exec(source);
  if (!at) return null;
  const p = (at[1] as Pool | undefined) ?? pool, threadId = at[2]!, n = Number(at[3]);
  const day = dateWord(link.updatedAt);
  const title = link.title || "Untitled";
  return (
    <a className="cite" href={href({ page: "thread", userId, pool: p, threadId })} aria-describedby={tip} aria-label={`Source: ${title}, ${day}`}
      onClick={() => keep(JUMP_KEY, { base: threadPath(userId, p, threadId), n })}>
      {day}
      <span className="preview" role="tooltip" id={tip}>
        <span className="meta">Thread · {title} · {day}</span>
        {link.snippet && <>“{readable(link.snippet, users)}”</>}
      </span>
    </a>
  );
}

/** A line's versions under it, newest first: when, who, from which thread, the words that changed, and Restore. */
function LineHistory({ userId, pool, id, users, display, onRestored }: { userId: string; pool: Pool; id: string; users: UserMap; display: Display; onRestored: () => Promise<void> }) {
  const path = u(userId, "memory", pool, id);
  const h = useLoad(() => get<MemoryHistory>(`${path}/history?limit=20`), [path]);
  const [run, busy, error] = useAction();
  if (!h.data) return <div className="hist"><ErrorText error={h.error} /></div>;
  const links = readableLinks(h.data.detail.links, users);
  const plain = (text: string) => plainWords(readable(text, users), pool, links, display, userId);
  const entries = h.data.entries;
  return (
    <div className="hist" aria-label="History">
      {entries.map((r, i) => {
        const older = entries[i + 1];
        const from = r.body.thread && links[`t:${r.body.thread}`];
        return (
          <details key={r.id} open={i === 0}>
            <summary>
              <span className="when num">{stamp(r.createdAt)}</span>
              <span className="by">{authorWord(r.author, userId, users)}</span>
              <span className="n">{!older && i === entries.length - 1 && h.data!.total === entries.length ? "first written" : from ? <>from “{from.title || "Untitled"}”</> : null}</span>
            </summary>
            <div className="wdiff">
              {older
                ? wordDiff(plain(older.body.text), plain(r.body.text)).map((op, k) => (op.kind === "same" ? <span key={k}>{op.text}</span> : op.kind === "del" ? <del key={k}>{op.text}</del> : <ins key={k}>{op.text}</ins>))
                : plain(r.body.text)}
            </div>
            {i > 0 && (
              <div className="actions">
                <button type="button" className="sm" disabled={busy} title="Puts these words back. The current words stay in History." onClick={() => void run(async () => { await post(`${path}/restore`, { revision: r.id }); await onRestored(); h.reload(); })}>Restore</button>
              </div>
            )}
          </details>
        );
      })}
      <ErrorText error={error} />
    </div>
  );
}

/** WAKE or a journal entry: its text, Edit in place, and a journal entry's Delete…. */
function TextView({ ctx, detail, onChange, onDeleted }: { ctx: ShellContext; detail: MemoryDetail; onChange: (d: MemoryDetail) => void; onDeleted: () => void }) {
  const userId = ctx.user.id;
  const { display } = ctx.me;
  const { item, users } = detail;
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [text, setText] = useState("");
  const [run, busy, error] = useAction();
  const path = u(userId, "memory", item.pool, item.id);
  const links = useMemo(() => readableLinks(detail.links, users), [detail.links, users]);
  const name = item.kind === "wake" ? "WAKE" : longDate(item.updatedAt);
  return (
    <article className="mem-item" aria-labelledby="mem-title">
      <div className="pg-head">
        <h2 id="mem-title">{name}</h2>
        {!editing && (
          <div className="actions">
            <button type="button" className="sm" onClick={() => { setText(toEditable(item.text, users)); setEditing(true); }}>Edit</button>
            {item.kind === "journal" && <button type="button" className="sm danger" onClick={() => setDeleting(true)}>Delete…</button>}
          </div>
        )}
        <div className="tfacts">
          <span className={`kind ${item.pool}`}>{item.pool}</span>
          <span title={item.kind === "wake" ? "Read first in every thread outside projects." : "Never read by the agent."}>{KIND_WORD[item.kind] === "journal" ? "Journal" : "WAKE"}</span>
          <span>changed <span className="num">{dateWord(item.updatedAt)}</span></span>
        </div>
      </div>
      <ErrorText error={error} />
      {editing ? (
        <form className="mem-edit" onSubmit={(e) => { e.preventDefault(); void run(async () => { onChange(await patch<MemoryDetail>(path, { text: fromEditable(text, users) })); setEditing(false); }); }}>
          <textarea aria-label="Text" rows={Math.min(24, Math.max(8, text.split("\n").length + 2))} value={text} onChange={(e) => setText(e.target.value)} />
          <div className="actions">
            <button type="button" className="sm" onClick={() => setEditing(false)}>Cancel</button>
            <button type="submit" className="primary sm" disabled={busy || !text.trim()}>Save</button>
          </div>
        </form>
      ) : <div className="prose"><MemoryProse text={item.text} pool={item.pool} userId={userId} links={links} users={users} display={display} /></div>}
      {/* The newest earlier version, with Restore; Show all opens every version. */}
      {detail.revisions.length > 1 && <History detail={detail} entries={detail.revisions.slice(1, 2)} userId={userId} display={display} busy={busy}
        head={<HistoryHead to={{ page: "history", userId, kind: "memory", pool: item.pool, id: item.id }} />}
        onRestore={(revision) => void run(async () => { onChange(await post<MemoryDetail>(`${path}/restore`, { revision })); })} />}
      {deleting && (
        <ConfirmDialog title={`Delete the journal of ${name}?`} confirm="Delete" danger onCancel={() => setDeleting(false)} sentence="Its text and its history go for good."
          onConfirm={() => void run(async () => { await del(path); setDeleting(false); onDeleted(); })} />
      )}
    </article>
  );
}

/** New page: a title and a one-line summary, in the scope shown. */
function NewPage({ userId, scope, onDone }: { userId: string; scope: Scope; onDone: (made?: { pool: Pool; id: string }) => void }) {
  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  const [run, busy, error] = useAction();
  return (
    <form className="mem-item mem-edit new-page" aria-labelledby="new-page" onSubmit={(e) => {
      e.preventDefault();
      void run(async () => {
        const made = await post<MemoryDetail>(u(userId, "memory", scope.pool, "pages"), { title, summary, text: "", ...(scope.project ? { project: scope.project } : {}) });
        onDone({ pool: made.item.pool, id: made.item.id });
      });
    }}>
      <h2 id="new-page">New page</h2>
      <label className="field"><span>Title</span><input value={title} onChange={(e) => setTitle(e.target.value)} autoFocus /></label>
      <label className="field"><span>Summary</span><input value={summary} title="One line, in the page index." onChange={(e) => setSummary(e.target.value)} /></label>
      <ErrorText error={error} />
      <div className="actions">
        <button type="button" className="sm" onClick={() => onDone()}>Cancel</button>
        <button type="submit" className="primary sm" disabled={busy || !title.trim() || !summary.trim()}>Add</button>
      </div>
    </form>
  );
}

/** Export…: the pool's pages outside projects, as one Markdown file the browser saves; the text is held only while it downloads. */
/** `localOnly`: lines of local-only threads among them, whose switch the file doesn't carry. */
function ExportMemory({ userId, pool, localOnly, counts, onClose }: { userId: string; pool: Pool; localOnly: number; counts?: MemoryOverview; onClose: () => void }) {
  const name = `${poolWord(pool)} memory`;
  return (
    <Dialog labelledBy="export-memory" onCancel={onClose} onSubmit={() => {
      // A Lyrica file of pages only, saved by the browser as it arrives.
      const a = document.createElement("a");
      a.href = `${u(userId, "memory", "export", "lyrica")}?pool=${pool}`;
      a.download = "";
      a.click();
      onClose();
    }}>
      <h2 id="export-memory">Export {name}?</h2>
      <p>The pages outside projects, to import again here or on another server.</p>
      <p className="meta">Please note exported memory is plaintext.</p>
      {localOnly > 0 && <p>{localOnly === 1 ? <>{plural(1, "line")} comes from a local-only thread. After an import, cloud models will be able to read it.</>
        : <>{plural(localOnly, "line")} come from local-only threads. After an import, cloud models will be able to read them.</>}</p>}
      {counts && <p className="mono dfacts">{plural(counts.pages, "page")} · {plural(counts.lines, "line")}</p>}
      <div className="dlg-actions">
        <button type="button" onClick={onClose}>Cancel</button>
        <button type="submit" className="primary" autoFocus>Export</button>
      </div>
    </Dialog>
  );
}

/** Rare actions behind a ⋯ (docs/ux.md §6). */
function MoreMenu({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(ref, open, close);
  return (
    <span className="row-menu" ref={ref} onClick={(e) => { if ((e.target as Element).closest("[role='menuitem']")) setOpen(false); }}>
      <button type="button" className="icon-btn" aria-label={label} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}><Icon name="more" /></button>
      {open && <div className="menu" role="menu">{children}</div>}
    </span>
  );
}

/** A memory's text with each citation reading as a title, a dated source mark, or the hidden pool's word, previewing on hover or focus. */
export function MemoryProse({ text, pool, userId, links, users, display }: { text: string; pool: Pool; userId: string; links: Record<string, MemoryLink>; users: UserMap; display: Display }) {
  const { markdown, words } = useMemo(() => linkCitations(readable(text, users), pool, userId, links, display), [text, users, pool, userId, links, display]);
  const a = useMemo<Components["a"]>(() => ({ node: _, ...props }) => {
    const w = props.href ? words.get(props.href) : undefined;
    if (!w) return props.href?.startsWith("#/") ? <a {...props} /> : <a {...props} target="_blank" rel="noopener noreferrer" />;
    return <WordLink word={w} users={users} {...props} />;
  }, [words, users]);
  return <Prose text={markdown} a={a} />;
}

/** A link that reads as its memory's title or date and previews it (first line, pool, date) on hover or focus. */
function WordLink({ word, users, children, href: to }: { word: Word; users: UserMap; children?: ReactNode; href?: string }) {
  const [tip] = useState(() => `tip-${++tipN}`);
  const l = word.link!;
  const kind = KIND_WORD[word.ref.kind];
  return (
    <a href={to} className={word.cite ? "cite" : "wl"} aria-describedby={tip} aria-label={word.cite ? `Source, ${word.text}` : undefined}>
      {children}
      <span className="preview" role="tooltip" id={tip}>
        <span className="meta">{kind[0]!.toUpperCase() + kind.slice(1)} · {l.pool} · <span className="num">{dateWord(l.updatedAt)}</span>{l.origin === "user" && " · yours"}</span>
        {l.kind === "page" || l.kind === "thread" ? (l.snippet ? readable(l.snippet, users) : l.title) : readable(l.snippet, users)}
      </span>
    </a>
  );
}

export function JournalHistoryPage({ ctx, pool, route }: { ctx: ShellContext; pool?: Pool; route?: Extract<Route, { page: "history" }> }) {
  const userId = ctx.user.id;
  return <main className="main">
    <PageHead ctx={ctx} title="Journal history"><a href={href({ page: "memory", userId })}>Memory</a></PageHead>
    <div className="scroll"><div className="sleep">
      <HistoryList<MemoryHit> key={`${userId}/${pool}/${ctx.me.display.showGeneral}/${ctx.me.display.showPrivate}`} route={route} path={`${u(userId, "memory", "journal", "history")}${pool ? `?pool=${pool}` : ""}`} render={(page) => <ul className="list">
        {page.entries.map((entry) => <li key={`${entry.pool}/${entry.id}`}>
          <div className="row between"><a href={href({ page: "memory", userId, pool: entry.pool, id: entry.id })}>{dateText(entry.updatedAt!, { day: "numeric", month: "long", year: "numeric" })}</a><span className={`kind ${entry.pool}`}>{poolWord(entry.pool)}</span></div>
          <p>{entry.snippet}</p>
        </li>)}
      </ul>} />
    </div></div>
  </main>;
}

export function MemoryHistoryPage({ ctx, pool, id, route }: { ctx: ShellContext; pool: Pool; id: string; route?: Extract<Route, { page: "history" }> }) {
  const userId = ctx.user.id;
  const path = u(userId, "memory", pool, id);
  const [run, busy, error] = useAction();
  return <main className="main">
    <PageHead ctx={ctx} title="Memory history"><a href={href({ page: "memory", userId, pool, id })}>Memory</a></PageHead>
    <div className="scroll"><div className="sleep">
      <ErrorText error={error} />
      {hidden(ctx.me.display, pool) ? <p className="empty">{poolWord(pool)} hidden.</p> :
        <HistoryList<MemoryRevision, MemoryHistory> route={route} path={`${path}/history`} render={(page, reload, offset) => <History detail={page.detail} entries={page.entries} offset={offset} total={page.total} userId={userId} display={ctx.me.display} busy={busy}
          onRestore={(revision) => void run(async () => { await post(`${path}/restore`, { revision }); reload(); })} />} />}
    </div></div>
  </main>;
}

/** The fields a version can differ in, in the order they read; `instructions` only on a project's page. */
const VERSION_FIELDS = [["title", "Title"], ["summary", "Summary"], ["instructions", "Instructions"], ["text", "Text"]] as const;
type VersionBody = MemoryRevision["body"];
const fieldText = (body: VersionBody, f: (typeof VERSION_FIELDS)[number][0]) => body[f] ?? "";

/** The versions of WAKE, a journal entry or a page's title and summary: each with when, by whom, and each field it differs in from now. */
function History({ detail, entries, offset = 1, total, userId, display, busy, onRestore, head }: { detail: MemoryDetail; entries: MemoryRevision[]; offset?: number; total?: number; userId: string; display: Display; busy: boolean; onRestore: (revision: number) => void; head?: ReactNode }) {
  const { item, revisions, users } = detail;
  const links = readableLinks(detail.links, users);
  if (!entries.length) return null;
  const plain = (text: string) => plainWords(readable(text, users), item.pool, links, display, userId);
  const current: VersionBody = item;
  return (
    <section className="history">
      {head}
      <div className="hist">
        {entries.map((r, i) => {
          const isCurrent = r.id === revisions[0]?.id;
          const changed = isCurrent ? [] : VERSION_FIELDS.filter(([f]) => fieldText(r.body, f) !== fieldText(current, f));
          return (
            <details key={r.id} open={i === 0}>
              <summary>
                <span className="when num">{stamp(r.createdAt)}</span>
                <span className="by">{authorWord(r.author, userId, users)}</span>
                <span className="n">{isCurrent ? "current" : total !== undefined && <><span className="num">{total - (offset + i)}</span> of <span className="num">{total}</span></>}</span>
              </summary>
              {isCurrent ? <div className="wdiff">{plain(item.text)}</div>
                : !changed.length ? <p className="wdiff muted">The same as now.</p>
                : changed.map(([f, label]) => (
                  <div key={f} className="wdiff">
                    {changed.length > 1 || f !== "text" ? <span className="eyebrow">{label}</span> : null}
                    {wordDiff(plain(fieldText(current, f)), plain(fieldText(r.body, f))).map((op, k) => (op.kind === "same" ? <span key={k}>{op.text}</span> : op.kind === "del" ? <del key={k}>{op.text}</del> : <ins key={k}>{op.text}</ins>))}
                  </div>
                ))}
              {!isCurrent && changed.length > 0 && <div className="row actions">
                <button type="button" className="sm" disabled={busy} title="Puts this version back. The current one stays in History." onClick={() => onRestore(r.id)}>Restore</button>
              </div>}
            </details>
          );
        })}
      </div>
    </section>
  );
}
