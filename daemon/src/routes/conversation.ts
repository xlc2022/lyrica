// A thread's conversation: messages, questions and cards, routines and wake-ups, command output, pins, the queue and uploads.

import type { OutputSort } from "@lyrica/core";
import { imageRetryOptions } from "../image-retry.ts";
import {
  ANSWER, recentWorkAllowed, WELCOME_LIMITS, WORKDIR, FROM_PARENT, WAKEUP, ROUTINE, WATCHING, type Pool, type Thread, type User,
  zoneOf, imageTask, KEEP_PASSWORD_MINUTES, ROOT_TOOL, SECRET_LIMITS,
} from "@lyrica/core";
import type * as Api from "../api.ts";
import { HttpError, route, Updating, type Request, type Route } from "../http.ts";
import { DEFAULT_BUDGETS, pinnedBlock, pinnedOf } from "@lyrica/extension";
import { Busy } from "../hosted.ts";
import type { Lyricad } from "../lyricad.ts";
import { rootPart, toMessages } from "../messages.ts";
import { applyRemoval, entriesFrom, removalPlan, threadsReached, uploadsIn, type RemovalContext } from "../removal.ts";
import { author, owner, poolOf, startSleep, threadOf } from "./shared.ts";
import { anchorOfCall, deleteThread, entryN, keepDaughterFiles, pin, react, routineList, summary } from "./thread-helpers.ts";
import type { RouteContext } from "./context.ts";

const MESSAGE_PAGE = 50;

/** Cards whose answer or Run is being taken now, so a second press doesn't answer or run the script twice. */
const runningCards = new Set<string>();

/**
 * A user's message in a subagent's thread goes to the subagent, the way
 * Lyrica's `message` does, marked as theirs. Only someone who can open the
 * parent thread gets here: it is in the same user's pool.
 */
async function toSubagent(d: Lyricad, user: User, pool: Pool, thread: Thread, text: string): Promise<Api.SendResponse> {
  const s = d.services!;
  const parent = owner(d, user, (o) => (thread.parent ? o[pool].getThread(thread.parent) : undefined));
  const row = s.delegation.store.byThread(user.id, pool, thread.id);
  if (!parent || !row || row.parent !== parent.id) throw new HttpError(409, "this subagent's parent thread is gone, so it can't be messaged");
  try {
    const sent = s.delegation.message({ user, pool, interface: parent.interface, threadId: parent.id }, row.run, { text, from: user },
      { thread: thread.id, budget: s.delegation.newBudget() });
    await sent.opened;
    return { queued: false };
  } catch (err) {
    throw new HttpError(409, (err as Error).message);
  }
}

/** The longest context window the context window question takes, in tokens (docs/ux.md). */
const MAX_CONTEXT_WINDOW = 10_000_000;

/** Suggested threads being started now, so one started twice at once starts once. */
const startingSuggestions = new Set<string>();

/** Pins or unpins a thread: the user's own setting, in user.db. */
function pinThread(d: Lyricad, user: User, r: Request, pinned: boolean): Api.ThreadSummary {
  const pool = poolOf(r);
  return owner(d, user, (o) => {
    const thread = threadOf(o, r);
    if (thread.subagent) throw new HttpError(409, "a subagent's thread isn't in the thread list");
    d.services!.projects.pin(user.id, pool, thread.id, pinned);
    return summary(d, user, pool, o[pool], thread, []);
  });
}

/**
 * Makes a daughter (a child thread, branch, fork or copy) a thread of its own,
 * cut loose from the thread it came from: its messages stay; it and the parent
 * can no longer message each other; its settings stay as they apply now, and
 * a local-only parent leaves it local-only. Not a subagent or a project's thread,
 * and not during a turn, which runs with its parent's tools.
 */
async function detachThread(d: Lyricad, user: User, r: Request): Promise<Api.ThreadSummary> {
  const s = d.services!;
  const pool = poolOf(r);
  const { id, parent } = owner(d, user, (o) => {
    const thread = threadOf(o, r);
    if (thread.subagent) throw new HttpError(409, "a subagent's thread can't be detached");
    if (!thread.parent) throw new HttpError(409, "this thread is already a thread of its own");
    if (thread.child && o[pool].getThread(thread.parent)?.project) throw new HttpError(409, "a project's thread can't be detached");
    return { id: thread.id, parent: thread.parent };
  });
  if (s.host.busy(user.id, pool, id)) throw new HttpError(409, "this thread is working; stop it or wait for its turn to end");
  // Its files first, while it still works in its parent's folder: nothing is cut loose until they are copied.
  await keepDaughterFiles(d, user, pool, id);
  if (s.host.busy(user.id, pool, id)) throw new HttpError(409, "this thread is working; stop it or wait for its turn to end");
  if (s.models.callContext(user.id, pool, parent).localOnly) s.models.setLocalOnly(user.id, pool, id, true);
  s.workspace.settings(user.id).separate(id, pool);
  owner(d, user, (o) => o[pool].detachThread(id));
  s.children.detach(user.id, pool, id);
  // Its next turn opens with the tools of a thread of its own; the parent's open view drops it from its children.
  s.host.reload(user.id, pool, id);
  s.host.changed(user.id, pool, parent, id);
  return owner(d, user, (o) => summary(d, user, pool, o[pool], threadOf(o, r), []));
}

/** Resolves or reopens a project's thread. */
async function resolveThread(d: Lyricad, user: User, r: Request, resolved: boolean): Promise<Api.ThreadSummary> {
  const pool = poolOf(r);
  const id = owner(d, user, (o) => {
    const thread = threadOf(o, r);
    if (!thread.child || !thread.parent || !o[pool].getThread(thread.parent)?.project) throw new HttpError(400, "only a project's thread is resolved or reopened");
    return thread.id;
  });
  await d.services!.children.setResolved(user.id, pool, id, resolved);
  return owner(d, user, (o) => summary(d, user, pool, o[pool], threadOf(o, r), []));
}

/** The threads a `threads suggest` call proposed, from the project chat's stored entries: a suggestion's request, if the call carried one.
 *  Only a call that ran clean has rows: a refused one (a quote that isn't the person's, a request over the cap or carrying
 *  a file, a project thread's suggestion carrying a request) stored its arguments and an error result, and however the call
 *  id reaches the start route, there is nothing here to start. */
function suggestionsIn(entries: unknown[], callId: string): { title: string; task: string; request?: string }[] | undefined {
  const ran = entries.some((e) => {
    const m = (e as { type?: string; message?: { role?: string; toolCallId?: string; isError?: boolean } }).message;
    return (e as { type?: string }).type === "message" && m?.role === "toolResult" && m.toolCallId === callId && !m.isError;
  });
    if (!ran) return undefined;
  for (const e of entries) {
    const m = (e as { type?: string; message?: { role?: string; content?: unknown } }).message;
    if (m?.role !== "assistant" || !Array.isArray(m.content)) continue;
    for (const p of m.content as { type: string; id?: string; name?: string; arguments?: { action?: string; threads?: unknown } }[]) {
      if (p.type !== "toolCall" || p.id !== callId || p.name !== "threads" || p.arguments?.action !== "suggest" || !Array.isArray(p.arguments.threads)) continue;
      return (p.arguments.threads as { title?: unknown; task?: unknown; request?: unknown }[])
        .map((t) => ({ title: String(t.title ?? "").trim().slice(0, 200), task: String(t.task ?? "").trim(), ...(typeof t.request === "string" && t.request.trim() ? { request: t.request.trim() } : {}) }))
        .filter((t) => t.title && t.task);
    }
  }
  return undefined;
}

/** The text of one of the agent's stored replies. */
function assistantText(data: unknown): string | undefined {
  const m = (data as { type?: string; message?: { role?: string; content?: unknown } }).message;
  if ((data as { type?: string }).type !== "message" || m?.role !== "assistant") return undefined;
  if (typeof m.content === "string") return m.content;
  return Array.isArray(m.content) ? m.content.filter((p: { type: string }) => p.type === "text").map((p: { text: string }) => p.text).join("") : "";
}

/**
 * A branch gets its parent's settings: models and local-only, and the
 * workspace, which then refuses anything wider than the parent's.
 */
function inheritThread(d: Lyricad, user: User, pool: Pool, parent: string, child: string): void {
  const { models, workspace } = d.services!;
  models.inheritContext(models.callContext(user.id, pool, parent), child);
  workspace.settings(user.id).inheritSettings(parent, child, pool);
}

/** The text of a stored user message, for sending again. */
function userText(data: unknown): string | undefined {
  const m = (data as { type?: string; message?: { role?: string; content?: unknown } }).message;
  if ((data as { type?: string }).type !== "message" || m?.role !== "user") return undefined;
  if (typeof m.content === "string") return m.content;
  return Array.isArray(m.content) ? m.content.filter((p: { type: string }) => p.type === "text").map((p: { text: string }) => p.text).join("") : "";
}

/** A user's text can't carry the line that marks a parent's message to its child thread. */
function unmarked(text: string): string {
  if (ANSWER.test(text)) throw new HttpError(400, "a message can’t start with [Answer to q:");
  if (FROM_PARENT.test(text)) throw new HttpError(400, "a message can't start with a [From t:…] line");
  if (WATCHING.test(text)) throw new HttpError(400, "a message can't start with a [Watching threads] line");
  if (WAKEUP.test(text)) throw new HttpError(400, "a message can't start with a [Wake-up, …] line");
  if (ROUTINE.test(text)) throw new HttpError(400, "a message can't start with a [Routine, …] line");
  return text;
}

/**
 * Delete from here, Regenerate and Edit. The thread's turn is held while its
 * subagents from those turns are stopped and the entries removed, so nothing
 * runs meanwhile; then the message is sent again, or the edited one.
 */
async function rewind(d: Lyricad, user: User, r: Request, req: Api.RewindRequest): Promise<Api.RewindResponse | Api.RemovalPlan> {
  const { host, delegation, models } = d.services!;
  const pool = poolOf(r);
  const n = entryN(r);
  const thread = owner(d, user, (o) => threadOf(o, r));
  if (thread.subagent) throw new HttpError(409, "a subagent's thread can't be rewound");
  if (host.busy(user.id, pool, thread.id)) throw new HttpError(409, "a turn is running: stop it or wait for it to end");
  // Where the removal starts, and what is sent after it.
  const { from, then } = owner(d, user, (o) => {
    // Only the entries it needs: a page of the thread would read every image before it too.
    const at = o[pool].entryPage(thread.id, { before: n + 1, from: n, limit: 1 }).entries[0];
    if (!at) throw new HttpError(404, "no such message");
    if (req.action === "delete") return { from: n, then: undefined };
    if (req.action === "edit") {
      const text = String(req.text ?? "");
      if (userText(at.data) === undefined) throw new HttpError(400, "only the user's own messages can be edited");
      if (!text.trim()) throw new HttpError(400, "the message is empty");
      return { from: n, then: unmarked(text) };
    }
    if (req.action !== "regenerate") throw new HttpError(400, "the action is delete, regenerate or edit");
    const asked = o[pool].entryPage(thread.id, { before: n + 1, roles: ["user"], limit: 1 }).entries[0];
    if (!asked || asked.n === n) throw new HttpError(400, `only ${d.name()}'s replies can be regenerated`);
    return { from: asked.n, then: userText(asked.data)! };
  });
  // Regenerate with…: the router checks the model before anything is removed, and a preview only checks it. It is
  // saved as the thread's conversation model in the held turn, so a cancelled or refused rewind leaves the thread's model alone.
  const m = req.action === "regenerate" && req.model ? req.model as { offeringId?: unknown } : undefined;
  const chosen = m && { offeringId: String(m.offeringId) };
  if (chosen) models.checkThreadList(models.callContext(user.id, pool, thread.id), "chat", [chosen]);
  if (req.preview) {
    refuseUnseen(d, user, pool, thread.id, from, req.seen);
    return removal(d, user, pool, thread.id, from).then(({ changes: _, ...plan }) => plan);
  }
  if (then !== undefined) d.refuseWhileDraining();
  refuseUnseen(d, user, pool, thread.id, from, req.seen);
  const skip = new Set(Array.isArray(req.skip) ? req.skip.map(String) : []);
  let result: Api.RewindResponse = { removed: 0, subagents: 0, pins: 0, files: 0, branches: 0, threads: 0 };
  const hosted = host.get(user.id, pool, thread.id);
  try {
    await hosted.rewind(async () => {
      if (chosen) models.setThreadModel(user.id, pool, thread.id, "chat", chosen);
      // Read before the subagents go; undo files after they've stopped writing.
      const gathered = gather(d, user, pool, thread.id, from);
      const subagents = gathered.subagents.map((s) => s.thread);
      await delegation.forgetSubagents(user.id, pool, subagents);
      for (const id of subagents) await host.forget(user.id, pool, id);
      const plan = await removalPlan(gathered);
      const undone = await applyRemoval(plan, gathered, gathered.changes, skip);
      // Child threads the removed turns started go, and those they only messaged lose those messages, before the
      // entries do: anything they report meanwhile lands in the removed range, and nothing they knew comes back.
      const reached = plan.threads.filter((t) => t.ticked && !skip.has(t.id));
      const threads = await undoThreads(d, user, pool, thread.id, reached, gathered.removed[0]?.createdAt);
      const ids = new Set(reached.map((t) => t.threadId));
      hosted.dropMarked(ids);
      d.services!.children.dropWakes(user.id, pool, thread.id, ids);
      const done = owner(d, user, (o) => o[pool].truncateThread(thread.id, from, author(user)));
      // What the Files panel did since the agent's last turn was after the removed turns began: a note of it would tell the agent about
      // the branch the rewind took away (a folder a removed command made, which the user then deleted).
      d.services!.workspace.settings(user.id).takeFileNotes(thread.id);
      // A project's threads hanging off removed messages that were kept (unticked) stay, unanchored.
      if (thread.project) d.services!.children.unanchor(user.id, pool, thread.id, from);
      result = { removed: done.removed, subagents: done.subagents.length, pins: done.pins, ...undone, threads };
      return from;
    }, then);
  } catch (err) {
    if (err instanceof Busy) throw new HttpError(409, err.message);
    throw err;
  }
  return result;
}

/**
 * A removal takes only messages its view showed. A request can come long after the press: a phone that slept through
 * the Undo delay sends it on waking, when the thread may have gone on from another device.
 */
function refuseUnseen(d: Lyricad, user: User, pool: Pool, thread: string, from: number, seen: unknown): void {
  if (!Number.isInteger(seen)) throw new HttpError(400, "seen is the number of the last message shown");
  const newest = owner(d, user, (o) => toMessages(thread, pool, o[pool].entryPage(thread, { from, limit: 1_000_000 }).entries)).at(-1);
  if (newest && newest.n > (seen as number)) throw new HttpError(409, "This thread has newer messages, so nothing was removed.");
}

/**
 * Undoes what removed turns did to child threads: deletes the ones marked "delete", and stops each one marked
 * "rewind" and removes, from the first message the parent sent it at or after `since`, everything after. Returns how
 * many it changed; one that can't be (a turn started again meanwhile) is logged by name only and left.
 */
async function undoThreads(d: Lyricad, user: User, pool: Pool, parent: string, threads: Api.PlanThread[], since: string | undefined): Promise<number> {
  let n = 0;
  for (const t of threads.filter((x) => x.action === "delete")) {
    try { await deleteThread(d, user, pool, t.threadId, { children: false, keepMemories: false }); n++; }
    catch (err) { d.log(`a thread started in removed turns was left: ${(err as Error).name}`); }
  }
  if (since === undefined) return n;
  const { host } = d.services!;
  for (const t of threads.filter((x) => x.action === "rewind")) {
    const child = host.get(user.id, pool, t.threadId);
    try {
      // Stopping keeps a message it hadn't taken yet in its stored thread, where it is found and removed with the rest.
      await child.stop();
      await child.settled();
      const from = owner(d, user, (o) => entriesFrom(o[pool], t.threadId, 1)
        .find((e) => (e.createdAt ?? "") >= since && FROM_PARENT.exec(userText(e.data) ?? "")?.[1] === parent)?.n);
      if (from === undefined) continue;
      await child.rewind(async () => { owner(d, user, (o) => o[pool].truncateThread(t.threadId, from, author(user))); return from; });
      n++;
    } catch (err) {
      d.log(`a thread messaged in removed turns was left: ${(err as Error).name}`);
    }
  }
  return n;
}

/** What removing from entry `from` would undo. Reads only. */
async function removal(d: Lyricad, user: User, pool: Pool, thread: string, from: number) {
  return removalPlan(gather(d, user, pool, thread, from));
}

/** The removed entries, their subagents (with runs and entries), pins and uploads, and where the thread's tools run. */
function gather(d: Lyricad, user: User, pool: Pool, thread: string, from: number): RemovalContext {
  const { workspace, delegation } = d.services!;
  const t = { userId: user.id, pool, threadId: thread };
  let target: RemovalContext["target"];
  try { target = workspace.targetFor(t); } catch { target = undefined; }
  const targetOf = (name: string) => {
    if (name === "sandbox") return target;
    try { return name.startsWith("ssh:") ? workspace.targetFor(t, name.slice(4)) : undefined; } catch { return undefined; }
  };
  return owner(d, user, (o) => {
    const store = o[pool];
    const subagents: RemovalContext["subagents"] = [];
    const walk = (id: string, run?: string) => {
      subagents.push({ thread: id, run, entries: entriesFrom(store, id, 1) });
      const runs = delegation.store.runs(user.id, pool, { parent: id });
      for (const c of store.listThreads({ includeHidden: true, parent: id })) walk(c.id, runs.find((x) => x.thread === c.id)?.run);
    };
    const top = delegation.store.runs(user.id, pool, { parent: thread });
    for (const id of store.subagentsSince(thread, from)) walk(id, top.find((x) => x.thread === id)?.run);
    const removed = entriesFrom(store, thread, from);
    const at = new Set(removed.map((e) => e.n));
    // A project chat's shared upload is /shared/… to its threads; that spelling is inside the chat's own, so it finds both.
    const spelled = (path: string) => (path.startsWith(`${WORKDIR}/shared/`) ? path.slice(WORKDIR.length) : path);
    const uploadsKept = new Set([...uploadsIn(removed, WORKDIR)].filter((path) => store.entriesMentioning(spelled(path)).some((m) => m.thread !== thread || !at.has(m.n))));
    // Its child threads the removed turns started (or that hang at or after `from`) are deleted; those only messaged are rewound.
    const reached = threadsReached(removed);
    const threads: RemovalContext["threads"] = [];
    for (const c of store.listThreads({ includeHidden: true, parent: thread, children: true })) {
      const anchor = d.services!.children.anchorOf(user.id, pool, c.id);
      const action = reached.started.has(c.id) || (anchor !== undefined && anchor >= from) ? "delete" : reached.messaged.has(c.id) ? "rewind" : undefined;
      if (action) threads.push({ thread: c.id, title: c.title ?? "", action });
    }
    return {
      pool, thread, removed, subagents, uploadsKept, target, targetOf, threads,
      pins: store.pins(thread).filter((p) => p.n >= from).length,
      changes: workspace.changes(user.id),
      grants: target ? workspace.grantsFor(t) : [],
    };
  });
}

/** The cache's share of the input that measured it, if any did. */
function cacheHit(rows: { cached?: number; measured?: number }[]): { cacheHit?: number } {
  const measured = rows.reduce((n, x) => n + (x.measured ?? 0), 0);
  return measured ? { cacheHit: rows.reduce((n, x) => n + (x.cached ?? 0), 0) / measured } : {};
}

/** Conversation. */
export function conversationRoutes(c: RouteContext): Route[] {
  const { d, s, u, t } = c;
  return [
    route("GET", `${t}/messages`, (r) => {
      const user = d.userFor(r);
      const before = r.query.get("before");
      const limit = Math.min(200, Math.max(1, Number(r.query.get("limit") ?? MESSAGE_PAGE) || MESSAGE_PAGE));
      return owner(d, user, (o): Api.MessagePage => {
        const thread = threadOf(o, r);
        // Opening a child thread sees its updates, and opening any thread clears its unread mark.
        if (thread.child && !before) s().children.seen(user.id, poolOf(r), thread.id);
        if (!before && s().prefs.get(user.id, poolOf(r), thread.id).unread) s().prefs.setUnread(user.id, poolOf(r), thread.id, false);
        const page = o[poolOf(r)].entryPage(thread.id, { before: before ? Number(before) : undefined, limit });
        const names = thread.subagent ? { userName: (id: string) => s().users.get(id)?.profile.displayName ?? "a user" } : undefined;
        const questions = o[poolOf(r)].questions(thread.id).map((q) => {
          if (q.closed) return q;
          const step = o[poolOf(r)].readStep(thread.id, q.n);
          const kept = step?.tool === ROOT_TOOL && typeof step.step.machine === "string" ? s().workspace.passwordKept(user.id, step.step.machine) : undefined;
          return kept ? { ...q, kept } : q;
        });
        const { byId, byModel } = s().models.displayNames(user.id);
        const started = s().delegation.store.runs(user.id, poolOf(r), { parent: thread.id }).map((run) => {
          const named = run.offeringId && byId.get(run.offeringId);
          return named ? { ...run, model: named.label } : run;
        });
        return { messages: toMessages(thread.id, poolOf(r), page.entries,
          started, names, { byModel, ...(thread.child && thread.parent ? { parent: thread.parent } : {}), userId: user.id, userName: user.profile.displayName }), hasMore: page.hasMore, ...(questions.length ? { questions } : {}) };
      });
    }),
    route("GET", `${t}/image-calls/:toolCallId`, async (r): Promise<Api.ImageRetryOptions> => {
      const user = d.userFor(r), pool = poolOf(r);
      owner(d, user, o => threadOf(o, r));
      const view = s().memory.openThreadView(user.id, pool);
      try { return (await imageRetryOptions(s().models, s().workspace, view, user.id, pool, r.params.threadId!, r.params.toolCallId!)).options; }
      finally { view.close(); }
    }),
    route("POST", `${t}/image-calls/:toolCallId`, async (r): Promise<Api.Ok> => {
      const user = d.userFor(r), pool = poolOf(r);
      d.refuseWhileDraining();
      const thread = owner(d, user, o => threadOf(o, r));
      if (thread.subagent) throw new HttpError(409, "a subagent's image can't be retried here");
      const project = owner(d, user, o => o[pool].projectOf(thread.id));
      if (project && project !== thread.id && s().children.stopped(user.id, pool, project)) throw new HttpError(409, "this project is paused or hidden");
      const body = await r.json<{ next?: boolean }>();
      if (body.next !== undefined && typeof body.next !== "boolean") throw new HttpError(400, "next is true or false");
      const view = s().memory.openThreadView(user.id, pool);
      let retry;
      try { retry = await imageRetryOptions(s().models, s().workspace, view, user.id, pool, thread.id, r.params.toolCallId!); }
      finally { view.close(); }
      const offeringId = body.next ? retry.options.next?.offeringId : retry.refusal.offeringId;
      if (!offeringId) throw new HttpError(409, "no next image model is available");
      // Check the selected model against today's privacy, capability and tier rules before starting.
      const task = imageTask(retry.args.action, retry.need.imageTier);
      s().models.resolve(task, { ...retry.routing, fallback: false,
        overrides: { ...retry.routing.overrides, [task]: [{ offeringId }] } }, { ...retry.need, first: undefined });
      await s().host.get(user.id, pool, thread.id).retryImage(retry.args, offeringId, retry.options.userMessage?.n);
      return { ok: true };
    }),
    // The open question's card, for a Notifications row to show it in place: what the tool call stored (a root step's
    // or a secret's words and step, the same part the messages route shows), or the ask's own words. Run is answered
    // only by …/questions/:n/run, which takes the typed bytes; nothing here runs.
    route("GET", `${t}/question/card`, async (r): Promise<Api.QuestionCardData> => {
      const user = d.userFor(r);
      return owner(d, user, (o): Api.QuestionCardData => {
        const thread = threadOf(o, r);
        const store = o[poolOf(r)];
        const q = store.openQuestion(thread.id);
        if (!q) throw new HttpError(404, "no open question");
        const ask = store.readAsk(thread.id, q.n);
        if (!ask) throw new HttpError(404, "no such question");
        const found = store.readStep(thread.id, q.n);
        if (!found) return { name: "threads", args: ask, state: q };
        const kept = found.tool === ROOT_TOOL && typeof found.step.machine === "string" ? s().workspace.passwordKept(user.id, found.step.machine) : undefined;
        return { name: found.tool === ROOT_TOOL ? "run_as_root" : "run_with_secret",
          args: { machine: found.step.machine, why: ask.context, ...(found.tool === ROOT_TOOL ? {} : { secret: found.step.secret }) },
          root: rootPart(found.tool, { root: found.step }), state: { ...q, ...(kept ? { kept } : {}) } };
      });
    }),
    route("POST", `${t}/questions/:n/answer`, async (r) => {
      const user = d.userFor(r);
      d.refuseWhileDraining();
      const pool = poolOf(r);
      const option = (await r.json<Api.AnswerQuestion>())?.option;
      const thread = owner(d, user, o => threadOf(o, r));
      const project = owner(d, user, o => o[pool].projectOf(thread.id));
      if (project && project !== thread.id && s().children.stopped(user.id, pool, project)) throw new HttpError(409, "this project is paused or hidden");
      const n = Number(r.params.n);
      const key = `${user.id}/${pool}/${thread.id}/${n}`;
      const label = owner(d, user, o => {
        const store = o[pool];
        const q = store.questions(thread.id).find(q => q.n === n);
        if (!q) throw new HttpError(404, "no such question");
        if (q.closed) throw new HttpError(409, "this question is closed");
        const ask = store.readAsk(thread.id, n);
        if (!ask) throw new HttpError(404, "no such question");
        if (!Number.isInteger(option) || option < 0 || option >= ask.options.length) throw new HttpError(400, "option is out of range");
        if (ask.options[option]!.secret) throw new HttpError(400, "Run needs the text typed on the card: open the thread");
        if (runningCards.has(key)) throw new HttpError(409, "this question is already being answered");
        return ask.options[option]!.label;
      });
      // Closed only once the answer is taken: one refused (no model is set, say) leaves the question open to answer again.
      runningCards.add(key);
      try {
        await s().host.get(user.id, pool, thread.id).send(label, { answer: n });
        // Withdrawn meanwhile for a newer question: that one stays open.
        if (owner(d, user, o => o[pool].closeQuestion(thread.id, option, n))) {
          s().children.questionsChanged(user.id, pool, thread.id);
          s().children.userWrote(user.id, pool, thread.id);
        }
      } finally { runningCards.delete(key); }
      r.res.writeHead(204); r.res.end();
      return undefined;
    }),
    // Run on a root step's or a secret's card: the secret comes as raw bytes, so no string of it is left behind.
    route("POST", `${t}/questions/:n/run`, async (r): Promise<Api.RunFromCard> => {
      const user = d.userFor(r);
      d.refuseWhileDraining();
      const pool = poolOf(r);
      const secret = await r.bytes(SECRET_LIMITS.bytes);
      const key = `${user.id}/${pool}/${r.params.threadId}/${r.params.n}`;
      if (runningCards.has(key)) { secret.fill(0); throw new HttpError(409, "this card is already running"); }
      runningCards.add(key);
      try {
        const keep = Number(r.query.get("keep") ?? 0);
        if (!Number.isFinite(keep) || keep < 0 || keep > KEEP_PASSWORD_MINUTES) throw new HttpError(400, `keep is 0 to ${KEEP_PASSWORD_MINUTES} minutes`);
        const thread = owner(d, user, o => threadOf(o, r));
        const project = owner(d, user, o => o[pool].projectOf(thread.id));
        if (project && project !== thread.id && s().children.stopped(user.id, pool, project)) throw new HttpError(409, "this project is paused or hidden");
        const n = Number(r.params.n);
        const { step, run, label } = owner(d, user, o => {
          const store = o[pool];
          const q = store.questions(thread.id).find(q => q.n === n);
          if (!q) throw new HttpError(404, "no such question");
          if (q.closed) throw new HttpError(409, "this question is closed");
          const found = store.readStep(thread.id, n);
          const ask = store.readAsk(thread.id, n);
          const run = ask?.options.findIndex(o => o.secret) ?? -1;
          if (!found || !ask || run < 0) throw new HttpError(404, "this card has no Run");
          return { step: found, run, label: ask.options[run]!.label };
        });
        const st = step.step;
        if (![st.machine, st.path, st.sha256, st.script].every(v => typeof v === "string")) throw new HttpError(404, "this card has no Run");
        const sudo = step.tool === ROOT_TOOL;
        const project2 = project ? { project } : {};
        const job = (() => {
          try {
            return s().workspace.runFromCard({ userId: user.id, pool, threadId: thread.id, ...project2 },
              { machine: st.machine as string, path: st.path as string, sha256: st.sha256 as string, script: st.script as string, sudo }, secret.length ? secret : undefined,
              { keepMinutes: sudo ? keep : 0, name: sudo ? `Root step on ${st.machine as string}` : `${String(st.secret ?? "Secret")} on ${st.machine as string}` });
          } catch (err) { throw new HttpError(400, (err as Error).message); }
        })();
        owner(d, user, o => o[pool].closeQuestion(thread.id, run, n));
        s().children.questionsChanged(user.id, pool, thread.id);
        s().children.userWrote(user.id, pool, thread.id);
        // The script runs either way: an answer that can't start a turn is kept in the thread, whose view says why.
        await s().host.get(user.id, pool, thread.id).send(`${label} (background command ${job.id}: you're told when it ends)`, { answer: n, keep: true })
          .catch((err: Error) => d.log(`a Run's answer started no turn: ${err.name}`));
        return { job: job.id };
      } finally {
        secret.fill(0);
        runningCards.delete(key);
      }
    }),
    route("DELETE", `${t}/questions/:n/run`, (r) => {
      const user = d.userFor(r);
      const machine = owner(d, user, o => {
        const thread = threadOf(o, r);
        const step = o[poolOf(r)].readStep(thread.id, Number(r.params.n));
        return step?.tool === ROOT_TOOL && typeof step.step.machine === "string" ? step.step.machine : undefined;
      });
      if (!machine) throw new HttpError(404, "this card has no kept password");
      s().workspace.forgetPasswords(user.id, machine);
      r.res.writeHead(204); r.res.end();
      return undefined;
    }),
    route("POST", `${t}/messages`, async (r) => {
      const user = d.userFor(r);
      d.refuseWhileDraining();
      const { text, draft, confirm, recentThreadIds } = await r.json<Api.SendRequest>();
      const thread = owner(d, user, (o) => threadOf(o, r));
      // What was sent is no longer a draft; a refused send keeps it, and so does text another device saved meanwhile.
      const sent = (x: Api.SendResponse) => {
        owner(d, user, (o) => {
          const kept = o[poolOf(r)].draft(thread.id)?.text;
          if (kept !== undefined && (kept === draft || kept.trim() === String(text ?? "").trim())) o[poolOf(r)].setDraft(thread.id, "");
        });
        return x;
      };
      if (thread.subagent) return sent(await toSubagent(d, user, poolOf(r), thread, unmarked(String(text ?? ""))));
      if (String(text ?? "").trim() === "/sleep") return sent({ queued: false, sleep: await startSleep(d, user, poolOf(r), confirm === true) });
      const project = owner(d, user, (o) => o[poolOf(r)].projectOf(thread.id));
      if (project && project !== thread.id && s().children.stopped(user.id, poolOf(r), project)) throw new HttpError(409, "this project is paused or hidden; resume it to write in its threads");
      if (recentThreadIds !== undefined) {
        if (!thread.project || !Array.isArray(recentThreadIds) || recentThreadIds.length > WELCOME_LIMITS.threads || recentThreadIds.some(id => typeof id !== "string") || new Set(recentThreadIds).size !== recentThreadIds.length) throw new HttpError(400, "recent work needs a project and at most ten distinct thread ids");
        const view = s().memory.openThreadView(user.id, poolOf(r));
        try {
          const local = s().models.callContext(user.id, poolOf(r), thread.id).localOnly;
          for (const id of recentThreadIds) {
            const row = view.own.getThread(id);
            if (!row || !recentWorkAllowed(row, s().models.callContext(user.id, poolOf(r), id).localOnly, local)) throw new HttpError(400, "this project can't read the selected work");
          }
        } finally { view.close(); }
      }
      const result = await s().host.get(user.id, poolOf(r), thread.id).send(unmarked(String(text ?? "")), { recentThreadIds });
      // The user wrote: the thread no longer waits on them, and a resolved one reopens.
      if (thread.child) s().children.userWrote(user.id, poolOf(r), thread.id);
      return sent(result);
    }),
    route("POST", `${t}/messages/:n/branch`, async (r) => {
      const user = d.userFor(r);
      const pool = poolOf(r);
      const { title } = await r.json<Api.BranchRequest>();
      const branch = owner(d, user, (o) => {
        const thread = threadOf(o, r);
        const n = entryN(r);
        if (thread.subagent) throw new HttpError(409, "a subagent's thread can't be branched");
        if (!o[pool].entryPage(thread.id, { before: n + 1, limit: 1 }).entries.some((e) => e.n === n)) throw new HttpError(404, "no such message");
        return o[pool].branchThread(thread.id, n, { title: typeof title === "string" ? title : undefined });
      });
      try { inheritThread(d, user, pool, r.params.threadId!, branch.id); } catch (err) {
        // No branch is left without its source's settings.
        owner(d, user, (o) => o[pool].forgetThread(branch.id, "lyrica"));
        s().models.forgetThread(user.id, pool, branch.id);
        throw err;
      }
      // A branch in a project is a thread of the project, anchored where its source hangs (or, of the project chat, where it branched).
      if (branch.child && branch.parent) s().children.adopt(user.id, pool, branch.id, branch.parent, branch.parent === r.params.threadId ? entryN(r) : s().children.anchorOf(user.id, pool, r.params.threadId!));
      return owner(d, user, (o) => summary(d, user, pool, o[pool], branch, []));
    }),
    // Principles 1 and 2: explicit metadata projection, confined to this user's own pools.
    route("GET", `${u}/routines`, (r): Api.RoutineInfo[] => {
      const user = d.userFor(r);
      return (["general", "private"] as const).flatMap(pool => routineList(d, user, pool));
    }),
    route("GET", `${t}/routines`, (r) => {
      const user = d.userFor(r);
      return routineList(d, user, poolOf(r), r.params.threadId!);
    }),
    route("PATCH", `${t}/routines/:id`, async (r) => {
      const user = d.userFor(r), pool = poolOf(r);
      const { paused } = await r.json<{ paused: boolean }>();
      if (typeof paused !== "boolean") throw new HttpError(400, "paused is a boolean");
      const view = s().memory.openThreadView(user.id, pool);
      try {
        if (!view.own.getThread(r.params.threadId!)) throw new HttpError(404, "no such thread");
        if (!view.own.pauseRoutine(r.params.threadId!, Number(r.params.id), paused, undefined, zoneOf(s().users.get(user.id)!.profile))) throw new HttpError(404, "no such routine");
      } finally { view.close(); }
      s().host.peek(user.id, pool, r.params.threadId!)?.publish({ type: "settings" });
      return routineList(d, user, pool, r.params.threadId!);
    }),
    route("DELETE", `${t}/routines/:id`, (r) => {
      const user = d.userFor(r), pool = poolOf(r);
      const view = s().memory.openThreadView(user.id, pool);
      try {
        if (!view.own.getThread(r.params.threadId!)) throw new HttpError(404, "no such thread");
        if (!view.own.removeRoutine(r.params.threadId!, Number(r.params.id))) throw new HttpError(404, "no such routine");
      } finally { view.close(); }
      s().host.peek(user.id, pool, r.params.threadId!)?.publish({ type: "settings" });
      return routineList(d, user, pool, r.params.threadId!);
    }),
    route("DELETE", `${t}/wakeups/:id`, (r) => {
      const user = d.userFor(r);
      const pool = poolOf(r);
      const thread = owner(d, user, (o) => threadOf(o, r));
      if (!s().wakeups.remove(user.id, pool, thread.id, Number(r.params.id))) throw new HttpError(404, "no such wake-up");
      return s().wakeups.list(user.id, pool, thread.id);
    }),
    // Command output (docs/workspace.md, "Command output"): a bash call's or job's whole kept output, and the thread's jobs.
    route("GET", `${t}/outputs`, (r): Api.CommandOutputText => {
      const user = d.userFor(r), pool = poolOf(r);
      const thread = owner(d, user, (o) => threadOf(o, r));
      const call = r.query.get("call");
      if (!call) throw new HttpError(400, "call is required");
      const found = s().workspace.outputByCall({ userId: user.id, pool, threadId: thread.id }, call);
      if (!found) throw new HttpError(404, "no output kept for that call");
      return found;
    }),
    route("GET", `${t}/outputs/:id`, (r): Api.CommandOutputText => {
      const user = d.userFor(r), pool = poolOf(r);
      const thread = owner(d, user, (o) => threadOf(o, r));
      try { return s().workspace.outputOf({ userId: user.id, pool, threadId: thread.id }, r.params.id!); }
      catch { throw new HttpError(404, "no such command"); }
    }),
    route("GET", `${t}/jobs`, (r): Api.CommandOutputInfo[] => {
      const user = d.userFor(r), pool = poolOf(r);
      const thread = owner(d, user, (o) => threadOf(o, r));
      const sort = r.query.get("sort") ?? "newest";
      if (!["newest", "oldest", "longest", "name"].includes(sort)) throw new HttpError(400, "sort is newest, oldest, longest or name");
      try { return s().workspace.jobList({ userId: user.id, pool, threadId: thread.id }, r.query.get("q") ?? "", sort as OutputSort); }
      catch (e) { if (/^pattern /.test((e as Error).message)) throw new HttpError(400, (e as Error).message); throw e; }
    }),
    route("GET", `${t}/memory`, (r): Api.ThreadMemory | null => {
      const user = d.userFor(r), pool = poolOf(r);
      const thread = owner(d, user, (o) => threadOf(o, r));
      return s().workspace.memoryOf({ userId: user.id, pool, threadId: thread.id }) ?? null;
    }),
    route("PUT", `${t}/pin`, (r) => pinThread(d, d.userFor(r), r, true)),
    route("DELETE", `${t}/pin`, (r) => pinThread(d, d.userFor(r), r, false)),
    route("POST", `${t}/detach`, async (r) => detachThread(d, d.userFor(r), r)),
    route("POST", `${t}/messages/:n/thread`, async (r) => {
      const user = d.userFor(r);
      const pool = poolOf(r);
      const { title } = await r.json<Api.StartThread>();
      const n = entryN(r);
      const { project, task } = owner(d, user, (o) => {
        const thread = threadOf(o, r);
        if (!thread.project) throw new HttpError(400, "threads are started from a project chat's messages");
        const entry = o[pool].entryPage(thread.id, { before: n + 1, limit: 1 }).entries.find((e) => e.n === n);
        if (!entry) throw new HttpError(404, "no such message");
        const said = userText(entry.data) ?? assistantText(entry.data);
        if (!said?.trim()) throw new HttpError(400, "start a thread from a message with text");
        return { project: thread.id, task: said };
      });
      if (s().children.stopped(user.id, pool, project)) throw new HttpError(409, "this project is paused or hidden; resume it to start threads");
      d.refuseWhileDraining();
      const name = (typeof title === "string" && title.trim()) || task.trim().split("\n")[0]!.slice(0, 80);
      let id: string;
      try { id = await s().children.startFrom(user.id, pool, project, n, { title: name, task }); } catch (err) { throw new HttpError(409, (err as Error).message); }
      return owner(d, user, (o) => summary(d, user, pool, o[pool], o[pool].getThread(id)!, []));
    }),
    route("POST", `${t}/plan`, async (r): Promise<Api.StartPlanResult> => {
      const user = d.userFor(r);
      const pool = poolOf(r);
      const project = owner(d, user, (o) => {
        const thread = threadOf(o, r);
        if (!thread.project) throw new HttpError(400, "a plan is started from a project chat");
        return thread.id;
      });
      if (s().children.stopped(user.id, pool, project)) throw new HttpError(409, "this project is paused or hidden; resume it to start threads");
      d.refuseWhileDraining();
      // It starts in Plan mode, where propose_plan is; the project's instructions are in its prompt.
      const task = "Make a plan for this project from its instructions. If they don't say what the project is for, ask the person first."
        + " Propose the plan with propose_plan. Once the person approves it, suggest the threads it needs with threads suggest; they start them from that card.";
      let id: string;
      try { id = await s().children.startFrom(user.id, pool, project, undefined, { title: "Plan", task, plan: true }); } catch (err) { throw new HttpError(409, (err as Error).message); }
      return owner(d, user, (o) => summary(d, user, pool, o[pool], o[pool].getThread(id)!, []));
    }),
    route("POST", `${t}/resolve`, (r) => resolveThread(d, d.userFor(r), r, true)),
    route("POST", `${t}/reopen`, (r) => resolveThread(d, d.userFor(r), r, false)),
    route("POST", `${t}/suggestions/:callId/start`, async (r) => {
      const user = d.userFor(r);
      const pool = poolOf(r);
      const { index } = await r.json<Api.StartSuggestion>();
      const callId = r.params.callId!;
      // Suggested in the project chat, or in one of its threads (the Plan thread): either way they start in the project.
      const { project, from } = owner(d, user, (o) => {
        const thread = threadOf(o, r);
        const parent = thread.child && thread.parent ? o[pool].getThread(thread.parent) : undefined;
        const project = thread.project ? thread : parent?.project ? parent : undefined;
        if (!project) throw new HttpError(400, "suggestions are a project's");
        return { project, from: thread };
      });
      d.refuseWhileDraining();
      const entries = owner(d, user, (o) => o[pool].entriesWithCall(from.id, callId));
      const list = suggestionsIn(entries.map((e) => e.data), callId);
      if (!list) throw new HttpError(404, "no such suggestion");
      const started = s().projects.started(user.id, pool, project.id);
      const wanted = index === undefined ? list.map((_, i) => i) : [Number(index)];
      if (wanted.some((i) => !list[i])) throw new HttpError(404, "no such suggested thread");
      // From a project thread, they hang under the chat's last message, as Make a plan's own thread does.
      const anchor = from.id !== project.id ? undefined : anchorOfCall(entries, callId) ?? owner(d, user, (o) => o[pool].nextEntryN(project.id));
      const made: string[] = [];
      for (const i of wanted) {
        // Claimed before the await, so a second click can't start the same thread.
        const key = `${user.id}/${pool}/${project.id}/${callId}#${i}`;
        if (started.has(`${callId}#${i}`) || startingSuggestions.has(key)) continue;
        startingSuggestions.add(key);
        let id: string;
        try {
          id = await s().children.startFrom(user.id, pool, project.id, anchor, list[i]!);
          s().projects.markStarted(user.id, pool, project.id, callId, i, id);
        } catch (err) {
          throw new HttpError(409, (err as Error).message);
        } finally {
          startingSuggestions.delete(key);
        }
        made.push(id);
      }
      return owner(d, user, (o) => made.map((id) => summary(d, user, pool, o[pool], o[pool].getThread(id)!, [])));
    }),
    route("GET", `${t}/usage`, (r): Api.ThreadUsage => {
      const user = d.userFor(r);
      const pool = poolOf(r);
      return owner(d, user, o => {
        const thread = threadOf(o, r);
        const ids = thread.project ? o[pool].projectThreads(thread.id) : [thread.id];
        const rows = s().models.usage(user.id, pool, ids);
        const sum = (rs: typeof rows) => {
          const local = rs.filter(x => x.gpuMs !== undefined);
          return { tokens: rs.reduce((n, x) => n + x.tokens, 0), input: rs.reduce((n, x) => n + x.input, 0), output: rs.reduce((n, x) => n + x.output, 0), ...(local.length ? { gpuMs: local.reduce((n, x) => n + x.gpuMs!, 0) } : {}), ...cacheHit(rs) };
        };
        const models: Api.ThreadUsage["models"] = [];
        for (const row of rows) {
          let model = models.find(x => x.label === row.label && x.kind === row.kind);
          if (!model) { model = { label: row.label, ...(row.kind ? { kind: row.kind } : {}), tokens: 0, input: 0, output: 0 }; models.push(model); }
          model.tokens += row.tokens;
          model.input += row.input;
          model.output += row.output;
          if (row.gpuMs !== undefined) model.gpuMs = (model.gpuMs ?? 0) + row.gpuMs;
        }
        for (const model of models) Object.assign(model, cacheHit(rows.filter(x => x.label === model.label && x.kind === model.kind)));
        models.sort((a, b) => b.tokens - a.tokens || a.label.localeCompare(b.label));
        const threads = ids.map(threadId => ({ threadId, ...sum(rows.filter(x => x.threadId === threadId)) }));
        if (thread.project) threads.sort((a, b) => a.threadId === thread.id ? -1 : b.threadId === thread.id ? 1 : b.tokens - a.tokens || a.threadId.localeCompare(b.threadId));
        return { ...sum(rows), models, ...(thread.project ? { threads } : {}) };
      });
    }),
    route("GET", `${t}/overview`, (r): Api.ProjectOverview => {
      const user = d.userFor(r);
      const pool = poolOf(r);
      return owner(d, user, (o) => {
        const project = threadOf(o, r);
        if (!project.project) throw new HttpError(400, "only a project has an overview");
        const ids = o[pool].projectThreads(project.id);
        const threads = ids.slice(1).map((id) => summary(d, user, pool, o[pool], o[pool].getThread(id)!, []));
        return {
          threads, waiting: threads.filter((x) => x.state === "waiting").length, tokens: s().models.usage(user.id, pool, ids).reduce((n, r) => n + r.tokens, 0),
          started: Object.fromEntries(s().projects.started(user.id, pool, project.id)),
        };
      });
    }),
    route("PUT", `${t}/messages/:n/pin`, (r) => pin(d, d.userFor(r), r, true)),
    route("DELETE", `${t}/messages/:n/pin`, (r) => pin(d, d.userFor(r), r, false)),
    route("PUT", `${t}/messages/:n/reactions/:emoji`, (r) => react(d, d.userFor(r), r, true)),
    route("DELETE", `${t}/messages/:n/reactions/:emoji`, (r) => react(d, d.userFor(r), r, false)),
    route("GET", `${t}/pins`, (r) => {
      const user = d.userFor(r);
      return owner(d, user, (o): Api.Pins => {
        const thread = threadOf(o, r);
        const pins = o[poolOf(r)].pins(thread.id).filter((p) => p.role === "user" || p.role === "assistant");
        const block = pinnedOf(o[poolOf(r)], thread.id);
        return {
          pins: pins.map((p) => ({ id: p.id, n: p.n, role: p.role as Api.Pin["role"], text: p.text, createdAt: p.createdAt })),
          shortened: !!block && pinnedBlock(block, DEFAULT_BUDGETS.pinned).shortened,
        };
      });
    }),
    route("POST", `${t}/messages/:n/rewind`, async (r) => rewind(d, d.userFor(r), r, await r.json<Api.RewindRequest>())),
    route("POST", `${t}/queue/:i/steer`, async (r) => {
      const user = d.userFor(r);
      const thread = owner(d, user, (o) => threadOf(o, r));
      // The id names which one: the queue may have changed since the page showed it.
      const { id } = await r.json<{ id?: string }>();
      if (!await s().host.get(user.id, poolOf(r), thread.id).steerQueued(Number(r.params.i), String(id ?? ""))) throw new HttpError(409, "No turn is running to take it, or it already went, so it goes as the next message.");
      return { ok: true };
    }),
    // The waiting message edited where it waits: its text takes its place in the queue, and how it goes is untouched.
    route("PUT", `${t}/queue/:i`, async (r) => {
      const user = d.userFor(r);
      const thread = owner(d, user, (o) => threadOf(o, r));
      // The id names which one: the queue may have changed since the page showed it, and identical texts are one each.
      const { text, id } = await r.json<{ text?: string; id?: string }>();
      const edited = unmarked(String(text ?? ""));
      if (!edited.trim()) throw new HttpError(400, "the message is empty");
      if (!s().host.get(user.id, poolOf(r), thread.id).editQueued(Number(r.params.i), String(id ?? ""), edited)) throw new HttpError(409, "Message already sent, or the queue moved. Nothing was edited.");
      return { ok: true };
    }),
    // The context window question: `contextWindow` sets the model's window for every thread and sends what waits; none is Not now.
    route("POST", `${t}/context`, async (r) => {
      const user = d.userFor(r);
      const thread = owner(d, user, (o) => threadOf(o, r));
      const live = s().host.peek(user.id, poolOf(r), thread.id);
      const ask = live?.contextQuestion;
      if (!live || !ask) throw new HttpError(409, "No context window question is waiting.");
      const { contextWindow } = await r.json<{ contextWindow?: unknown }>();
      if (contextWindow === undefined) {
        live.answerContext();
        return { ok: true };
      }
      if (typeof contextWindow !== "number" || !Number.isInteger(contextWindow) || contextWindow < 1 || contextWindow > MAX_CONTEXT_WINDOW) throw new HttpError(400, `contextWindow is a whole number of tokens, 1 to ${MAX_CONTEXT_WINDOW}`);
      s().models.setCapabilities(user, ask.offeringId, { contextWindow });
      live.answerContext(contextWindow);
      return { ok: true };
    }),
    route("DELETE", `${t}/queue/:itemId`, (r) => {
      const user = d.userFor(r);
      const thread = owner(d, user, (o) => threadOf(o, r));
      if (!s().host.peek(user.id, poolOf(r), thread.id)?.deleteQueued(r.params.itemId!)) throw new HttpError(409, "Message no longer waiting. Nothing was deleted.");
      return { ok: true };
    }),
    // The message box's /compact (docs/ux.md, Commands in the message box): Pi's compaction now, or when the running turn ends.
    route("POST", `${t}/compact`, async (r): Promise<Api.CompactResponse> => {
      const user = d.userFor(r);
      const thread = owner(d, user, (o) => threadOf(o, r));
      if (thread.subagent) throw new HttpError(409, "a subagent's thread can't be compacted");
      const { notes } = await r.json<Api.CompactRequest>();
      return s().host.get(user.id, poolOf(r), thread.id).compact(String(notes ?? ""));
    }),
    route("POST", `${t}/stop`, async (r): Promise<Api.StopResponse> => {
      const user = d.userFor(r);
      const thread = owner(d, user, (o) => threadOf(o, r));
      const dropped = await s().host.get(user.id, poolOf(r), thread.id).stop(true);
      // In a subagent's thread, Stop also stops the subagent's work.
      if (thread.subagent) s().delegation.stopThread(user.id, poolOf(r), thread.id);
      // In a project chat it stops the runs it started, and its project's looks wait for the person (docs/delegation.md, Watching threads).
      if (thread.project) {
        s().delegation.stopRuns(user.id, poolOf(r), thread.id);
        s().watcher.stopped(user.id, poolOf(r), thread.id);
      }
      return { dropped };
    }),
    route("POST", `${t}/permissions/:requestId/browser`, async (r) => {
      const user = d.userFor(r);
      const thread = owner(d, user, (o) => threadOf(o, r));
      const hosted = s().host.peek(user.id, poolOf(r), thread.id);
      if (!hosted) throw new HttpError(404, "This browser request has ended.");
      return hosted.handover.exchange(r.params.requestId!, await r.json<Api.BrowserRequest>());
    }),
    route("POST", `${t}/permissions/:requestId`, async (r) => {
      const user = d.userFor(r);
      const { allow, mode, allowInThread, alwaysAllow } = await r.json<Api.PermissionAnswer>();
      const thread = owner(d, user, (o) => threadOf(o, r));
      const hosted = s().host.get(user.id, poolOf(r), thread.id);
      // A held request's answer starts a turn, which waits until the update is done.
      if (s().host.draining && hosted.isHeld(r.params.requestId!)) throw new Updating();
      if (!hosted.answer(r.params.requestId!, allow === true, mode, allowInThread === true, alwaysAllow === true)) throw new HttpError(404, "that request is no longer waiting");
      return { ok: true };
    }),
    route("POST", `${t}/uploads`, async (r): Promise<Api.UploadResponse> => {
      const user = d.userFor(r);
      const thread = owner(d, user, (o) => threadOf(o, r));
      const name = r.query.get("name") ?? "";
      const bytes = await r.bytes(d.opts.uploadLimit ?? 50 * 1024 * 1024);
      const path = await s().workspace.saveUpload({ userId: user.id, pool: poolOf(r), threadId: thread.id, ...(thread.project ? { coordinates: true } : {}) }, name, bytes);
      return { path };
    }),
  ];
}
