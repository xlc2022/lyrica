// Hash routes, so lyricad serves one file and needs no fallback.
import { useEffect, useState } from "react";
import type { Pool } from "./api.ts";

export type Route =
  | { page: "home"; userId?: string }
  | { page: "login" }
  /**
   * `drawer`: opened with its settings drawer showing (`…/t/<pool>/<thread>/settings`).
   * `panel`: what the right panel shows beside the conversation (`…/panel/<its path>`);
   * below the split width the same address is that page on its own.
   */
  | { page: "thread"; userId: string; pool: Pool; threadId: string; drawer?: true; panel?: Panel }
  /** A thread's Files panel on its own (`…/t/<pool>/<thread>/files`), as it is below the split width; `path` is a file to show (`/files/<encoded path>`). */
  | { page: "files"; userId: string; pool: Pool; threadId: string; path?: string }
  /** A project's settings page, with its section. */
  | { page: "project"; userId: string; pool: Pool; threadId: string; section?: string }
  /** A project's threads list (`…/t/<pool>/<thread>/threads`): what the panel shows beside its chat, and this page on its own below the split width. */
  | { page: "threads"; userId: string; pool: Pool; threadId: string }
  /** The Memory page: a page or line of `pool` (`…/memory/<pool>/<id>`), a pool (`…/memory/<pool>`), the project index (`…/memory/projects`), or a project’s main page (`?project=`). */
  | { page: "memory"; userId: string; pool?: Pool; id?: string; project?: string; projects?: true }
  | { page: "sleep"; userId: string }
  /** A history page. `q` and `at` (the page number) ride in the address as `?q=&page=` so Back returns to the same search and page. */
  | { page: "history"; userId: string; kind: "sleep" | "memory" | "journal"; pool?: Pool; id?: string; q?: string; at?: number }
  | { page: "notifications"; userId: string }
  /**
   * The Models area, at one of its tabs (Overview when none). `add` is a page under its tab: "host" is Add model host
   * under Hosts and endpoints (`…/hosts/add-host`), "text" is Download text model under Downloads (`…/downloads/text`),
   * "image" Download image model (`…/images/download`) and "review" To review (`…/images/review`) under Image models;
   * "history" is Download history (`…/downloads/history`). `host` on Add model host pairs that host again (`?host=`).
   * "workflow" is Edit workflow under Image models (`…/images/workflow?host=&recipe=`): the workflow of a model on that
   * host (its own custom one, or the built-in template it runs on), or with no `recipe` the draft an import just made.
   * `q` and `at` (the page number) ride in the address as `?q=&page=` on Call history and Download history, so Back returns to the same search and page.
   */
  | { page: "models"; userId: string; tab?: ModelsTab; add?: ModelsPageUnder; host?: string; recipe?: string; project?: string; pool?: Pool; q?: string; at?: number }
  | { page: "settings"; userId: string; section?: string }
  | { page: "admin"; userId: string; section?: string };

export const MODELS_TABS = ["overview", "tasks", "text", "images", "hosts", "downloads", "cleanup", "calls"] as const;
export type ModelsTab = (typeof MODELS_TABS)[number];
export type ModelsPageUnder = "host" | "text" | "image" | "review" | "history" | "workflow";
/** Each page under a tab, by the tab and the address's last part. */
const UNDER: { tab: ModelsTab; part: string; add: ModelsPageUnder }[] = [
  { tab: "hosts", part: "add-host", add: "host" },
  { tab: "downloads", part: "text", add: "text" },
  { tab: "downloads", part: "history", add: "history" },
  { tab: "images", part: "download", add: "image" },
  { tab: "images", part: "review", add: "review" },
  { tab: "images", part: "workflow", add: "workflow" },
];

/** What the panel can show: a thread (with its drawer), a thread's files, a project's settings or threads list, or a memory. */
export type Panel =
  | { page: "thread"; pool: Pool; threadId: string; drawer?: true }
  | { page: "files"; pool: Pool; threadId: string; path?: string }
  | { page: "project"; pool: Pool; threadId: string; section?: string }
  | { page: "threads"; pool: Pool; threadId: string }
  | { page: "memory"; pool: Pool; id: string };

/** The panel's own page, as a route of its own. */
export const panelRoute = (userId: string, p: Panel): Route => ({ ...p, userId });

/** A page the panel can show, as the panel's part of an address; undefined for any other page. */
export function asPanel(r: Route): Panel | undefined {
  return r.page === "thread" ? { page: "thread", pool: r.pool, threadId: r.threadId, ...(r.drawer ? { drawer: true as const } : {}) }
    : r.page === "files" ? { page: "files", pool: r.pool, threadId: r.threadId, ...(r.path ? { path: r.path } : {}) }
    : r.page === "project" ? { page: "project", pool: r.pool, threadId: r.threadId, ...(r.section ? { section: r.section } : {}) }
    : r.page === "threads" ? { page: "threads", pool: r.pool, threadId: r.threadId }
    : r.page === "memory" && r.pool && r.id ? { page: "memory", pool: r.pool, id: r.id }
    : undefined;
}

/** One part of an address, decoded; as written where its escapes are broken (a link cut off, or edited by hand). */
const decode = (part: string) => { try { return decodeURIComponent(part); } catch { return part; } };

export function parse(hash: string): Route {
  const [rawPath = "", rawQuery] = hash.replace(/^#/, "").split("?");
  // A history list's search text and page number ride in the address; only meaningful values are kept (page 1 is the default).
  const params = new URLSearchParams(rawQuery ?? "");
  const q = params.get("q") || undefined;
  const pageNum = Number(params.get("page")) > 1 ? Number(params.get("page")) : undefined;
  const [, ...parts] = rawPath.split("/").map(decode);
  const [first, userId, section, a, b, ...more] = parts;
  const c = more[0];
  if (first === "login") return { page: "login" };
  if (first !== "u" || !userId) return { page: "home" };
  const pool = a === "general" || a === "private" ? a : undefined;
  if (section === "t" && pool && b) {
    const drawer = c === "settings";
    const at = more.indexOf("panel");
    const inner = at >= 0 ? parse(`#/u/${encodeURIComponent(userId)}/${more.slice(at + 1).map(encodeURIComponent).join("/")}`) : undefined;
    if (c === "files") return { page: "files", userId, pool, threadId: b, ...(more[1] ? { path: more[1] } : {}) };
    if (c === "threads") return { page: "threads", userId, pool, threadId: b };
    const panel = inner && asPanel(inner);
    return { page: "thread", userId, pool, threadId: b, ...(drawer ? { drawer: true as const } : {}), ...(panel ? { panel } : {}) };
  }
  if (section === "p" && pool && b) return { page: "project", userId, pool, threadId: b, ...(c ? { section: c } : {}) };
  if (section === "history" && a === "sleep") return { page: "history", userId, kind: "sleep", ...(q ? { q } : {}), ...(pageNum ? { at: pageNum } : {}) };
  if (section === "history" && a === "journal") return { page: "history", userId, kind: "journal", ...(b === "general" || b === "private" ? { pool: b } : {}), ...(q ? { q } : {}), ...(pageNum ? { at: pageNum } : {}) };
  if (section === "history" && a === "memory" && (b === "general" || b === "private") && c) return { page: "history", userId, kind: "memory", pool: b, id: c, ...(q ? { q } : {}), ...(pageNum ? { at: pageNum } : {}) };
  if (section === "memory" && a === "projects") return { page: "memory", userId, projects: true };
  if (section === "memory") return { page: "memory", userId, pool, id: pool ? b : undefined, ...(pool && !b && params.get("project") ? { project: params.get("project")! } : {}) };
  if (section === "sleep") return { page: "sleep", userId };
  if (section === "notifications") return { page: "notifications", userId };
  if (section === "models") {
    const tab = MODELS_TABS.find((t) => t === a);
    const add = UNDER.find((x) => x.tab === tab && x.part === b)?.add;
    return { page: "models", userId, ...(tab && tab !== "overview" ? { tab } : {}), ...(add ? { add } : {}), ...((add === "host" || add === "workflow") && params.get("host") ? { host: params.get("host")! } : {}), ...(add === "workflow" && params.get("recipe") ? { recipe: params.get("recipe")! } : {}), ...(tab === "calls" && params.get("project") ? { project: params.get("project")!, pool: params.get("pool") === "private" ? "private" as const : "general" as const } : {}), ...(q ? { q } : {}), ...(pageNum ? { at: pageNum } : {}) };
  }
  // Settings → Endpoints moved to Models → Hosts and endpoints, Settings → Model presets to Models → Tasks.
  if (section === "settings" && a === "endpoints") return { page: "models", userId, tab: "hosts" };
  if (section === "settings" && a === "profiles") return { page: "models", userId, tab: "tasks" };
  // Settings → Sleep moved onto the Sleep page's cards.
  if (section === "settings" && a === "sleep") return { page: "sleep", userId };
  // A section may have pages of its own under it (settings/machines/new): the rest of the path rides along.
  const rest = [a, b, ...more].filter((x): x is string => x !== undefined).join("/");
  if (section === "settings") return { page: "settings", userId, ...(rest ? { section: rest } : {}) };
  if (section === "admin") return { page: "admin", userId, ...(rest ? { section: rest } : {}) };
  // The control panel became Settings and Administration.
  if (section === "panel") return { page: "settings", userId };
  return { page: "home", userId };
}

/** The address query carrying a history list's search text and page number; empty at the defaults. */
function pageQuery(r: { q?: string; at?: number }, filters: Record<string, string> = {}): string {
  const qs = new URLSearchParams(filters);
  if (r.q) qs.set("q", r.q);
  if (r.at && r.at > 1) qs.set("page", String(r.at));
  const s = qs.toString();
  return s ? `?${s}` : "";
}

export function href(r: Route): string {
  const e = encodeURIComponent;
  switch (r.page) {
    case "home": return r.userId ? `#/u/${e(r.userId)}` : "#/";
    case "login": return "#/login";
    case "thread": {
      const own = `#/u/${e(r.userId)}/t/${r.pool}/${e(r.threadId)}` + (r.drawer ? "/settings" : "");
      return r.panel ? `${own}/panel/${href(panelRoute(r.userId, r.panel)).split("/").slice(3).join("/")}` : own;
    }
    case "files": return `#/u/${e(r.userId)}/t/${r.pool}/${e(r.threadId)}/files` + (r.path ? `/${e(r.path)}` : "");
    case "project": return `#/u/${e(r.userId)}/p/${r.pool}/${e(r.threadId)}` + (r.section ? `/${e(r.section)}` : "");
    case "threads": return `#/u/${e(r.userId)}/t/${r.pool}/${e(r.threadId)}/threads`;
    case "memory": return `#/u/${e(r.userId)}/memory` + (r.projects ? "/projects" : r.pool && r.id ? `/${r.pool}/${e(r.id)}` : r.pool ? `/${r.pool}${r.project ? `?project=${e(r.project)}` : ""}` : "");
    case "history": return `#/u/${e(r.userId)}/history/${r.kind}` + (r.kind === "memory" && r.pool && r.id ? `/${r.pool}/${e(r.id)}` : r.kind === "journal" && r.pool ? `/${r.pool}` : "") + pageQuery(r);
    case "sleep": return `#/u/${e(r.userId)}/sleep`;
    case "notifications": return `#/u/${e(r.userId)}/notifications`;
    case "models": {
      const under = UNDER.find((x) => x.tab === r.tab && x.add === r.add);
      return `#/u/${e(r.userId)}/models` + (r.tab && r.tab !== "overview" ? `/${r.tab}` : "") + (under ? `/${under.part}` : "") + pageQuery(r, r.tab === "calls" && r.project ? { project: r.project, pool: r.pool ?? "general" } : r.add === "host" && r.host ? { host: r.host } : r.add === "workflow" && r.host ? { host: r.host, ...(r.recipe ? { recipe: r.recipe } : {}) } : {});
    }
    case "settings": return `#/u/${e(r.userId)}/settings` + (r.section ? `/${r.section.split("/").map(e).join("/")}` : "");
    case "admin": return `#/u/${e(r.userId)}/admin` + (r.section ? `/${r.section.split("/").map(e).join("/")}` : "");
  }
}

/**
 * Where a cited ID leads: a thread or one of its messages opens the thread,
 * anything else the memory. An ID in the other pool carries it: `general/l:1a2b3c4d`.
 */
export function idHref(userId: string, pool: Pool, id: string): string {
  const [, other, bare = id] = /^(?:(general|private)\/)?(.*)$/s.exec(id) ?? [];
  const p = (other as Pool | undefined) ?? pool;
  const thread = /^[te]:([^#]+)/.exec(bare)?.[1];
  return thread ? href({ page: "thread", userId, pool: p, threadId: thread }) : href({ page: "memory", userId, pool: p, id: bare });
}

/**
 * Where a recalled ID leads (a recall marker's list): a message is read in the memory browser as
 * short-term memory, with its thread under Came from; a whole thread opens itself. Citations in
 * the agent's prose keep `idHref`, which opens a message's thread.
 */
export function recalledHref(userId: string, pool: Pool, id: string): string {
  const [, other, bare = id] = /^(?:(general|private)\/)?(.*)$/s.exec(id) ?? [];
  const p = (other as Pool | undefined) ?? pool;
  const thread = /^t:(.+)$/.exec(bare)?.[1];
  return thread ? href({ page: "thread", userId, pool: p, threadId: thread }) : href({ page: "memory", userId, pool: p, id: bare });
}

export const go = (r: Route) => { location.hash = href(r); };

/** The route at the current address; an address that moved is replaced by its new one (settings/endpoints, settings/profiles). */
function current(): Route {
  const r = parse(location.hash);
  if (r.page === "models" && !location.hash.includes("/models")) history.replaceState(null, "", href(r));
  return r;
}

/** The address before the last move inside the app ("" when the page was opened at its own address): a page's way back. */
let previous = "";
export const cameFrom = () => previous;

export function useRoute(): Route {
  const [route, setRoute] = useState(current);
  useEffect(() => {
    const on = (e: HashChangeEvent) => { previous = new URL(e.oldURL).hash; setRoute(current()); };
    addEventListener("hashchange", on);
    return () => removeEventListener("hashchange", on);
  }, []);
  return route;
}
