// What several thread routes share: a thread's summary and settings as the list shows them, its context, pins, reactions and deleting it.

import { type ThreadLoras, DEFAULT_THINKING, NotRemoved } from "@lyrica/core";
import {
  describe, isEmoji, CloudModelForbidden, NoModel, projectSlug, type ModelRef, type Pool, type PoolStore, type Thread,
  type ThreadPref, type User, searxngAddress, kiwixAddress, modelName,
} from "@lyrica/core";
import type * as Api from "../api.ts";
import { THREAD_TASKS } from "../api.ts";
import { CommandsRunning, HttpError, type Request } from "../http.ts";
import { threadPlanWait, type ThreadPlanWait } from "../plan-waits.ts";
import { reserveFor } from "@lyrica/extension";
import type { ChildThreads, ProjectThreadInfo } from "../children.ts";
import type { Lyricad } from "../lyricad.ts";
import { toReactions } from "../messages.ts";
import { speechState } from "../speech.ts";
import { forgetThreadFiles } from "../sweep.ts";
import { author, deletingOf, display, endpointInfo, owner, poolOf, threadOf } from "./shared.ts";

function instructionsOf(store: PoolStore, project: string): { instructions?: string } {
  const instructions = store.get(`p:${projectSlug(project)}`, { raw: true })?.instructions;
  return instructions ? { instructions } : {};
}

/** `prefs` is the user's thread preferences read once for a whole list; a single summary reads its own. */
export function summary(d: Lyricad, user: User, pool: Pool, store: PoolStore, th: Thread, children: Api.ThreadSummary[], look = lookups(d, user), prefs?: Map<string, ThreadPref>): Api.ThreadSummary {
  const pref = prefs ? prefs.get(`${pool}/${th.id}`) : d.services!.prefs.get(user.id, pool, th.id);
  const inProject = th.child && th.parent ? look.project(pool, th.parent, store) : undefined;
  const mine = inProject?.find((x) => x.id === th.id);
  const settings = th.project ? d.services!.projects.settings(user.id, pool, th.id) : undefined;
  const watchFailed = settings?.watch ? d.services!.watcher.failure(user.id, pool, th.id) : undefined;
  const question = store.openQuestion(th.id);
  return {
    pool, id: th.id, interface: th.interface, subagent: th.subagent, child: th.child, hidden: th.hidden, unlogged: th.unlogged, createdAt: th.createdAt,
    updatedAt: store.lastEntry(th.id)?.createdAt ?? th.createdAt,
    ...(th.title ? { title: th.title } : {}), ...(th.parent ? { parent: th.parent } : {}),
    busy: d.services!.host.busy(user.id, pool, th.id), ...(d.services!.host.makingClip(user.id, pool, th.id) ? { making: true as const } : {}), children, pinned: look.pinned().has(`${pool}/${th.id}`),
    ...(th.child ? childInfo(d, user, pool, th.id, look) : {}),
    ...(pref?.group ? { group: pref.group } : {}), ...(pref?.unread ? { unread: true } : {}),
    ...(th.project ? { project: true as const, ...instructionsOf(store, th.id) } : {}),
    ...(settings ? { projectSettings: {
      ...(settings.draftInstructions !== undefined ? { draftInstructions: settings.draftInstructions } : {}),
      commandRules: d.services!.workspace.settings(user.id).commandRules(pool, th.id), checks: d.services!.workspace.settings(user.id).checks(pool, th.id), setup: d.services!.workspace.settings(user.id).setup(pool, th.id), pageId: `p:${projectSlug(th.id)}`, outsideMemory: store.outsideMemory(th.id), paused: settings.paused, watchThreads: settings.watch, ...(watchFailed ? { watchFailed } : {}), checkInOnThreads: settings.checkIn, askFirstInstructions: settings.askFirst, ...(settings.model ? { threadsModel: settings.model } : {}), ...(settings.thinking ? { threadsThinking: settings.thinking } : {}), ...newThreadsLoras(d, user, pool, th.id, settings),
      ...(settings.fallback !== undefined ? { threadsFallback: settings.fallback } : {}),
      ...(settings.starts !== undefined ? { threadsStarts: settings.starts } : {}), startsDefault: d.services!.children.defaultPerRequest(user.id, pool, th.id),
    } } : {}),
    ...(mine ? { state: mine.state, ...(mine.held ? { held: mine.held } : {}), ...(mine.waitsOn ? { waitsOn: mine.waitsOn } : {}), ...(mine.approval ? { approval: mine.approval } : {}), ...(mine.worktreeReason ? { worktreeReason: mine.worktreeReason } : {}), ...(mine.anchor !== undefined ? { anchor: mine.anchor } : {}), ...(mine.needsYou ? { needsYou: true as const } : {}), ...chips(d, user, pool, th.id, look) } : {}),
    ...(question ? { question: { n: question.n, asked: question.asked } } : {}),
    ...wakeAt(d.services!.wakeups.list(user.id, pool, th.id)),
    ...(look.checklists() ? stepsOf(store.steps(th.id)) : {}),
  };
}

const wakeAt = (list: Api.WakeupInfo[]) => (list[0] ? { wakeAt: list[0].dueAt } : {});

/** A project thread's chips (docs/ux.md §6): its open pull request from the watcher's last poll, and its live subagents. Nothing is fetched. */
function chips(d: Lyricad, user: User, pool: Pool, threadId: string, look: ReturnType<typeof lookups>): Pick<Api.ThreadSummary, "pull" | "subagents"> {
  const pull = d.services!.forge.openPulls(user.id, pool, threadId)[0];
  const subagents = look.subagents(pool).get(threadId);
  return { ...(pull ? { pull } : {}), ...(subagents ? { subagents } : {}) };
}

const stepsOf = (steps: Api.ThreadStep[]) => (steps.length ? { steps } : {});

/** Per request: the user's pins and each project's threads, read once. */
export function lookups(d: Lyricad, user: User) {
  let pinned: Set<string> | undefined;
  let checklists: boolean | undefined;
  let children: ReturnType<ChildThreads["info"]> | undefined;
  const projects = new Map<string, ProjectThreadInfo[] | undefined>();
  const subagents = new Map<Pool, Map<string, number>>();
  return {
    pinned: () => (pinned ??= d.services!.projects.pinned(user.id)),
    checklists: () => (checklists ??= display(d, user.id).checklists),
    children: () => (children ??= d.services!.children.info(user.id)),
    subagents: (pool: Pool) => { if (!subagents.has(pool)) subagents.set(pool, d.services!.delegation.store.liveCounts(user.id, pool)); return subagents.get(pool)!; },
    project: (pool: Pool, parent: string, store: PoolStore) => {
      const key = `${pool}/${parent}`;
      if (!projects.has(key)) projects.set(key, store.getThread(parent)?.project ? d.services!.children.projectThreads(user.id, pool, parent) : undefined);
      return projects.get(key);
    },
  };
}

/**
 * A daughter about to leave its family takes copies of the files it names, or wrote, in the folder and /shared it
 * worked in (Workspace.keepFiles), so its messages' links still open from its own folder (docs/delegation.md, Detaching).
 */
export async function keepDaughterFiles(d: Lyricad, user: User, pool: Pool, id: string): Promise<void> {
  const mentioned = owner(d, user, (o) => o[pool].pathsMentioned(id));
  await d.services!.workspace.keepFiles({ userId: user.id, pool, threadId: id }, mentioned);
}

/** The entry number of the reply holding a tool call, so threads started from its card hang there. */
export function anchorOfCall(entries: { n: number; data: unknown }[], callId: string): number | undefined {
  for (const e of entries) {
    const m = (e.data as { message?: { role?: string; content?: unknown } }).message;
    if (m?.role === "assistant" && Array.isArray(m.content) && (m.content as { type: string; id?: string }[]).some((p) => p.type === "toolCall" && p.id === callId)) return e.n;
  }
  return undefined;
}

/** A child thread's status and unseen updates, for the sidebar. */
function childInfo(d: Lyricad, user: User, pool: Pool, id: string, look = lookups(d, user)): Pick<Api.ThreadSummary, "status" | "unseen"> {
  const info = look.children().get(`${pool}/${id}`);
  return { status: info?.status ?? d.services!.host.status(user.id, pool, id), unseen: info?.unseen ?? 0 };
}

/** The thread's context: from its open session, else what its last call record measured (no breakdown). */
function contextOf(d: Lyricad, user: User, pool: Pool, threadId: string, answered?: Api.CallInfo): { context: Api.ContextInfo } | undefined {
  const live = d.services!.host.context(user.id, pool, threadId);
  if (live) return { context: live };
  const p = answered?.pace;
  if (!p?.window) return undefined;
  // The last request's whole prompt: the record's output is the whole turn's, every call's, so adding it overcounted a long tool turn past the window.
  const tokens = p.promptTokens;
  const compactions = owner(d, user, (o) => o[pool].countEntries(threadId, "compaction"));
  const reserve = Math.max(0, Math.min(reserveFor(p.window), p.window - tokens));
  return { context: {
    tokens, window: p.window, percent: Math.round((tokens / p.window) * 100), reserve,
    free: Math.max(0, p.window - tokens - reserve), parts: [], measuredAt: answered!.at, compactions, pace: p,
  } };
}

/** The overrides applied at web thread creation and in the read-only preview.
 * Everything else follows the same pool/model/workspace defaults in threadSettings. */
export function threadSettings(d: Lyricad, user: User, pool: Pool, threadId: string): Api.ThreadSettings {
  const { models, workspace } = d.services!;
  const ctx = models.callContext(user.id, pool, threadId);
  const tw = workspace.settings(user.id).thread(threadId);
  // The mode, switches, folders and machines the agent's tools follow: a parent's later narrowing included.
  const applies = { ...workspace.settings(user.id).effective(threadId), ...(threadId ? {} : workspace.settings(user.id).newThread(pool)) };
  const isUnlogged = owner(d, user, (o) => o[pool].getThread(threadId)?.unlogged ?? false);
  let thinkingLevels: Api.ThinkingLevel[] = ["off"];
  let thinkingNames: Partial<Record<Api.ThinkingLevel, string>> = {};
  let ablate: Api.ThreadSettings["ablate"];
  let loras: Api.LoraStrength[] | undefined;
  const taskModel = (task: Api.ThreadTask): Api.TaskModel => {
    const override = ctx.overrides?.[task];
    const list = override?.length ? { list: override } : {};
    try {
      // evenIfDown: the drawer names what is set here; whether its machine answers now is speechState's and the status panel's to say.
      // Each create list names the model its tier takes, past one tagged for the other tier only.
      const r = models.resolve(task, task === "speech.transcribe" ? models.dictationContext(ctx) : ctx, task === "image.create" ? { imageTier: "quality" } : task === "image.fast" ? { imageTier: "fast" } : {}, { evenIfDown: true });
      if (task === "chat") {
        const levels = r.offering.reasoning ?? [];
        // Off only where the model can stop thinking; each level by the name the model is given it under.
        thinkingLevels = [...(r.offering.alwaysThinks && levels.length ? [] : ["off" as const]), ...levels];
        const toggle = levels.length === 1 && (r.endpoint.api === "host" || !!r.offering.lmStudio || !!r.offering.llamaServer);
        thinkingNames = toggle ? { [levels[0]!]: "On" } : { ...r.offering.levelNames };
        loras = loraStrengths(r.offering, ctx.loras);
        if (r.endpoint.api === "host" && r.offering.ablate) ablate = { value: ctx.ablate ?? null, default: models.offeringSettings(user.id, r.offering.id).ablate ?? true };
      }
      return {
        model: r.ref, ...list, kind: r.endpoint.kind, endpointName: r.endpoint.name, label: r.label, modelId: r.offering.modelId, name: modelName(r.offering),
        source: r.source, fallbacks: r.remaining,
      };
    } catch (err) {
      if (!(err instanceof NoModel) && !(err instanceof CloudModelForbidden)) throw err;
      const label = override?.[0] && models.label(user.id, override[0].offeringId);
      // An optional task nobody set says "nothing set" in its select; only the thread's own model, a choice made here, or a refusal is a problem.
      const quiet = err instanceof NoModel && !override?.length && task !== "chat";
      return { ...list, ...(label ? { label } : {}), source: override?.length ? "thread" : "none", ...(quiet ? {} : { problem: (err as Error).message }) };
    }
  };
  const answered = threadId ? models.recentCalls(user.id, { threadId, limit: 1, speech: false })[0] : undefined;
  const restricted = pool === "private" || ctx.localOnly;
  const chosen = ctx.preset ? models.preset(user.id, ctx.preset) : undefined;
  const columnPreset = models.column(user.id, restricted ? "private" : "general").preset;
  const effective = chosen && (!restricted || chosen.scope === "private") ? chosen : columnPreset;
  return {
    models: Object.fromEntries(THREAD_TASKS.map((task) => [task, taskModel(task)])) as Api.ThreadSettings["models"],
    profile: effective?.name ?? "Custom", preset: ctx.preset ?? null, thinking: ctx.thinking ?? DEFAULT_THINKING, thinkingSet: !ctx.thinkingUnset, thinkingLevels, thinkingNames,
    ...(loras ? { loras } : {}),
    ...(ablate ? { ablate } : {}),
    ...(answered ? { answered } : {}),
    ...(threadId ? contextOf(d, user, pool, threadId, answered) ?? {} : {}),
    localOnly: ctx.localOnly,
    internet: tw.internet, services: tw.services, hosts: tw.hosts, uploads: tw.uploads ?? null, pageReader: tw.pageReader ?? null, mullvad: tw.mullvad ?? null,
    network: workspace.network({ userId: user.id, pool, threadId }),
    grants: applies.grants, machines: applies.machines, repositories: applies.repositories, mcpServers: applies.mcpServers, mode: applies.mode, bypassAllowed: workspace.settings(user.id).bypassAllowed(), webSearch: applies.webSearch,
    searchProvider: !!(searxngAddress(d.keyring.self()) || kiwixAddress(d.keyring.self())), images: applies.images, unlogged: isUnlogged, parent: tw.parent,
    ...(tw.parent && !(owner(d, user, (o) => o[pool].projectOf(threadId)) === tw.parent) ? { parentMode: workspace.settings(user.id).effective(tw.parent).mode } : {}),
    speech: speechState(models, ctx),
    fallback: models.threadFallback(user.id, threadId), fallbackOn: ctx.fallback !== false,
    // Every model picker reads this list, so a model switched off in its endpoint's list is left out.
    allowed: models.allowed(ctx).map(({ endpoint }) => { const ep = endpointInfo(d, user.id, endpoint.id); return { ...ep, models: ep.models.filter((m) => !m.disabled) }; }),
    wakeups: d.services!.wakeups.list(user.id, pool, threadId),
    ...(threadId && (d.services!.host.peek(user.id, pool, threadId)?.planWaits || d.services!.wakeups.list(user.id, pool, threadId).some((w) => w.planLimit)) ? planWaitOf(threadPlanWait(d, user.id, pool, threadId)) : {}),
    routines: routineList(d, user, pool, threadId),
  };
}

/**
 * Whether a page the thread made may reach the internet when the person opens it: its internet on with uploads on
 * and Mullvad off. Otherwise it is treated as off (sealed), since the person's browser can't be held to reading, nor
 * sent through Mullvad.
 */
export const sendsOut = (net: { internet: boolean; uploads?: boolean; mullvad?: boolean }) => net.internet && net.uploads !== false && !net.mullvad;

/** The model a project's new threads start on: its New threads model, else the project chat's own. */
export function newThreadsOffering(d: Lyricad, user: User, pool: Pool, project: string, model: ModelRef | ModelRef[] | undefined) {
  const models = d.services!.models;
  const ctx = models.callContext(user.id, pool, project);
  const at = model ? { ...ctx, overrides: { ...ctx.overrides, chat: Array.isArray(model) ? model : [model] } } : ctx;
  return models.resolve("chat", at, {}, { evenIfDown: true }).offering;
}

/** The LoRAs a project's New threads model loads, with the strengths its new threads start with. */
function newThreadsLoras(d: Lyricad, user: User, pool: Pool, project: string, settings: { model?: ModelRef | ModelRef[]; loras?: ThreadLoras }): { threadsLoras?: Api.LoraStrength[] } {
  try {
    const loras = loraStrengths(newThreadsOffering(d, user, pool, project, settings.model), settings.loras);
    return loras ? { threadsLoras: loras } : {};
  } catch (e) {
    if (e instanceof NoModel || e instanceof CloudModelForbidden) return {};
    throw e;
  }
}

/** A chat model's LoRAs with the strengths chosen for it, by file (none chosen for another offering shows). */
function loraStrengths(offering: { id: string; chatLoras?: { file: string; strength: number }[] }, chosen?: ThreadLoras): Api.LoraStrength[] | undefined {
  if (!offering.chatLoras?.length) return undefined;
  const mine = chosen?.offering === offering.id ? chosen.list : [];
  return offering.chatLoras.map((l) => ({ file: l.file, strength: mine.find((x) => x.file === l.file)?.strength ?? null, modelStrength: l.strength }));
}

export function entryN(r: Request): number {
  const n = Number(r.params.n);
  if (!Number.isInteger(n) || n < 1) throw new HttpError(400, "no such message");
  return n;
}

/** Pins or unpins one of the user's messages or the agent's replies. */
export function pin(d: Lyricad, user: User, r: Request, pinned: boolean): Api.Ok {
  const pool = poolOf(r);
  const n = entryN(r);
  return owner(d, user, (o) => {
    const thread = threadOf(o, r);
    if (thread.subagent) throw new HttpError(409, "a subagent's thread has no pins");
    const at = o[pool].entryPage(thread.id, { before: n + 1, limit: 1 }).entries.find((e) => e.n === n);
    const role = (at?.data as { type?: string; message?: { role?: string } } | undefined)?.message?.role;
    if (!at) throw new HttpError(404, "no such message");
    if (role !== "user" && role !== "assistant") throw new HttpError(400, "only user messages and agent replies can be pinned");
    o[pool].pinEntry(thread.id, n, pinned);
    return { ok: true };
  });
}

/** The user's reaction on a message. The agent hears of it in its next turn, and every open tab sees it at once. */
export function react(d: Lyricad, user: User, r: Request, on: boolean): Api.Reactions {
  const pool = poolOf(r);
  const n = entryN(r);
  const emoji = String(r.params.emoji ?? "");
  if (!isEmoji(emoji)) throw new HttpError(400, "not an emoji");
  return owner(d, user, (o) => {
    const thread = threadOf(o, r);
    if (thread.subagent) throw new HttpError(409, "a subagent's thread has no reactions");
    const at = o[pool].entryPage(thread.id, { before: n + 1, limit: 1 }).entries.find((e) => e.n === n);
    const role = (at?.data as { type?: string; message?: { role?: string } } | undefined)?.message?.role;
    if (!at) throw new HttpError(404, "no such message");
    if (role !== "user" && role !== "assistant") throw new HttpError(400, "only user messages and agent replies take reactions");
    const reactions = toReactions(o[pool].react(thread.id, n, emoji, user.id, on), user.id) ?? [];
    d.services!.host.get(user.id, pool, thread.id).reacted(n, reactions, { emoji, on, onAgentMessage: role === "assistant" });
    return { reactions };
  });
}

/**
 * Deletes a thread with its subagents' threads, and with `children` its child threads (kept as threads of their own
 * otherwise): stops their work, drops their messages and memories (all but the lines and pages with `keepMemories`) and their files.
 * GET …/deleting says which step it is on, and a second delete of a thread on its way out is refused.
 */
export async function deleteThread(d: Lyricad, user: User, pool: Pool, threadId: string, opts: { children: boolean; keepMemories: boolean }): Promise<void> {
  const s = () => d.services!;
  const deleting = deletingOf(d);
  const keep = opts.keepMemories;
  const all = opts.children;
  // Its subagents' threads go with it, deepest first, and with `children` its child threads; each one's runs are stopped and their records dropped first.
  const { doomed, kept } = owner(d, user, (o) => {
    const out = { doomed: [] as string[], kept: [] as string[] };
    const walk = (id: string) => {
      for (const c of o[pool].listThreads({ includeHidden: true, parent: id })) walk(c.id);
      for (const c of o[pool].listThreads({ includeHidden: true, parent: id, children: true })) if (all) walk(c.id); else out.kept.push(c.id);
      out.doomed.push(id);
    };
    walk(threadId);
    return out;
  });
  // What the delete dialog shows while it runs (GET …/deleting): a second delete of a thread on its way out is refused.
  const progress = `${user.id}/${pool}`;
  const busy = deleting.get(progress) ?? new Map<string, Api.ThreadDeleting>();
  if (doomed.some((id) => busy.has(id))) throw new HttpError(409, "this thread is already being deleted");
  deleting.set(progress, busy);
  const step = (s: Api.ThreadDeleting["step"]) => { for (const id of doomed) busy.set(id, { step: s, threads: doomed.length }); };
  try {
    step("stopping");
    // A kept child takes copies of its files before its parent's folder, where it worked, goes; a failure stops the delete with nothing gone.
    for (const id of kept) await keepDaughterFiles(d, user, pool, id);
    // The live sessions stop side by side, then the store drops every thread in one owner view and one transaction.
    await Promise.all(doomed.map(async (id) => { await s().delegation.forget(user.id, pool, id); await s().host.forget(user.id, pool, id); }));
    for (const id of doomed) await s().children.cleanupWorktrees(user.id, pool, id, true);
    step("messages");
    // Yields first, so the dialog's next look sees this step before the store holds lyricad for it.
    await new Promise((go) => setImmediate(go));
    const wordsStay = owner(d, user, (o) => {
      o[pool].forgetThreads(doomed, author(user), { children: all, keepMemories: keep });
      return new Set(doomed.filter((id) => o[pool].restsOn(id)));
    });
    for (const id of doomed) s().models.forgetThread(user.id, pool, id, { wordsStay: wordsStay.has(id) });
    s().children.forget(user.id, pool, doomed);
    s().wakeups.forget(user.id, pool, doomed);
    s().prefs.forget(user.id, pool, doomed);
    s().projects.forget(user.id, pool, doomed);
    // A kept child is a thread of its own now: its next turn opens with its own tools and workspace.
    for (const id of kept) { s().workspace.settings(user.id).separate(id, pool); s().host.reload(user.id, pool, id); }
    step("files");
    // The thread is gone by now: a folder that can't go yet (the home locked meanwhile) is the nightly sweep's.
    try { await forgetThreadFiles(s(), user.id, pool, doomed); } catch (err) { d.log(`a forgotten thread's files are left to the sweep: ${err instanceof NotRemoved ? err.message : (err as Error).name}`); }
  } finally {
    for (const id of doomed) busy.delete(id);
    if (!busy.size) deleting.delete(progress);
  }
}

/** No routine notes leave storage through a listing, including the user's private pool. */
export function routineList(d: Lyricad, user: User, pool: Pool, threadId?: string): Api.RoutineInfo[] {
  const view = d.services!.memory.openThreadView(user.id, pool);
  try {
    if (threadId && !view.own.getThread(threadId)) throw new HttpError(404, "no such thread");
    return view.own.routines(threadId).flatMap(r => {
      const thread = view.own.getThread(r.thread);
      return thread ? [{ id: r.id, pool, threadId: thread.id, threadTitle: thread.title ?? "Untitled", title: r.title, description: r.description, newThread: r.newThread, schedule: describe(r.schedule), nextAt: r.nextAt, paused: r.paused }] : [];
    });
  } finally { view.close(); }
}

/** A thread's wait for a plan's usage limit, while it has one. */
function planWaitOf(w: ThreadPlanWait | undefined): { planWait?: ThreadPlanWait } {
  return w ? { planWait: w } : {};
}

/** Why a command was stopped, by what the change took from it: read by the agent, and by the user under the command. */
const STOPPED_FOR: Record<Api.NetworkAccess, string> = {
  internet: "Internet was turned off", uploads: "Uploads was turned off", mullvad: "Mullvad was turned on",
  services: "Local services was turned off", hosts: "an allowed host was removed",
};

/**
 * Makes a change to the user's network settings. Sandbox commands running now keep the network they started with, so
 * while `change` takes something from any, it is made only with a word on what becomes of them (`Api.Running`).
 */
export function changeNetwork(d: Lyricad, user: User, pool: Pool, running: Api.Running["running"], change: () => void): void {
  if (running !== undefined && running !== "stop" && running !== "keep") throw new Error("running is stop or keep");
  if (running === "keep") return change();
  const { workspace } = d.services!;
  const { access, commands } = workspace.runningBeyond(user.id, pool, change);
  if (commands.length && !running) {
    throw new CommandsRunning({ access, commands: owner(d, user, (o) => commands.map((c) => ({ ...c, title: o[pool].getThread(c.threadId)?.title ?? "" }))) });
  }
  change();
  workspace.stopRunning(user.id, pool, commands, access.map((a) => STOPPED_FOR[a]).join(", "));
}
