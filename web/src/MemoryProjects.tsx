// The owner's project list. Read only the selected page in full.
import { useEffect, useState } from "react";
import { get, u, type MemoryProject } from "./api.ts";
import { Icon } from "./icons.tsx";
import { href } from "./route.ts";
import type { ShellContext } from "./Shell.tsx";
import { dateText, dayNumber, ErrorText, fullTime, hidden, useLoad, useNow } from "./ui.tsx";

const sorts = { changed: "Last changed", title: "Title", lines: "Most lines" };
type Sort = keyof typeof sorts;
const key = (p: MemoryProject) => `${p.pool}/${p.project}`;
const count = (n: number, word: string) => `${n.toLocaleString()} ${word}${n === 1 ? "" : "s"}`;

function changed(iso: string, now: Date) {
  const days = dayNumber(now) - dayNumber(iso);
  if (days === 1) return "Yesterday";
  if (days > 1) return dateText(iso, { day: "numeric", month: "short" });
  const minutes = Math.floor((now.getTime() - Date.parse(iso)) / 60000);
  return minutes < 1 ? "Just now" : minutes < 60 ? `${minutes}m ago` : `${Math.floor(minutes / 60)}h ago`;
}

export function useProjectIndex(ctx: ShellContext, active: boolean, edits: number) {
  const { display } = ctx.me;
  const userId = ctx.user.id;
  const [input, setInput] = useState("");
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<Sort>("changed");
  useEffect(() => {
    if (!active) { setInput(""); setQuery(""); return; }
    const timer = setTimeout(() => setQuery(input.trim()), 250);
    return () => clearTimeout(timer);
  }, [input, active]);
  const index = useLoad(async () => {
    if (!active) return;
    const data = await get<MemoryProject[]>(u(userId, "memory", "projects") + (query ? `?q=${encodeURIComponent(query)}` : ""));
    return { data, query };
  }, [userId, active, query, display.showGeneral, display.showPrivate, display.showHidden], [edits, ctx.changed]);

  const all = index.data?.data.filter((p) => !hidden(display, p.pool)) ?? [];
  const text = input.trim().toLowerCase();
  const matches = (s: string) => s.toLowerCase().includes(text);
  const rows = all.flatMap<{ p: MemoryProject; summary: string; id?: string }>((p) => {
    if (!text || matches(p.name) || matches(p.main.title) || matches(p.main.summary)) return [{ p, summary: p.main.summary }];
    const page = p.pages.find((x) => matches(x.title) || matches(x.summary));
    if (page) return [{ p, summary: page.title + (page.summary ? ` · ${page.summary}` : ""), id: page.id }];
    if (p.match && input.trim() === index.data?.query) return [{ p, summary: p.match.snippet, id: p.match.id }];
    return [];
  });
  rows.sort(({ p: a }, { p: b }) => (sort === "title" ? a.main.title.localeCompare(b.main.title)
    : sort === "lines" ? b.lines - a.lines : b.updatedAt.localeCompare(a.updatedAt)) || key(a).localeCompare(key(b)));
  return { all, rows, sort, setSort, input, setInput, loading: index.data?.query !== input.trim(), error: index.error };
}

export function ProjectIndex({ userId, index, selected }: { userId: string; index: ReturnType<typeof useProjectIndex>; selected?: MemoryProject }) {
  const { rows, sort, setSort, input, setInput, error, loading } = index;
  const now = useNow();
  return (
    <section className="mem-projects" aria-label="Browse projects">
      <div className="mp-tools">
        <label className="mp-search"><Icon name="search" /><input type="search" aria-label="Search projects" placeholder="Search projects"
          value={input} onChange={(e) => setInput(e.target.value)} /></label>
        <div className="mp-order">
          <span className="eyebrow">{count(rows.length, "project")}</span>
          <label>{sorts[sort]}<Icon name="down" />
            <select aria-label="Sort projects" value={sort} onChange={(e) => setSort(e.target.value as Sort)}>
              {Object.entries(sorts).map(([value, word]) => <option key={value} value={value}>{word}</option>)}
            </select>
          </label>
        </div>
      </div>
      <div className="mp-list">
        <ErrorText error={error} />
        {!rows.length && !error && <p className="muted empty">{loading ? "Loading…" : input.trim() ? "No matching projects." : "No project memories yet."}</p>}
        {rows.map(({ p, id, summary }) => (
          <a key={key(p)} href={href({ page: "memory", userId, pool: p.pool, ...(id ? { id } : { project: p.project }) })}
            aria-current={selected === p ? "true" : undefined}>
            <span className="mp-top"><span>{p.main.title}{p.pool === "private" && <span className="mp-private" title="Private project"><Icon name="lock" /><span className="sr-only">Private project</span></span>}</span>
              <time className="num" dateTime={p.updatedAt} title={fullTime(p.updatedAt)}>{changed(p.updatedAt, now)}</time></span>
            <span className="mp-desc">{summary || "No summary yet"}</span>
            <span className="mp-count">{count(p.pages.length + (p.main.unsaved ? 0 : 1), "page")} · {count(p.lines, "line")}</span>
          </a>
        ))}
      </div>
    </section>
  );
}

export function OtherPages({ userId, project, onNew }: { userId: string; project: MemoryProject; onNew: () => void }) {
  return (
    <section className="mp-pages" aria-label="Other pages">
      <div className="mp-section">
        <h3>Other pages <span className="num">{project.pages.length}</span></h3>
        <button type="button" className="sm mp-new" onClick={onNew}><Icon name="plus" />New page</button>
      </div>
      {project.pages.map((p) => (
        <a key={p.id} href={href({ page: "memory", userId, pool: project.pool, id: p.id })}>
          <Icon name="file" /><span><strong>{p.title}</strong><span className="mp-desc">{p.summary || "No summary yet"}</span></span>
          <span className="num">{count(p.lines, "line")}</span><Icon name="right" />
        </a>
      ))}
      {!project.pages.length && <span className="muted">No other pages yet.</span>}
    </section>
  );
}
