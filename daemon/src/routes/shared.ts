// Helpers that several route modules use: reading a request (pool, thread, owner view), the signed-in user's card, endpoint and preset views, and rate limits.

import {
  CLOUD_IMAGE_PROVIDERS, AuthError, isPlan, WrongPassword, firstLine, splitId, type Author, type Endpoint, type ModelRef,
  type Offering, type OwnerView, type Pool, type Thread, type User, modelName, serverZone, type ByteRange, type Skill, type SkillLibrary,
} from "@lyrica/core";
import type * as Api from "../api.ts";
import { HttpError, statusOf, type Request } from "../http.ts";
import { claudePlanInstalledNow } from "@lyrica/extension";
import { BUILD, card, type Lyricad } from "../lyricad.ts";
import { readUpdates } from "../updates.ts";
import { originOnly, redactUrl } from "../redact.ts";
import { framedError } from "../file-view.ts";

export const DISPLAY_DEFAULTS: Api.Display = { theme: "device", showGeneral: true, showPrivate: true, showHidden: false, sort: "date", folded: [], projects: "all", checklists: true };

export const THREAD_SORTS: Api.ThreadSort[] = ["date", "activity", "started", "title"];

/** Threads being deleted, per lyricad, by user and pool, and how far each delete has got. */
const deletes = new WeakMap<Lyricad, Map<string, Map<string, Api.ThreadDeleting>>>();

export function deletingOf(d: Lyricad): Map<string, Map<string, Api.ThreadDeleting>> {
  let m = deletes.get(d);
  if (!m) deletes.set(d, (m = new Map()));
  return m;
}

/**
 * One password attempt under the rate limiter: refused while the keys must
 * wait or another attempt on them is running, and counted as a failure if the
 * password was wrong. The attempt is taken before the slow key derivation, so
 * parallel guesses get no free tries.
 */
export async function limited<T>(d: Lyricad, keys: string[], attempt: () => Promise<T>, wrong: string, status = 401): Promise<T> {
  const tooMany = (ms: number) => {
    const seconds = Math.max(1, Math.ceil(ms / 1000));
    return new HttpError(429, `too many attempts; try again in ${seconds} s`, { "retry-after": String(seconds) });
  };
  const wait = d.limiter.wait(keys);
  if (wait > 0) throw tooMany(wait);
  if (!d.limiter.begin(keys)) throw tooMany(1000);
  try {
    const result = await attempt();
    d.limiter.succeed(keys);
    return result;
  } catch (err) {
    if (!(err instanceof AuthError) && !(err instanceof WrongPassword)) throw err;
    d.limiter.fail(keys);
    throw new HttpError(status, wrong);
  } finally {
    d.limiter.end(keys);
  }
}

export function pick<T extends object, K extends keyof T>(o: T, keys: K[]): Pick<T, K> {
  const out = {} as Pick<T, K>;
  for (const k of keys) if (o && o[k] !== undefined) out[k] = o[k];
  return out;
}

export function checkPool(p: unknown): Pool {
  if (p !== "general" && p !== "private") throw new HttpError(400, "the pool is general or private");
  return p;
}

export const poolOf = (r: Request): Pool => checkPool(r.params.pool);

/** The one byte range a browser's player seeks with (`bytes=a-b` or `bytes=a-`); any other Range header serves the whole file. */
/** A page route's answer; its refusal can show in the viewer's frame (`framedError`). */
export async function framed(fn: () => unknown): Promise<unknown> {
  try { return await fn(); } catch (err) { throw framedError(err, err instanceof URIError ? 400 : statusOf(err)); }
}

export function byteRange(r: Request): ByteRange | undefined {
  const asked = /^bytes=(\d+)-(\d*)$/.exec(r.req.headers.range ?? "");
  return asked ? { start: Number(asked[1]), ...(asked[2] ? { end: Number(asked[2]) } : {}) } : undefined;
}

export const author = (user: User): Author => `user:${user.id}`;

/** The owner view for one request, closed afterwards. */
export function owner<T>(d: Lyricad, user: User, fn: (o: OwnerView) => T): T {
  const o = d.services!.memory.openOwnerView(user.id);
  try {
    return fn(o);
  } finally {
    o.close();
  }
}

export function threadOf(o: OwnerView, r: Request): Thread {
  const thread = o[poolOf(r)].getThread(r.params.threadId!);
  if (!thread) throw new HttpError(404, "no such thread");
  return thread;
}

export function target(d: Lyricad, r: Request): User {
  const user = d.services!.users.get(r.params.targetId!);
  if (!user) throw new HttpError(404, "no such user");
  return user;
}

/** Every role the user's runs can use: built-ins, overridden or not, and their own. */
export function roles(d: Lyricad, userId: string): Api.RoleInfo[] {
  const custom = new Set(d.services!.delegation.store.roles(userId).map((r) => r.name));
  return d.services!.delegation.roles(userId).map((r) => ({ ...r, custom: custom.has(r.name) }));
}

export function display(d: Lyricad, userId: string): Api.Display {
  const row = d.services!.users.userDb(userId).prepare("SELECT value FROM settings WHERE key = 'display'").get() as { value: string } | undefined;
  const saved: Api.Display = { ...DISPLAY_DEFAULTS, ...(row ? JSON.parse(row.value) : {}) };
  // My groups was a sort until groups showed under every sort; whoever chose it gets By date.
  return THREAD_SORTS.includes(saved.sort) ? saved : { ...saved, sort: "date" };
}

export function me(d: Lyricad, user: User): Api.Me {
  const fresh = d.services!.users.get(user.id)!;
  const savedCredentials = d.keyring.hasSavedKey(user.id);
  const stayUnlocked = d.services!.users.stayUnlocked(user.id);
  const set = d.services!.users.passwordSetBy(user.id);
  const warnings = [
    ...(savedCredentials && !stayUnlocked ? ["Your key is saved, so it is unlocked again whenever Lyrica restarts, even though logging out drops it."] : []),
    ...(set ? [`${(set.by && d.services!.users.get(set.by)?.profile.displayName) || "An administrator"} set your password on ${set.at.slice(0, 10)}. Change it in Settings → Password.`] : []),
  ];
  return {
    user: card(fresh), previousNames: fresh.profile.previousNames, display: display(d, user.id), savedCredentials, stayUnlocked,
    ...(fresh.profile.timeZone ? { timeZone: fresh.profile.timeZone } : {}), serverTimeZone: serverZone(), mullvad: d.mullvad.configured,
    ...(warnings.length ? { warning: warnings.join(" ") } : {}),
  };
}

export function links(d: Lyricad, user: User): Api.UserCard[] {
  return d.services!.users.linked(user.id).map((id) => d.services!.users.get(id)).filter((u): u is User => !!u).map(card);
}

export function endpointInfo(d: Lyricad, userId: string, id: string): Api.EndpointInfo {
  const ep = d.services!.models.endpoint(userId, id);
  if (!ep) throw new HttpError(404, `no endpoint ${id}`);
  // Another user of a shared endpoint, who can't edit it, sees only its origin: a path or a user name can carry a key.
  const editor = !ep.shared || !!d.services!.users.get(userId)?.admin;
  const models = d.services!.models.offerings(userId, ep.id);
  const available = models.filter(m => m.status !== "gone");
  const provider = CLOUD_IMAGE_PROVIDERS[ep.api];
  const image = !!provider && (ep.api !== "openai-compatible" || !!ep.apiKey)
    && available.some(m => (m.image && provider.create) || (m.edit && provider.edit));
  const cloudCapabilities: Api.EndpointInfo["cloudCapabilities"] = [
    ...(available.some(m => !m.embedding && !m.rerank && !m.transcribe && !m.speak && ((!m.image && !m.edit && !m.upscale && !m.video && !m.animate && !m.motion && !m.videoEdit) || m.tools || m.vision)) ? ["Text" as const] : []),
    ...(available.some(m => m.vision) ? ["Vision" as const] : []),
    ...(image ? ["Image" as const] : []),
  ];
  const account = isPlan(ep.api) ? d.services!.models.planAccount(userId, id) : undefined;
  const keyLast4 = editor ? ep.consoleKey?.last4 ?? (ep.apiKey && ep.apiKey.length > 4 ? ep.apiKey.slice(-4) : undefined) : undefined;
  return {
    ...(keyLast4 ? { keyLast4 } : {}),
    ...(account ? { planAccount: account } : {}),
    ...(ep.api === "claude" && d.services!.models.plainPrompt(userId, ep.id) ? { plainPrompt: true as const } : {}),
    ...(ep.api === "claude" && !claudePlanInstalledNow() ? { notInstalled: true as const } : {}),
    ...(ep.kind === "cloud" ? { cloudCapabilities } : {}),
    id: ep.id, name: ep.name, kind: ep.kind, api: ep.api, baseUrl: editor ? redactUrl(ep.baseUrl) : originOnly(ep.baseUrl), hasApiKey: !!(ep.apiKey || ep.consoleKey), shared: ep.shared,
    ...(ep.addresses ? { addresses: ep.addresses } : {}), ...(ep.fingerprint ? { fingerprint: ep.fingerprint } : {}),
    unencrypted: ep.unencrypted, stale: ep.stale, ...(ep.downSince ? { downSince: ep.downSince } : {}), ...listErrorOf(d, ep, editor), ...(ep.signedOut ? { signedOut: true } : {}), ...limitOf(d.services!.models.planLimitedUntil(ep.id)), ...(ep.pausedAt ? { pausedAt: ep.pausedAt } : {}),
    models: models.map((o) => toOfferingInfo(ep, o)),
  };
}

/** Why the model list wasn't read again after a change, for whoever may edit the endpoint (it can name its address). */
function listErrorOf(d: Lyricad, ep: Endpoint, editor: boolean): { listError?: string } {
  const error = editor ? d.services!.models.listError(ep.id) : undefined;
  return error ? { listError: error } : {};
}

export function toOfferingInfo(ep: Endpoint, o: Offering): Api.OfferingInfo {
  const { endpointId: _e, ...rest } = o;
  return { ...rest, label: `${ep.shared ? "shared." : ""}${ep.name}/${modelName(o)}` };
}

export function presets(d: Lyricad, userId: string): Api.Presets {
  const m = d.services!.models;
  return {
    presets: m.presets(userId),
    columns: { private: m.column(userId, "private"), general: m.column(userId, "general") },
    thinking: m.defaultThinking(userId),
    fallback: m.defaultFallback(userId),
    readAloudLive: m.defaultReadAloudLive(userId), freeOnly: m.freeOnly(userId), readDaily: m.readDaily(userId),
  };
}

/** A model reference from a request: an offering, nothing else. */
export function toRef(r: unknown): ModelRef {
  const o = (r ?? {}) as Record<string, unknown>;
  if (typeof o.offeringId === "string") return { offeringId: o.offeringId };
  throw new HttpError(400, "a model is { offeringId }");
}

export function toRefs(list: unknown): ModelRef[] {
  if (!Array.isArray(list)) throw new HttpError(400, "expected a list of models");
  return list.map(toRef);
}

export function updates(d: Lyricad): Api.Updates {
  return readUpdates(d.updatePaths, { version: BUILD.version ?? "0", build: BUILD.build ?? "dev" });
}

/**
 * /sleep: sleeps the pool now. Manual mode asks first. It never creates a
 * thread. Whatever stops it at once is a plain error.
 */
export async function startSleep(d: Lyricad, user: User, pool: Pool, confirmed: boolean): Promise<Api.SleepStarted> {
  d.refuseWhileDraining();
  const { sleep } = d.services!;
  const manual = sleep.mode(user.id, pool) === "manual";
  // Already asked for, or sleeping now: a second press adds no run (it would only be skipped as nothing new).
  if (sleep.busy(user.id, pool)) return { started: true };
  if (manual && !confirmed) return { confirm: `Sleep now? Tidy, dream and wake for the ${pool} memory.` };
  const { skip, reason } = await sleep.check(user.id, pool);
  const run = sleep.run(user.id, pool, "manual"); // records a skip too
  if (skip) {
    await run;
    throw new HttpError(409, `Sleep can't run now: ${reason}.`);
  }
  void run.catch((err: Error) => d.log(`sleep failed: ${err.name}`));
  return { started: true };
}

/**
 * What saving a waiting draft from a local-only General thread (one of `local`) does, said wherever it can be saved:
 * a skill is read by every thread of its scope. Only the thread's first draft says it. A project skill of a local-only project stays with local models.
 */
export function skillCaution(skills: SkillLibrary, sk: Skill, local: ReadonlySet<string>): string | undefined {
  if (sk.pool !== "general" || sk.state !== "waiting" || !sk.thread || !local.has(sk.thread) || !skills.firstOfThread(sk)) return undefined;
  return `Written in a local-only thread. ${!sk.project ? "Approving" : local.has(sk.project) ? "Saving it as a universal skill" : "Saving it"} will let cloud models read this skill.`;
}

/** The pools the display filters show. */
export function shownPools(show: Api.Display): Pool[] {
  return (["general", "private"] as const).filter((p) => (p === "general" ? show.showGeneral : show.showPrivate));
}

/** What an ID in `pool`'s memory points at, when its pool is shown. A general reader never gets a private link. */
export function linkFor(o: OwnerView, pool: Pool, ref: string, show: Api.Display): Api.MemoryLink | undefined {
  const split = splitId(ref);
  if (!split) return undefined;
  const p = split.pool ?? pool;
  if (p === "private" && pool === "general") return undefined;
  if (!shownPools(show).includes(p)) return undefined;
  const store = o[p];
  const bare = split.id;
  const thread = /^[te]:([^#]+)/.exec(bare)?.[1];
  if (thread) {
    const t = store.getThread(thread);
    if (!t) {
      const gone = bare.startsWith("t:") || bare.startsWith("e:") ? store.getThreadTombstone(thread) : undefined;
      return gone ? { kind: "thread", pool: p, snippet: "", updatedAt: gone.deletedAt, deleted: true } : undefined;
    }
    const entry = bare.startsWith("e:") ? store.entryWindow(bare, 0)[0] : undefined;
    return { kind: entry ? "entry" : "thread", pool: p, title: t.title ?? "", snippet: entry ? firstLine(entry.text) : "", updatedAt: entry?.createdAt ?? t.createdAt };
  }
  const it = store.get(bare, { raw: true });
  if (!it) return undefined;
  return { kind: it.kind as Api.MemoryKind, pool: p, ...(it.title !== undefined ? { title: it.title } : {}), snippet: firstLine(it.text), updatedAt: it.updatedAt, ...(it.origin ? { origin: it.origin } : {}) };
}

/** A plan's usage limit, while the router skips it. */
function limitOf(until: number | undefined): { limitedUntil?: string } {
  return until ? { limitedUntil: new Date(until).toISOString() } : {};
}

/**
 * An event stream for the signed-in user. `subscribe` starts what feeds it and returns what stops it; `send` writes one
 * event. Logout and Lock end it: the session is checked with every event and every `checkMs`. Once ended, by them or by
 * `end`, its feed and its timer stop at once: a client that no longer reads keeps the response open long after its end.
 */
export function eventStream(
  d: Lyricad, r: Request, userId: string,
  subscribe: (send: (id: string | number, event: { type: string }) => void, end: () => void) => () => void,
  opts: { headers?: Record<string, string>; checkMs?: number; keepAliveEvery?: number } = {},
): void {
  const { res } = r;
  const { headers, checkMs = 25_000, keepAliveEvery = 1 } = opts;
  res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers });
  let over = false;
  let unsubscribe: (() => void) | undefined;
  const stop = () => { over = true; clearInterval(check); unsubscribe?.(); unsubscribe = undefined; };
  const end = () => { if (over) return; stop(); res.end(); };
  const live = () => {
    if (!over && !(d.sessions.users(r.cookie)?.has(userId) && d.keyring.hasUserKey(userId))) end();
    return !over;
  };
  let checks = 0;
  const check = setInterval(() => { if (live() && ++checks % keepAliveEvery === 0) res.write(": keep-alive\n\n"); }, checkMs);
  res.on("close", stop);
  res.write("retry: 3000\n\n");
  unsubscribe = subscribe((id, event) => { if (live()) res.write(`id: ${id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`); }, end);
  // Ended while it subscribed.
  if (over) stop();
}
