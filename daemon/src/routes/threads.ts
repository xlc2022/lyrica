// Pictures and offline pages for messages, subagent roles and workflows, thread groups, sharing, and the thread list and each thread's own settings.

import { checkGrant, checkLoras, type ThreadLoras, DEFAULT_THINKING, PushStore, type PushSettings } from "@lyrica/core";
import { ownHosts, pushTarget } from "../push.ts";
import {
  recentWorkAllowed, searchableText, WELCOME_LIMITS, THINKING_LEVELS, CloudModelForbidden, NoModel, type Pool, type PoolStore, type Thread,
  type ThreadPref, type User, kiwixAddress, kiwixArticle, kiwixPicture,
} from "@lyrica/core";
import type * as Api from "../api.ts";
import { THREAD_TASKS } from "../api.ts";
import { HttpError, route, sendStream, type Route } from "../http.ts";
import type { Lyricad } from "../lyricad.ts";
import { SEARCH_PAGE, searchMessages } from "../search.ts";
import { sweepLine } from "../sweep.ts";
import { byteRange, checkPool, display, linkFor, owner, pick, poolOf, roles, shownPools, threadOf, toRef, toRefs } from "./shared.ts";
import { anchorOfCall, changeNetwork, deleteThread, lookups, newThreadsOffering, summary, threadSettings } from "./thread-helpers.ts";
import type { RouteContext } from "./context.ts";

/** The composer's unsent text, in bytes. */
const DRAFT_LIMIT = 64 * 1024;

function toolList(tools: unknown): string[] {
  if (tools === undefined) return [];
  if (!Array.isArray(tools) || !tools.every((t) => typeof t === "string")) throw new Error("a role's tools are a list of tool names");
  return tools;
}

/**
 * A thread with its child threads (forks, copies) nested under it. Subagents
 * aren't listed: they live inline, in their parent's delegate cards.
 */
function tree(d: Lyricad, user: User, pool: Pool, store: PoolStore, threads: Thread[], prefs: Map<string, ThreadPref>): Api.ThreadSummary[] {
  const listed = threads.filter((th) => !th.subagent);
  const children = new Map<string, Thread[]>();
  const nested = (th: Thread) => !!th.parent && listed.some((p) => p.id === th.parent);
  for (const th of listed) if (nested(th)) children.set(th.parent!, [...(children.get(th.parent!) ?? []), th]);
  const look = lookups(d, user);
  const build = (th: Thread): Api.ThreadSummary => summary(d, user, pool, store, th, (children.get(th.id) ?? []).map(build), look, prefs);
  return listed.filter((th) => !nested(th)).map(build);
}

const WORKSPACE_KEYS = ["grants", "internet", "services", "hosts", "uploads", "pageReader", "mullvad", "mode", "webSearch", "images", "machines", "repositories", "mcpServers"] as const;

/** A thread's subagents, child threads and branches, and theirs, hidden ones included. They all share its local-only switch: they hold its words and work in its folders. */
function descendants(d: Lyricad, user: User, pool: Pool, threadId: string): string[] {
  return owner(d, user, (o) => {
    const out: string[] = [];
    const walk = (id: string) => {
      for (const children of [false, true]) for (const c of o[pool].listThreads({ includeHidden: true, parent: id, children })) { out.push(c.id); walk(c.id); }
    };
    walk(threadId);
    return out;
  });
}

/**
 * Applies a settings change, or refuses all of it with the reason: what the
 * router would refuse (a cloud model where only local ones are allowed) and
 * what the workspace would refuse (folders, hosts, a subagent wider than its
 * parent) are checked before anything is written.
 */
function changeSettings(d: Lyricad, user: User, pool: Pool, thread: Thread, change: Api.ThreadSettingsChange): void {
  const { models, workspace } = d.services!;
  const current = models.callContext(user.id, pool, thread.id);
  const ws = workspace.settings(user.id);
  const parent = ws.thread(thread.id).parent;

  // Models: the same rules the router applies at the next turn.
  const localOnly = change.localOnly ?? current.localOnly;
  if (pool === "private" && !localOnly) throw new CloudModelForbidden("a private thread is always local-only");
  // A thread and those under it message each other or work in one folder, so local-only is set on the top one and covers them all.
  if (thread.parent && localOnly !== current.localOnly) throw new Error("this thread follows the local-only switch of the thread it came from");
  if (change.preset !== undefined && change.preset !== null) {
    const p = models.preset(user.id, change.preset);
    if (!p) throw new Error(`no preset ${change.preset}`);
    if (localOnly && p.scope !== "private") throw new CloudModelForbidden("a private or local-only thread can use only private presets");
  }
  if (change.ablate != null && typeof change.ablate !== "boolean") throw new Error("ablate is true, false or null");
  if (change.thinking !== undefined && change.thinking !== null && !THINKING_LEVELS.includes(change.thinking)) throw new Error("thinking is off, low, medium or high");
  const overrides = { ...current.overrides };
  for (const [task, ref] of Object.entries(change.models ?? {})) {
    if (!(THREAD_TASKS as readonly string[]).includes(task)) throw new Error(`a thread can't choose a model for ${task}`);
    // Only a project chat makes looks (watch.ts), so only it has a Watching model to choose.
    if (task === "watching" && !thread.project) throw new Error("only a project chat chooses a model for watching");
    if (ref) overrides[task as Api.ThreadTask] = Array.isArray(ref) ? toRefs(ref) : [toRef(ref)];
    else delete overrides[task as Api.ThreadTask];
  }
  const preset = change.preset === undefined ? current.preset : change.preset;
  const next = { ...current, localOnly, overrides, ...(preset ? { preset } : {}) };
  for (const [task, list] of Object.entries(overrides) as [Api.ThreadTask, Api.ModelRef[]][]) {
    if (change.models && task in change.models) overrides[task] = models.checkThreadList(next, task, list, current.overrides?.[task]);
    // A pick kept from before is checked only when the thread turns local-only, and only for a cloud model: one that is
    // switched off or no longer does the job is skipped at its next use, and doesn't hold up another setting.
    else if (localOnly && !current.localOnly) for (const ref of list) {
      try { models.checkThreadList(next, task, [ref]); } catch (err) { if (err instanceof CloudModelForbidden) throw err; }
    }
  }
  // LoRA strengths are for the model it will talk on, this change's model applied: checked before anything is written.
  const loras = change.loras === undefined ? undefined
    : chosenLoras(models.resolve("chat", next, {}, { evenIfDown: true }).offering, change.loras);
  if (change.unlogged === false && thread.parent) {
    owner(d, user, (o) => { if (o[pool].getThread(thread.parent!)?.unlogged) throw new Error("this thread's parent isn't logged, so it can't be logged either"); });
  }

  for (const k of ["webSearch", "images"] as const) if (change[k] !== undefined && typeof change[k] !== "boolean") throw new Error(`${k} is true or false`);
  if (change.fallback !== undefined && change.fallback !== null && typeof change.fallback !== "boolean") throw new Error("fallback is true, false or null");
  // The workspace checks grants, hosts, mode, switches, machines and the parent's limits, and writes only if all pass.
  const wsChange = pick(change, [...WORKSPACE_KEYS]);
  // The mode of a project's thread is the user's to choose, not capped by the project chat's (DESIGN.md, Permission modes).
  const projectThread = !!parent && owner(d, user, (o) => o[pool].projectOf(thread.id)) === parent;
  if (Object.keys(wsChange).length) changeNetwork(d, user, pool, change.running, () => { ws.setThread(thread.id, pool, wsChange, { ownMode: projectThread }); });

  if (change.localOnly !== undefined && pool === "general") {
    models.setLocalOnly(user.id, pool, thread.id, change.localOnly);
    for (const id of descendants(d, user, pool, thread.id)) models.setLocalOnly(user.id, pool, id, change.localOnly);
  }
  if (change.preset !== undefined) models.setThreadPreset(user.id, pool, thread.id, change.preset);
  if (change.ablate !== undefined) models.setThreadAblation(user.id, thread.id, change.ablate);
  if (change.thinking !== undefined) models.setThinking(user.id, thread.id, change.thinking);
  for (const task of Object.keys(change.models ?? {})) models.setThreadModel(user.id, pool, thread.id, task as Api.ThreadTask, overrides[task as Api.ThreadTask]);
  if (change.unlogged !== undefined) owner(d, user, (o) => o[pool].setUnlogged(thread.id, !!change.unlogged));
  if (change.fallback !== undefined) models.setThreadFallback(user.id, thread.id, change.fallback);
  if (loras !== undefined) models.setThreadLoras(user.id, thread.id, loras);
  // A new conversation model drops strengths set for the one before.
  else if (current.loras && (change.models || change.preset !== undefined)) {
    let now: string | undefined;
    // No model it may use leaves the strengths for none; any other failure goes through rather than dropping them.
    try { now = models.resolve("chat", models.callContext(user.id, pool, thread.id), {}, { evenIfDown: true }).offering.id; } catch (e) { if (!(e instanceof NoModel) && !(e instanceof CloudModelForbidden)) throw e; }
    if (now !== current.loras.offering) models.setThreadLoras(user.id, thread.id, null);
  }
}

/** Strengths sent for a model, checked against the LoRAs it loads; null or none clears them. */
function chosenLoras(offering: { id: string; chatLoras?: { file: string; strength: number }[] }, list: { file: string; strength: number }[] | null): ThreadLoras | null {
  if (list === null || (Array.isArray(list) && !list.length)) return null;
  const v = checkLoras({ offering: offering.id, list });
  for (const l of v.list) if (!offering.chatLoras?.some((x) => x.file === l.file)) throw new Error(`the conversation model doesn't load the LoRA ${l.file}`);
  return v;
}

/** Fold eligibility is checked for every moved thread before changing any parent. */
function checkFold(d: Lyricad, user: User, pool: Pool, store: PoolStore, projectId: string, threadId: string): void {
  const s = d.services!, project = store.getThread(projectId), thread = store.getThread(threadId);
  if (!project?.project || !thread) throw new HttpError(404, "no such project or thread in this pool");
  if (projectId === threadId || thread.project || thread.child || thread.subagent) throw new HttpError(400, "only top-level non-project work can be folded");
  const moved = [thread, ...store.daughters(threadId)];
  if (!s.models.callContext(user.id, pool, projectId).localOnly && moved.some(t => s.models.callContext(user.id, pool, t.id).localOnly)) throw new HttpError(400, "local-only work needs a local-only project chat");
}

function moveWork(d: Lyricad, user: User, pool: Pool, store: PoolStore, projectId: string, threadId: string, anchor: number, childrenOnly = false): void {
  const s = d.services!;
  checkFold(d, user, pool, store, projectId, threadId);
  const ids = store.foldThread(projectId, threadId, childrenOnly);
  for (const id of ids) {
    s.workspace.settings(user.id).reparent(id, projectId, pool);
    if (s.models.callContext(user.id, pool, projectId).localOnly) for (const t of [id, ...descendants(d, user, pool, id)]) s.models.setLocalOnly(user.id, pool, t, true);
    s.children.adopt(user.id, pool, id, projectId, anchor);
    s.host.reload(user.id, pool, id);
  }
}

function foldWork(d: Lyricad, user: User, pool: Pool, projectId: string, threadId: string, at?: number): Api.ThreadSummary {
  const view = d.services!.memory.openThreadView(user.id, pool);
  try {
    moveWork(d, user, pool, view.own, projectId, threadId, at ?? view.own.nextEntryN(projectId));
    return summary(d, user, pool, view.own, view.own.getThread(threadId)!, []);
  } finally { view.close(); }
}

function pushInfo(d: Lyricad, user: User): Api.PushInfo {
  const store = new PushStore(d.services!.users.userDb(user.id)), settings = store.settings(), lastFailure = store.failure();
  const url = settings ? new URL(settings.url) : undefined;
  return { host: url?.host ?? "", path: url ? "/•••" : "", set: !!settings, token: !!settings?.token, link: settings?.link ?? false, ...(lastFailure ? { lastFailure } : {}) };
}

/** Pictures. */
export function pictureRoutes(c: RouteContext): Route[] {
  const { d, s, u, t, imageUser, imageFile } = c;
  return [
    // Principles 1 and 2: images for display, confined to this user's encrypted folders.
    route("GET", `${t}/file`, (r) => {
      const user = imageUser(r);
      const pool = poolOf(r), threadId = r.params.threadId!;
      const view = s().memory.openThreadView(user.id, pool);
      try { if (!view.own.getThread(threadId)) throw new HttpError(404, "no such thread"); } finally { view.close(); }
      const range = byteRange(r);
      let file;
      try { file = imageFile(() => s().workspace.imageFiles({ userId: user.id, pool, threadId }).content(r.query.get("path") ?? "", range)); }
      catch (err) { if (err instanceof RangeError) throw new HttpError(416, "the range is outside the file"); throw err; }
      const end = range ? Math.min(range.end ?? file.size - 1, file.size - 1) : file.size - 1;
      r.res.writeHead(range ? 206 : 200, { "content-type": file.type, "content-length": String(range ? end - range.start + 1 : file.size), "cache-control": "no-store",
        "accept-ranges": "bytes", ...(range ? { "content-range": `bytes ${range.start}-${end}/${file.size}` } : {}),
        "content-security-policy": "default-src 'none'; sandbox", "x-content-type-options": "nosniff" });
      sendStream(file.stream, r.res);
      return undefined;
    }),
    // A picture of the offline copy of Wikipedia, for a message to show: kiwix-serve's alone, so none leaves the server.
    route("GET", `${u}/web/picture`, async (r) => {
      imageUser(r);
      const address = kiwixAddress(d.keyring.self());
      const picture = address ? await kiwixPicture(address, r.query.get("url") ?? "") : undefined;
      if (!picture) throw new HttpError(404, "not a picture of the offline copy");
      r.res.writeHead(200, { "content-type": picture.mimeType, "content-length": String(picture.bytes.length), "cache-control": "no-store",
        "content-security-policy": "default-src 'none'; sandbox", "x-content-type-options": "nosniff" });
      r.res.end(picture.bytes);
      return undefined;
    }),
    // An article of the offline copy, for a source to open in the app: kiwix-serve's alone, never fetched online.
    route("GET", `${u}/web/page`, async (r): Promise<Api.OfflinePage> => {
      imageUser(r);
      const address = kiwixAddress(d.keyring.self());
      const article = address ? await kiwixArticle(address, r.query.get("url") ?? "") : undefined;
      if (!article) throw new HttpError(404, "not a page of the offline copy");
      return article;
    }),
  ];
}

/** Subagent roles and saved workflows, in the user's user.db. */
export function roleRoutes(c: RouteContext): Route[] {
  const { d, s, u } = c;
  return [
    route("GET", `${u}/roles`, (r) => roles(d, d.userFor(r).id)),
    route("PUT", `${u}/roles/:name`, async (r) => {
      const user = d.userFor(r);
      const role = await r.json<Api.Role>();
      s().delegation.store.setRole(user.id, {
        name: r.params.name!, description: String(role.description ?? ""), prompt: String(role.prompt ?? ""), tier: role.tier,
        tools: toolList(role.tools), readOnly: !!role.readOnly, thinking: role.thinking ?? DEFAULT_THINKING,
      });
      return roles(d, user.id);
    }),
    route("DELETE", `${u}/roles/:name`, (r) => {
      const user = d.userFor(r);
      s().delegation.store.removeRole(user.id, r.params.name!);
      return roles(d, user.id);
    }),
    route("GET", `${u}/workflows`, (r) => s().delegation.workflows(d.userFor(r).id)),
    route("PUT", `${u}/workflows/:name`, async (r) => {
      const user = d.userFor(r);
      const w = await r.json<Api.Workflow>();
      if (!w.spec || typeof w.spec !== "object") throw new Error("a workflow needs a spec: a chain, loop or council");
      // Models are saved by offering ID, so a rename breaks nothing, and indexed so Clean up and pruning see them.
      s().delegation.store.setWorkflow(user.id, { name: r.params.name!, description: String(w.description ?? ""), spec: s().models.workflowSpec(user.id, w.spec) });
      s().models.reindex(user.id);
      return s().delegation.workflows(user.id);
    }),
    route("DELETE", `${u}/workflows/:name`, (r) => {
      const user = d.userFor(r);
      s().delegation.store.removeWorkflow(user.id, r.params.name!);
      return s().delegation.workflows(user.id);
    }),

  ];
}

/** The user's own groups of threads. */
export function groupRoutes(c: RouteContext): Route[] {
  const { d, s, u } = c;
  return [
    route("GET", `${u}/thread-groups`, (r): Api.ThreadGroup[] => s().prefs.groups(d.userFor(r).id)),
    route("POST", `${u}/thread-groups`, async (r): Promise<Api.ThreadGroup> => s().prefs.addGroup(d.userFor(r).id, String((await r.json<Api.NewThreadGroup>()).name ?? ""))),
    route("PATCH", `${u}/thread-groups/:groupId`, async (r): Promise<Api.ThreadGroup> => s().prefs.renameGroup(d.userFor(r).id, r.params.groupId!, String((await r.json<Api.NewThreadGroup>()).name ?? ""))),
    route("DELETE", `${u}/thread-groups/:groupId`, (r) => { s().prefs.removeGroup(d.userFor(r).id, r.params.groupId!); return { ok: true }; }),

    route("GET", `${u}/push`, r => pushInfo(d, d.userFor(r))),
    route("PUT", `${u}/push`, async r => {
      const user = d.userFor(r);
      const body = await r.json<PushSettings>();
      if (!body || typeof body.url !== "string" || typeof body.link !== "boolean" || typeof body.origin !== "string" || (body.token !== undefined && (typeof body.token !== "string" || /[\r\n]/.test(body.token)))) throw new HttpError(400, "Invalid push settings.");
      let origin: URL;
      try {
        origin = new URL(body.origin);
        if (!["http:", "https:"].includes(origin.protocol) || origin.origin !== body.origin) throw new Error();
        await pushTarget(body.url, user.admin, undefined, ownHosts(d));
      } catch { throw new HttpError(400, "Push requires an allowed HTTP or HTTPS destination and a valid origin."); }
      new PushStore(s().users.userDb(user.id)).save({ url: body.url, token: body.token, link: body.link, origin: origin.origin });
      void d.push.check(user, true).catch(() => d.log("push check failed"));
      return pushInfo(d, user);
    }),
    route("DELETE", `${u}/push`, r => {
      new PushStore(s().users.userDb(d.userFor(r).id)).off();
      r.res.writeHead(204); r.res.end();
    }),
    route("POST", `${u}/push/test`, async r => {
      const user = d.userFor(r);
      const settings: PushSettings | undefined = new PushStore(s().users.userDb(user.id)).settings();
      if (!settings) throw new HttpError(400, "Save a push URL first.");
      const result = await d.push.send(user, settings, "Test from Lyrica.");
      if (result.status >= 200 && result.status < 300) { r.res.writeHead(204); r.res.end(); }
      else { r.res.writeHead(502, { "Content-Type": "application/json" }); r.res.end(JSON.stringify(result)); }
    }),
  ];
}

/** Share with, and Notifications (daemon/src/notifications.ts). */
export function shareRoutes(c: RouteContext): Route[] {
  const { d, s, u, t } = c;
  return [
    route("GET", `${u}/people`, (r): Api.Person[] => {
      const user = d.userFor(r);
      const linked = new Set(s().users.linked(user.id));
      return s().users.all().filter((x) => x.id !== user.id).map((x) => ({ id: x.id, displayName: x.profile.displayName, linked: linked.has(x.id) }));
    }),
    route("POST", `${t}/share`, async (r) => {
      const user = d.userFor(r);
      const { to } = await r.json<Api.ShareRequest>();
      const recipient = typeof to === "string" ? s().users.get(to) : undefined;
      if (!recipient || recipient.id === user.id) throw new HttpError(400, "pick another user on this server");
      const pool = poolOf(r);
      owner(d, user, (o) => {
        const thread = threadOf(o, r);
        if (thread.project) throw new HttpError(400, "a project isn't shared; share one of its threads");
        if (thread.subagent) throw new HttpError(400, "a subagent's thread isn't shared on its own");
        // The conversation alone (PoolStore.exportEntries), with the pool rules it came with.
        s().shares.send({
          from: user.id, to: recipient.id, ...(thread.title ? { title: thread.title } : {}), pool, unlogged: thread.unlogged,
          localOnly: s().models.callContext(user.id, pool, thread.id).localOnly, entries: o[pool].exportEntries(thread.id),
        });
      });
      return { ok: true };
    }),
  ];
}

/** Threads. */
export function threadRoutes(c: RouteContext): Route[] {
  const { d, deleting, s, u, t } = c;
  return [
    route("GET", `${u}/threads`, (r) => {
      const user = d.userFor(r);
      const all = r.query.get("all") === "1";
      const iface = r.query.get("interface") ?? "web";
      const show = display(d, user.id);
      const prefs = s().prefs.all(user.id);
      const projects = all ? "all" : show.projects;
      return owner(d, user, (o) => (["general", "private"] as const)
        .filter((p) => all || (p === "general" ? show.showGeneral : show.showPrivate))
        .flatMap((p) => tree(d, user, p, o[p], o[p].listThreads({ includeHidden: all || show.showHidden }).filter((x) => x.interface === iface), prefs))
        .filter((x) => projects === "all" || (projects === "only") === !!x.project)
        .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt)));
    }),
    // Message search (docs/daemon.md "Search"): what the thread list shows, through the owner view.
    route("GET", `${u}/search`, (r): Api.SearchResults => {
      const user = d.userFor(r);
      const q = r.query.get("q")?.trim() ?? "";
      const only = r.query.get("pool") ? checkPool(r.query.get("pool")) : undefined;
      const show = display(d, user.id);
      const pools = shownPools(show).filter((p) => !only || p === only);
      const limit = Math.min(SEARCH_PAGE, Math.max(1, Number(r.query.get("limit") ?? SEARCH_PAGE) || SEARCH_PAGE));
      const before = r.query.get("before") || undefined;
      if (!searchableText(q) || !pools.length) return { hits: [] };
      return owner(d, user, (o) => ({ hits: searchMessages(o, pools, q, { limit, before, showHidden: show.showHidden, projects: show.projects }) }));
    }),
    route("POST", `${u}/threads`, async (r) => {
      const user = d.userFor(r);
      const input = await r.json<Api.NewThread>();
      const pool = checkPool(input.pool);
      return owner(d, user, (o) => {
        const thread = o[pool].createThread({
          interface: input.interface === "cli" ? "cli" : "web", title: input.title?.trim() || undefined,
          ...(input.project ? { project: true } : {}),
        });
        s().workspace.settings(user.id).startThread(thread.id, pool);
        // A new project starts pinned, with the default command rules.
        if (thread.project) { s().projects.pin(user.id, pool, thread.id, true); s().workspace.settings(user.id).seedCommandRules(pool, thread.id); }
        return summary(d, user, pool, o[pool], thread, []);
      });
    }),
    route("GET", `${u}/threads/:pool/recent`, (r): Api.ThreadSummary[] => {
      const user = d.userFor(r), pool = poolOf(r);
      const view = s().memory.openThreadView(user.id, pool);
      try {
        const projectId = r.query.get("project");
        if (projectId && !view.own.getThread(projectId)?.project) throw new HttpError(404, "no such project");
        const local = !!projectId && s().models.callContext(user.id, pool, projectId).localOnly;
        const top = Number(r.query.get("top") ?? 10);
        if (!Number.isInteger(top) || top < 1 || top > 10) throw new HttpError(400, "top is 1 to 10");
        // Newest first by the summary's own updatedAt, then only as many as are shown: each check and summary reads the databases.
        const look = lookups(d, user), prefs = s().prefs.all(user.id);
        const newest = view.own.listThreads().map((th) => ({ th, at: view.own.lastEntry(th.id)?.createdAt ?? th.createdAt })).sort((a, b) => b.at.localeCompare(a.at));
        const out: Api.ThreadSummary[] = [];
        for (const { th } of newest) {
          if (out.length >= top) break;
          if (recentWorkAllowed(th, s().models.callContext(user.id, pool, th.id).localOnly, local)) out.push(summary(d, user, pool, view.own, th, [], look, prefs));
        }
        return out;
      } finally { view.close(); }
    }),
    route("POST", `${t}/fold`, async (r) => {
      const user = d.userFor(r), pool = poolOf(r);
      const { threadId } = await r.json<Api.FoldThread>();
      d.refuseWhileDraining();
      if (typeof threadId !== "string") throw new HttpError(400, "fold needs a thread id");
      return foldWork(d, user, pool, r.params.threadId!, threadId);
    }),
    route("POST", `${t}/continue-as-project`, async (r) => {
      const user = d.userFor(r), pool = poolOf(r);
      d.refuseWhileDraining();
      const view = s().memory.openThreadView(user.id, pool);
      let project: Thread;
      try {
        const source = view.own.getThread(r.params.threadId!);
        if (!source) throw new HttpError(404, "no such thread");
        if (!recentWorkAllowed(source, false, true)) throw new HttpError(400, "continue needs a logged top-level non-project thread");
        const local = s().models.callContext(user.id, pool, source.id).localOnly;
        if (!local && view.own.daughters(source.id).some(th => s().models.callContext(user.id, pool, th.id).localOnly)) throw new HttpError(400, "local-only work needs a local-only project chat");
        project = view.own.createThread({ interface: source.interface, title: source.title, project: true });
        const ws = s().workspace.settings(user.id);
        try {
          s().models.inheritContext(s().models.callContext(user.id, pool, source.id), project.id);
          const { parent: _parent, ...settings } = ws.effective(source.id);
          // A folder the administrator has taken away since stays behind.
          const allowed = ws.allowed();
          const grants = settings.grants.filter((g) => { try { checkGrant(allowed, pool, g); return true; } catch { return false; } });
          ws.setThread(project.id, pool, { ...settings, grants });
          s().projects.pin(user.id, pool, project.id, true);
          ws.seedCommandRules(pool, project.id);
          moveWork(d, user, pool, view.own, project.id, source.id, 1, true);
        } catch (err) {
          // Nothing moved into it yet: an empty project isn't left behind.
          if (!view.own.daughters(project.id).length) {
            view.own.forgetThread(project.id, "lyrica");
            s().models.forgetThread(user.id, pool, project.id);
            s().projects.forget(user.id, pool, [project.id]);
            ws.forgetThreads([project.id]);
          }
          throw err;
        }
      } finally { view.close(); }
      await s().host.get(user.id, pool, project.id).send(`Continue from [t:${r.params.threadId!}].`, { recentThreadIds: [r.params.threadId!], recentWorkSource: r.params.threadId!, generated: true });
      const result = s().memory.openThreadView(user.id, pool);
      try { return summary(d, user, pool, result.own, result.own.getThread(project.id)!, []); } finally { result.close(); }
    }),
    route("POST", `${t}/folds/:callId/apply`, async (r) => {
      const user = d.userFor(r), pool = poolOf(r), projectId = r.params.threadId!;
      const { index } = await r.json<Api.ApplyFold>();
      d.refuseWhileDraining();
      const view = s().memory.openThreadView(user.id, pool);
      try {
        if (!view.own.getThread(projectId)?.project) throw new HttpError(400, "folds are a project chat's");
        const entries = view.own.entriesWithCall(projectId, r.params.callId!);
        const call = entries.flatMap(e => {
          const data = e.data as { message?: { role?: string; content?: unknown } };
          return data.message?.role === "assistant" && Array.isArray(data.message.content) ? data.message.content : [];
        }).find(p => p.type === "toolCall" && p.id === r.params.callId && p.name === "threads" && p.arguments?.action === "fold");
        const ids: unknown = call?.arguments?.ids;
        if (!Array.isArray(ids) || !ids.length || ids.length > WELCOME_LIMITS.threads || ids.some(id => typeof id !== "string") || new Set(ids).size !== ids.length) throw new HttpError(404, "no such fold suggestion");
        const wanted = index === undefined ? ids.map((_, i) => i) : [index];
        if (wanted.some(i => !Number.isInteger(i) || i < 0 || i >= ids.length)) throw new HttpError(400, "no such fold index");
        const started = s().projects.started(user.id, pool, projectId);
        const pending = wanted.filter(i => !started.has(`${r.params.callId}#${i}`));
        for (const i of pending) checkFold(d, user, pool, view.own, projectId, ids[i]);
        return pending.map(i => {
          const folded = foldWork(d, user, pool, projectId, ids[i], anchorOfCall(entries, r.params.callId!));
          s().projects.markStarted(user.id, pool, projectId, r.params.callId!, i, folded.id);
          return folded;
        });
      } finally { view.close(); }
    }),
    route("GET", t, (r) => {
      const user = d.userFor(r);
      return owner(d, user, (o) => summary(d, user, poolOf(r), o[poolOf(r)], threadOf(o, r), []));
    }),
    route("PATCH", t, async (r) => {
      const user = d.userFor(r);
      const change = await r.json<Api.ThreadChange>();
      const pool = poolOf(r);
      const before = owner(d, user, (o) => {
        const store = o[pool];
        const thread = threadOf(o, r);
        if (change.project !== undefined && change.project !== true) throw new HttpError(400, "a project can't be made a thread again");
        if (change.project && !thread.project) {
          try { store.setProject(thread.id); } catch (err) { throw new HttpError(409, (err as Error).message); }
          s().projects.pin(user.id, pool, thread.id, true);
          s().workspace.settings(user.id).seedCommandRules(pool, thread.id);
        }
        const project = !!store.getThread(thread.id)!.project;
        const settings = change.paused !== undefined || change.threadsModel !== undefined || change.threadsThinking !== undefined || change.threadsLoras !== undefined || change.threadsFallback !== undefined || change.watchThreads !== undefined || change.checkInOnThreads !== undefined || change.askFirstInstructions !== undefined || change.threadsStarts !== undefined || change.commandRules !== undefined || change.checks !== undefined || change.setup !== undefined;
        if ((change.instructions !== undefined || change.discardDraft !== undefined || change.outsideMemory !== undefined || settings) && !project) {
          throw new HttpError(400, "only a project has instructions and project settings");
        }
        if (change.title !== undefined) store.setTitle(thread.id, String(change.title));
        if (change.hidden !== undefined) store.setHidden(thread.id, !!change.hidden);
        // The user's own view of the thread, in user.db.
        if (change.group !== undefined) s().prefs.setGroup(user.id, pool, thread.id, change.group === null ? null : String(change.group));
        if (change.unread !== undefined) s().prefs.setUnread(user.id, pool, thread.id, !!change.unread);
        if (change.outsideMemory !== undefined) {
          if (typeof change.outsideMemory !== "boolean") throw new HttpError(400, "outsideMemory is true or false");
          store.setOutsideMemory(thread.id, change.outsideMemory);
        }
        if (change.instructions !== undefined) {
          try { store.setProjectInstructions(thread.id, String(change.instructions), `user:${user.id}`); } catch (err) { throw new HttpError(400, (err as Error).message); }
        }
        if (change.instructions !== undefined || change.discardDraft === true) s().projects.set(user.id, pool, thread.id, { draftInstructions: null });
        if (change.commandRules !== undefined) s().workspace.settings(user.id).setCommandRules(pool, thread.id, change.commandRules);
        if (change.checks !== undefined) {
          try { s().workspace.settings(user.id).setChecks(pool, thread.id, change.checks); } catch (err) { throw new HttpError(400, (err as Error).message); }
        }
        if (change.setup !== undefined) {
          try { s().workspace.settings(user.id).setSetup(pool, thread.id, change.setup); } catch (err) { throw new HttpError(400, (err as Error).message); }
        }
        // The checks a thread's own settings get (threadSettingsChange): the shape, the level, and models a thread of this pool may use.
        if (change.threadsModel !== undefined && change.threadsModel !== null) {
          const list = Array.isArray(change.threadsModel);
          const stored = s().projects.settings(user.id, pool, thread.id).model;
          const refs = s().models.checkThreadList(s().models.callContext(user.id, pool, thread.id), "chat", list ? toRefs(change.threadsModel) : [toRef(change.threadsModel)], stored && [stored].flat());
          change.threadsModel = refs.length ? list ? refs : refs[0]! : null;
        }
        if (change.threadsThinking !== undefined && change.threadsThinking !== null && !THINKING_LEVELS.includes(change.threadsThinking)) throw new HttpError(400, "threadsThinking is off, low, medium or high");
        if (change.threadsFallback !== undefined && change.threadsFallback !== null && typeof change.threadsFallback !== "boolean") throw new HttpError(400, "threadsFallback is true, false or null");
        // Strengths for the model its new threads start on, with this change's model applied.
        let threadsLoras: ThreadLoras | null | undefined;
        if (change.threadsLoras !== undefined) {
          try {
            threadsLoras = chosenLoras(newThreadsOffering(d, user, pool, thread.id, change.threadsModel === undefined ? s().projects.settings(user.id, pool, thread.id).model : change.threadsModel ?? undefined), change.threadsLoras);
          } catch (err) { throw new HttpError(400, (err as Error).message); }
        } else if (change.threadsModel !== undefined) threadsLoras = null; // as a thread's model change drops its strengths
        if (change.threadsStarts !== undefined && change.threadsStarts !== null && (!Number.isInteger(change.threadsStarts) || change.threadsStarts < 1)) throw new HttpError(400, "threadsStarts is a whole number from 1, or null");
        if (settings) {
          s().projects.set(user.id, pool, thread.id, {
            ...(change.paused !== undefined ? { paused: !!change.paused } : {}),
            ...(change.threadsModel !== undefined ? { model: change.threadsModel } : {}),
            ...(change.threadsThinking !== undefined ? { thinking: change.threadsThinking } : {}),
            ...(threadsLoras !== undefined ? { loras: threadsLoras } : {}),
            ...(change.threadsFallback !== undefined ? { fallback: change.threadsFallback } : {}),
            ...(change.watchThreads !== undefined ? { watch: !!change.watchThreads } : {}),
            ...(change.checkInOnThreads !== undefined ? { checkIn: !!change.checkInOnThreads } : {}),
            ...(change.askFirstInstructions !== undefined ? { askFirst: !!change.askFirstInstructions } : {}),
            ...(change.threadsStarts !== undefined ? { starts: change.threadsStarts } : {}),
          });
        }
        return { thread: thread.id, project, made: !!change.project && !thread.project, title: store.getThread(thread.id)!.title };
      });
      if (change.threadsModel !== undefined) s().models.reindex(user.id);
      // Paused or hidden, a project's working threads stop and nothing new starts.
      if (before.project && (change.paused === true || change.hidden === true)) await s().children.stopProject(user.id, pool, before.thread);
      // Resumed or shown again: its queued threads may start.
      if (before.project && (change.paused === false || change.hidden === false)) s().children.resume(user.id);
      // A thread made a project opens its next turn with the project's tools and guidance.
      if (before.made) s().host.reload(user.id, pool, before.thread);
      // A rename reaches the thread's open views as a title event, as stored (trimmed), so their headers follow without a reload.
      if (change.title !== undefined && before.title !== undefined) s().host.peek(user.id, pool, before.thread)?.publish({ type: "title", title: before.title });
      return owner(d, user, (o) => summary(d, user, pool, o[pool], o[pool].getThread(before.thread)!, []));
    }),
    route("DELETE", t, async (r) => {
      const user = d.userFor(r);
      const pool = poolOf(r);
      const threadId = owner(d, user, (o) => threadOf(o, r).id);
      const { children, keepMemories } = await r.json<Api.ForgetThread>();
      await deleteThread(d, user, pool, threadId, { children: children === true || r.query.get("children") === "1", keepMemories: keepMemories === true });
      return { ok: true };
    }),
    route("POST", `${u}/clean-up`, async (r): Promise<Api.CleanUpResult> => {
      const user = d.userFor(r);
      const c = await d.sweepUser(user.id);
      d.log(`clean up: ${sweepLine(c)}`);
      return { folders: c.folders, worktrees: c.worktrees, snapshots: c.snapshots, records: c.records, failed: c.failed };
    }),
    route("GET", `${t}/deleting`, (r): Api.ThreadDeleting => {
      const user = d.userFor(r);
      const now = deleting.get(`${user.id}/${poolOf(r)}`)?.get(r.params.threadId!);
      if (!now) throw new HttpError(404, "this thread isn't being deleted");
      return now;
    }),
    route("GET", `${t}/tombstone`, (r): Api.ThreadTombstone => {
      const user = d.userFor(r);
      const pool = poolOf(r);
      const threadId = r.params.threadId!;
      return owner(d, user, (o): Api.ThreadTombstone => {
        const gone = o[pool].getThreadTombstone(threadId);
        if (!gone || o[pool].getThread(threadId)) throw new HttpError(404, "no such tombstone");
        const show = display(d, user.id);
        const memories: Api.MemoryUse[] = o[pool].linesFrom([threadId]).map((id) => ({ id }));
        const links: Record<string, Api.MemoryLink> = {};
        for (const m of memories) { const link = linkFor(o, pool, m.id, show); if (link) links[m.id] = link; }
        const users: Api.UserMap = Object.fromEntries(d.services!.users.all().map((u) => [u.id, { displayName: u.profile.displayName, pronouns: u.profile.pronouns }]));
        return { id: `t:${threadId}`, deletedAt: gone.deletedAt, memories, links, users };
      });
    }),
    route("GET", `${t}/subagents`, (r): Api.Subagents => {
      const user = d.userFor(r);
      const thread = owner(d, user, (o) => threadOf(o, r));
      const ref = { user, pool: poolOf(r), threadId: thread.id };
      const runs = s().delegation.store.runs(user.id, ref.pool, { parent: thread.id });
      const { byId } = s().models.displayNames(user.id);
      // Each subagent's thread is titled "<role>: <title>" when it starts; the drawer shows the title after the role.
      const titles = owner(d, user, (o) => new Map(runs.map((x) => [x.thread, o[ref.pool].getThread(x.thread)?.title ?? ""])));
      return {
        runs: runs.map(({ pool: _p, parent: _t, pick: _k, narrowing: _n, ...run }) => {
          const title = titles.get(run.thread) ?? "";
          const named = run.offeringId && byId.get(run.offeringId);
          return { ...run, ...(named ? { model: named.label, displayName: named.displayName } : {}), title: title.startsWith(`${run.role}: `) ? title.slice(run.role.length + 2) : title };
        }),
        usage: s().delegation.usage(ref),
      };
    }),
    route("GET", `${t}/draft`, (r): Api.DraftInfo => owner(d, d.userFor(r), (o) => o[poolOf(r)].draft(threadOf(o, r).id) ?? { text: "" })),
    route("PUT", `${t}/draft`, async (r): Promise<Api.DraftInfo> => {
      const user = d.userFor(r);
      const { text } = await r.json<Api.DraftChange>();
      if (typeof text !== "string") throw new HttpError(400, "a draft is text");
      if (Buffer.byteLength(text) > DRAFT_LIMIT) throw new HttpError(413, `a draft has at most ${DRAFT_LIMIT / 1024} KiB`);
      return owner(d, user, (o) => {
        const pool = o[poolOf(r)];
        const thread = threadOf(o, r);
        pool.setDraft(thread.id, text);
        return pool.draft(thread.id) ?? { text: "" };
      });
    }),
    route("GET", `${t}/settings`, (r) => {
      const user = d.userFor(r);
      owner(d, user, (o) => threadOf(o, r));
      return threadSettings(d, user, poolOf(r), r.params.threadId!);
    }),
    route("PATCH", `${t}/settings`, async (r) => {
      const user = d.userFor(r);
      const change = await r.json<Api.ThreadSettingsChange>();
      const pool = poolOf(r);
      const thread = owner(d, user, (o) => threadOf(o, r));
      changeSettings(d, user, pool, thread, change);
      s().workspace.followNetwork(user.id);
      s().host.reload(user.id, pool, thread.id);
      // Its subagents and child threads are narrowed at once (`effective`): their open views fetch their settings again.
      if (change.localOnly !== undefined || WORKSPACE_KEYS.some((k) => change[k] !== undefined)) for (const id of descendants(d, user, pool, thread.id)) s().host.reload(user.id, pool, id);
      return threadSettings(d, user, pool, thread.id);
    }),
  ];
}
