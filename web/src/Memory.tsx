// The Memory page (docs/ux.md §6, "Memory"; docs/memory.md): one scope at a time (General, Private, or a project),
// its pages listed beside the page being read, each page its short lines with the message each came from, and
// every line edited, restored or deleted in place. Everything comes from the owner view through lyricad; text lives
// in React state, never in browser storage.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Components } from "react-markdown";
import {
  del, get, patch, post, threadPath, u,
  type Display, type MemoryDetail, type MemoryExport, type MemoryFind, type MemoryHistory, type MemoryHit, type MemoryImportResult, type MemoryItem, type MemoryLink, type MemoryOverview, type MemoryRevision, type Pool, type ThreadSummary, type UserMap,
} from "./api.ts";
import { HistoryHead, HistoryList } from "./History.tsx";
import { Icon } from "./icons.tsx";
import { JUMP_KEY, keep } from "./links.ts";
import { KIND_WORD, dateWord, linkCitations, longDate, plainWords, poolWord, wordDiff, type Word } from "./memory.ts";
import { fromEditable, readable, readableLinks, toEditable } from "./mentions.ts";
import { go, href, type Route } from "./route.ts";
import { Main, PageHead, usePanel, type ShellContext } from "./Shell.tsx";
import { clock, ConfirmDialog, dateText, Dialog, ErrorText, hidden, Prose, useAction, useDismiss, useLoad } from "./ui.tsx";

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

/** Every project of the thread list, children's included, for the Scope select. */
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

export function Memory({ ctx, pool, id, project }: { ctx: ShellContext; pool?: Pool; id?: string; project?: string }) {
  const userId = ctx.user.id;
  const display = ctx.me.display;
  const inPanel = !!usePanel();
  const firstPool: Pool = pool ?? (display.showGeneral || !display.showPrivate ? "general" : "private");
  const [scope, setScope] = useState<Scope>({ pool: firstPool, ...(project ? { project } : {}) });
  // The address names the scope when no page is open; an open page names its own (onScope).
  useEffect(() => { if (!id) setScope({ pool: firstPool, ...(project ? { project } : {}) }); }, [id, firstPool, project]);
  /** Bumped after this page changes memory, so the list and counts read again at once. */
  const [edits, setEdits] = useState(0);
  const edited = useCallback(() => setEdits((n) => n + 1), []);
  const [making, setMaking] = useState(false);
  useEffect(() => setMaking(false), [id]);
  const [dialog, setDialog] = useState<"export" | { file: File }>();
  const picker = useRef<HTMLInputElement>(null);
  const overview = useLoad(() => get<MemoryOverview>(`${u(userId, "memory")}?${scopeQuery(scope)}`), [userId, scope.pool, scope.project, display.showGeneral, display.showPrivate, edits], [ctx.changed]);
  const caps = overview.data?.caps ?? CAPS;
  const onScope = useCallback((s: Scope) => setScope((was) => (sameScope(was, s) ? was : s)), []);

  const reading = !!(id && pool) || making;
  const detail = making ? <NewPage userId={userId} scope={scope} onDone={(made) => { setMaking(false); if (made) { edited(); go({ page: "memory", userId, pool: made.pool, id: made.id }); } }} />
    : id && pool && hidden(display, pool) ? <p className="muted empty">{poolWord(pool)} hidden. Shown from the Sort menu of the thread list.</p>
    : id && pool ? <Reader key={`${pool}/${id}`} ctx={ctx} pool={pool} id={id} caps={caps} onScope={onScope} onEdited={edited} />
    : <p className="muted empty">No page open.</p>;

  if (inPanel) {
    return (
      <Main className="main memory">
        <PageHead ctx={ctx} title="Memory" />
        <div className="mem-read">{detail}</div>
      </Main>
    );
  }
  const facts = overview.data && <>{plural(overview.data.pages, "page")} · {plural(overview.data.lines, "line")}</>;
  return (
    <Main className="main memory">
      <PageHead ctx={ctx} title="Memory" facts={facts}>
        <div className="head-actions mem-actions">
          <button type="button" className="sm" aria-label="New page" title="New page" onClick={() => setMaking(true)}><Icon name="plus" /><span className="long">New page</span></button>
          {/* A project's memory travels in the project's own export. */}
          {!scope.project && (
            <MoreMenu label="Memory actions">
              <button type="button" role="menuitem" onClick={() => setDialog("export")}>Export…</button>
              <button type="button" role="menuitem" onClick={() => picker.current?.click()}>Import…</button>
            </MoreMenu>
          )}
          <input ref={picker} type="file" hidden aria-label="Memory file" accept=".md,.markdown,.txt,text/markdown,text/plain"
            onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) setDialog({ file: f }); }} />
        </div>
      </PageHead>
      <div className="mem" data-reading={reading}>
        <Browse ctx={ctx} scope={scope} current={id} edits={edits} />
        <div className="mem-read">
          {reading && <a className="sm mem-back" href={href({ page: "memory", userId, pool: scope.pool, ...(scope.project ? { project: scope.project } : {}) })}><Icon name="back" />Memory</a>}
          {detail}
        </div>
      </div>
      {dialog === "export" && <ExportMemory userId={userId} pool={scope.pool} counts={overview.data} onClose={() => setDialog(undefined)} />}
      {dialog && dialog !== "export" && <ImportMemory userId={userId} file={dialog.file} onImported={edited} onClose={() => setDialog(undefined)} />}
    </Main>
  );
}

/** The browse pane: Scope, search, the layer segment, Sort, and the list in its groups. */
function Browse({ ctx, scope, current, edits }: { ctx: ShellContext; scope: Scope; current?: string; edits: number }) {
  const userId = ctx.user.id;
  const { display } = ctx.me;
  const [q, setQ] = useState("");
  const [query, setQuery] = useState("");
  const [layer, setLayer] = useState<Layer>("page");
  const [sort, setSort] = useState<Sort>("changed");
  useEffect(() => { const t = setTimeout(() => setQuery(q.trim()), 250); return () => clearTimeout(t); }, [q]);
  // A project has pages only.
  useEffect(() => { if (scope.project) setLayer("page"); }, [scope.project]);
  const shown = query ? undefined : layer;
  const list = useLoad(async () => {
    if (!shown) return [];
    const params = `kinds=${shown}&pool=${scope.pool}&limit=${LIST_SIZE}${shown === "page" ? `&project=${encodeURIComponent(scope.project ?? "")}${sort === "title" ? "&sort=title" : ""}` : ""}`;
    return get<MemoryHit[]>(`${u(userId, "memory", "search")}?${params}`);
  }, [userId, scope.pool, scope.project, shown, sort, display.showGeneral, display.showPrivate, edits], [ctx.changed]);
  const found = useLoad(async () => (query ? get<MemoryFind>(`${u(userId, "memory", "find")}?q=${encodeURIComponent(query)}&${scopeQuery(scope)}`) : undefined),
    [userId, query, scope.pool, scope.project, edits]);

  const projects = projectsOf(ctx.threads).filter((t) => !hidden(display, t.pool));
  const scopeValue = scope.project ? `${scope.pool}:${scope.project}` : scope.pool;
  const pickScope = (value: string) => {
    const [p, ...rest] = value.split(":");
    const project = rest.join(":");
    go({ page: "memory", userId, pool: p as Pool, ...(project ? { project } : {}) });
  };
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
      <select aria-label="Scope" className="mem-scope" value={scopeValue} onChange={(e) => pickScope(e.target.value)}>
        {!hidden(display, "general") && <option value="general">General</option>}
        {!hidden(display, "private") && <option value="private">Private</option>}
        {projects.length > 0 && (
          <optgroup label="Projects">
            {projects.map((t) => <option key={`${t.pool}:${t.id}`} value={`${t.pool}:${t.id}`}>{t.title || "New project"}{t.pool === "private" ? " · private" : ""}</option>)}
          </optgroup>
        )}
      </select>
      <input type="search" aria-label="Search memory" placeholder="Search memory" value={q} onChange={(e) => setQ(e.target.value)} />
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
function Reader({ ctx, pool, id, caps, onScope, onEdited }: { ctx: ShellContext; pool: Pool; id: string; caps: MemoryOverview["caps"]; onScope: (s: Scope) => void; onEdited: () => void }) {
  const userId = ctx.user.id;
  const { display } = ctx.me;
  // A line opens its page, at the line.
  const d = useLoad(async () => {
    const first = await get<MemoryDetail>(u(userId, "memory", pool, id));
    return first.item.kind === "line" && first.item.page ? { detail: await get<MemoryDetail>(u(userId, "memory", pool, first.item.page)), focus: id } : { detail: first, focus: undefined };
  }, [userId, pool, id, display.showGeneral, display.showPrivate], [ctx.changed]);
  const item = d.data?.detail.item;
  useEffect(() => { if (item) onScope({ pool: item.pool, ...(item.project ? { project: item.project } : {}) }); }, [item?.pool, item?.project, onScope]);
  useEffect(() => { if (item?.kind === "page" && item.title) TITLES.set(`${pool}/${id}`, readable(item.title, d.data!.detail.users)); }, [item?.title, pool, id]);
  if (/^no such memory/i.test(d.error)) return <p className="muted empty">Deleted.</p>;
  if (!d.data || !item) return <ErrorText error={d.error} />;
  const set = (detail: MemoryDetail) => { d.set({ detail, focus: d.data!.focus }); onEdited(); };
  if (item.kind === "page") return <PageView ctx={ctx} detail={d.data.detail} focus={d.data.focus} caps={caps} onChange={set} onDeleted={() => { onEdited(); go({ page: "memory", userId, pool: item.pool, ...(item.project ? { project: item.project } : {}) }); }} />;
  return <TextView ctx={ctx} detail={d.data.detail} onChange={set} onDeleted={() => { onEdited(); go({ page: "memory", userId, pool: item.pool }); }} />;
}

/** One page: its head, its facts, its lines and Add line. */
function PageView({ ctx, detail, focus, caps, onChange, onDeleted }: { ctx: ShellContext; detail: MemoryDetail; focus?: string; caps: MemoryOverview["caps"]; onChange: (d: MemoryDetail) => void; onDeleted: () => void }) {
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
  const cap = item.id === ABOUT_USER ? caps.about : caps.page;
  const title = readable(item.title ?? "", users);
  return (
    <article className="mem-item" aria-labelledby="mem-title">
      <div className="pg-head">
        <h2 id="mem-title">{title}</h2>
        {!editing && (
          <div className="actions">
            <button type="button" className="sm" title="Title and summary" onClick={() => setEditing(true)}>Edit</button>
            {!main && <button type="button" className="sm danger" onClick={() => setDeleting(true)}>Delete…</button>}
          </div>
        )}
        {editing
          ? <PageEdit item={item} users={users} busy={busy} error={error} onCancel={() => setEditing(false)}
              onSave={(change) => void run(async () => { onChange(await patch<MemoryDetail>(path, change)); setEditing(false); })} />
          : item.summary && <p className="sum">{readable(item.summary, users)}</p>}
        <div className="tfacts">
          <span className={`kind ${item.pool}`}>{item.pool}</span>
          {project && <a href={href({ page: "project", userId, pool: project.pool, threadId: project.id, section: "project" })}>{project.title || "New project"}</a>}
          <span>{plural(lines.length, "line")}</span>
          <span title={item.id === ABOUT_USER ? "Read whole by every thread outside projects." : main ? "Read whole by every thread of the project." : undefined}>
            <span className="num">{pageSize(lines).toLocaleString()} of {cap.toLocaleString()}</span> characters
          </span>
          <span>changed <span className="num">{dateWord(item.updatedAt)}</span></span>
        </div>
      </div>
      {lines.length > 0 || adding ? (
        <ul className="lines" aria-label="Lines">
          {lines.map((l) => <LineRow key={l.id} ctx={ctx} detail={detail} line={l} focused={focus === l.id} cap={caps.line} onChange={onChange} />)}
          {adding && (
            <li className="ln">
              <LineBox label="New line" initial="" cap={caps.line} confirm="Add" users={users}
                onCancel={() => setAdding(false)} onSave={async (text) => { onChange(await post<MemoryDetail>(`${path}/lines`, { text })); setAdding(false); }} />
            </li>
          )}
        </ul>
      ) : <p className="muted">No lines yet.</p>}
      {!adding && <div className="pg-foot"><button type="button" className="sm" onClick={() => setAdding(true)}>Add line</button></div>}
      {deleting && (
        <ConfirmDialog title={`Delete ${title}?`} confirm="Delete" danger error={error} onCancel={() => setDeleting(false)}
          sentence="Every line on it goes too. The agent won't write them again from the same messages. The threads stay."
          onConfirm={() => void run(async () => { await del(path); setDeleting(false); onDeleted(); })} />
      )}
    </article>
  );
}

/** Edit on a page: its title and its one-line summary. */
function PageEdit({ item, users, busy, error, onSave, onCancel }: { item: MemoryItem; users: UserMap; busy: boolean; error: string; onSave: (c: { title: string; summary: string }) => void; onCancel: () => void }) {
  const [title, setTitle] = useState(() => toEditable(item.title ?? "", users));
  const [summary, setSummary] = useState(() => toEditable(item.summary ?? "", users));
  return (
    <form className="mem-edit pg-edit" onSubmit={(e) => { e.preventDefault(); onSave({ title: fromEditable(title, users), summary: fromEditable(summary, users) }); }}>
      <label className="field"><span>Title</span><input value={title} onChange={(e) => setTitle(e.target.value)} autoFocus /></label>
      <label className="field"><span>Summary</span><input value={summary} title="One line, in the page index." onChange={(e) => setSummary(e.target.value)} /></label>
      <ErrorText error={error} />
      <div className="actions">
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
    <form className="lnedit" onSubmit={(e) => { e.preventDefault(); void run(() => onSave(stored)); }}>
      <textarea ref={box} aria-label={label} rows={3} value={text} placeholder={initial ? undefined : "One fact"} onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); onCancel(); } else if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); e.currentTarget.form?.requestSubmit(); } }} />
      {over && <p className="danger-text refuse" role="alert">{(stored.length - cap).toLocaleString()} characters over. Shorten the line, or split it in two.</p>}
      <ErrorText error={error} />
      <div className="actions">
        <span className={`num meta${over ? " danger-text" : ""}`}>{stored.length.toLocaleString()} of {cap.toLocaleString()}</span>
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
  const [run, , error] = useAction();
  const row = useRef<HTMLLIElement>(null);
  useEffect(() => { if (focused) row.current?.scrollIntoView({ block: "center" }); }, [focused]);
  const path = u(userId, "memory", item.pool, line.id);
  const links = useMemo(() => readableLinks(detail.links, users), [detail.links, users]);
  const reload = async () => onChange(await get<MemoryDetail>(u(userId, "memory", item.pool, item.id)));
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
          ? <span className="yours" tabIndex={0} title="Own line. Never changed by the agent or sleep.">yours</span>
          : sources.map((s) => <SourceMark key={s} userId={userId} pool={item.pool} source={s} link={links[s]!} users={users} />)}
        {versions && <button type="button" className="link" aria-expanded={mode === "history"} onClick={() => setMode(mode === "history" ? undefined : "history")}>History <span className="num">{line.revisions}</span></button>}
      </span>
      <MoreMenu label="Line actions">
        <button type="button" role="menuitem" onClick={() => setMode("edit")}>Edit</button>
        {versions && <button type="button" role="menuitem" onClick={() => setMode("history")}>History</button>}
        <button type="button" role="menuitem" className="danger" onClick={() => setMode("delete")}>Delete…</button>
      </MoreMenu>
      {mode === "history" && <LineHistory userId={userId} pool={item.pool} id={line.id} users={users} display={display} onRestored={reload} />}
      {mode === "delete" && (
        <Dialog labelledBy="del-line" onCancel={() => setMode(undefined)} onSubmit={() => void run(async () => { await del(path); await reload(); })}>
          <h2 id="del-line">Delete this line?</h2>
          <p>“{plainWords(readable(line.text, users), item.pool, links, display, userId)}”</p>
          <p>The agent won't write it again from the same messages. The thread stays.</p>
          <ErrorText error={error} />
          <div className="dlg-actions">
            <button type="button" onClick={() => setMode(undefined)}>Cancel</button>
            <button type="submit" className="danger primary" autoFocus>Delete</button>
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
function ExportMemory({ userId, pool, counts, onClose }: { userId: string; pool: Pool; counts?: MemoryOverview; onClose: () => void }) {
  const [run, busy, error] = useAction();
  const name = `${poolWord(pool)} memory`;
  return (
    <Dialog labelledBy="export-memory" onCancel={onClose} onSubmit={() => void run(async () => {
      const out = await post<MemoryExport>(u(userId, "memory", "export"), { pool });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([out.markdown], { type: "text/markdown" }));
      a.download = out.name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
      onClose();
    })}>
      <h2 id="export-memory">Export {name}?</h2>
      <p>The pages outside projects, to import again here or on another server.</p>
      <p className="meta">Please note exported memory is plaintext.</p>
      {counts && <p className="mono dfacts">{plural(counts.pages, "page")} · {plural(counts.lines, "line")}</p>}
      <ErrorText error={error} />
      <div className="dlg-actions">
        <button type="button" onClick={onClose}>Cancel</button>
        <button type="submit" className="primary" autoFocus disabled={busy}>Export</button>
      </div>
    </Dialog>
  );
}

/** What a memory file holds, read here before any of it is sent: its pool, pages, lines and when it was exported. */
export interface MemoryFile { text: string; pool?: Pool; pages: number; lines: number; exported?: string }

/**
 * What a memory export holds, from its headers (`lyrica: memory 2`). Text without one is undefined, unless `plain`:
 * then it is one page of the Private pool, each row a line, as lyricad imports it.
 */
export function memoryFile(text: string, plain = false): MemoryFile | undefined {
  if (!/^---\r?\nlyrica: memory \d+\r?\n/m.test(text)) {
    const lines = text.split(/\r?\n/).filter((r) => r.trim()).length;
    return plain && lines ? { text, pool: "private", pages: 1, lines } : undefined;
  }
  let pool: Pool | undefined, pages = 0, lines = 0, exported: string | undefined, inHeader = false;
  for (const row of text.split(/\r?\n/)) {
    if (row === "---") { inHeader = !inHeader; continue; }
    if (inHeader) {
      if (row.startsWith("lyrica: memory")) pages++;
      const p = /^pool: (general|private)$/.exec(row)?.[1] as Pool | undefined;
      if (p) pool = pool === "private" || p === "private" ? "private" : p;
      const at = /^exported: (\S+)$/.exec(row)?.[1];
      if (at) exported = at;
    } else if (/^- \S/.test(row)) lines++;
  }
  return { text, ...(pool ? { pool } : {}), pages, lines, ...(exported ? { exported } : {}) };
}

/** Import… on the Memory page, or a memory file opened from the thread list's Import…: what it holds, the pool, then the result. */
export function ImportMemory({ userId, file, onImported, onClose }: { userId: string; file: File; onImported: () => void; onClose: () => void }) {
  const read = useLoad(async () => {
    const found = memoryFile(await file.text(), true);
    if (!found) throw new Error("Empty file.");
    return found;
  }, [file]);
  const [pool, setPool] = useState<Pool>("general");
  useEffect(() => { if (read.data?.pool) setPool(read.data.pool); }, [read.data?.pool]);
  const [result, setResult] = useState<MemoryImportResult>();
  const [run, busy, error] = useAction();
  const f = read.data;
  if (result) return (
    <Dialog labelledBy="import-memory" onCancel={onClose} onSubmit={onClose}>
      <h2 id="import-memory">Imported</h2>
      <p role="status">
        {result.lines ? <>{plural(result.lines, "line")} on {plural(result.imported.length, "page")}</> : "Nothing new"}
        {result.duplicates > 0 && <> · <span className="num">{result.duplicates}</span> already here</>}
        {result.renamed > 0 && <> · <span className="num">{result.renamed}</span> renamed</>}
        {result.skipped > 0 && <> · <span className="num">{result.skipped}</span> skipped</>}
      </p>
      <div className="dlg-actions"><button type="submit" className="primary" autoFocus>Done</button></div>
    </Dialog>
  );
  const exported = f?.exported ? new Date(f.exported) : undefined;
  return (
    <Dialog labelledBy="import-memory" onCancel={onClose} onSubmit={() => { if (f) void run(async () => { setResult(await post<MemoryImportResult>(u(userId, "memory", "import"), { files: [{ name: file.name, text: f.text }], pool })); onImported(); }); }}>
      <h2 id="import-memory">{f ? `Import ${poolWord(pool)} memory?` : file.name}</h2>
      {f && <>
        <p className="mono dfacts">Memory · {plural(f.pages, "page")} · {plural(f.lines, "line")}{exported && !Number.isNaN(exported.getTime()) && <> · exported {exported.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}</>}</p>
        <label className="field"><span>Pool</span>
          <select value={pool} onChange={(e) => setPool(e.target.value as Pool)}>
            {f.pool !== "private" && <option value="general">General</option>}
            <option value="private">Private</option>
          </select>
        </label>
        <p>A page with the same title gets the lines it doesn't have yet. Nothing is deleted.</p>
      </>}
      <ErrorText error={read.error || error} />
      <div className="dlg-actions">
        <button type="button" onClick={onClose}>{f ? "Cancel" : "Close"}</button>
        {f && <button type="submit" className="primary" autoFocus disabled={busy}>Import</button>}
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
