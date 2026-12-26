// Plans out of usage (docs/models.md, "Subscription plans"): a thread or a
// sleep run on a plan that reached its usage limit waits for the reset rather
// than falling back, unless the user chooses to fall back until then. Nothing
// is stored here: a thread the limit cut off comes from its wake-up, one whose
// message waits from its host, sleep from its waits.
import { isPlan, type Pool, type User } from "@lyrica/core";
import { HttpError } from "./http.ts";
import type { Lyricad } from "./lyricad.ts";

export interface ThreadPlanWait { endpointId: string; name: string; until: string; next?: string }
export interface PlanWait { endpointId: string; name: string; until: string; threads: { pool: Pool; thread: string }[]; sleep: Pool[] }

/** The limited plan a thread's conversation waits for, and the model it would use if the user fell back. */
export function threadPlanWait(d: Lyricad, userId: string, pool: Pool, thread: string): ThreadPlanWait | undefined {
  const { models } = d.services!;
  const ctx = models.callContext(userId, pool, thread);
  let ep;
  try {
    ep = models.resolve("chat", ctx).endpoint;
  } catch {
    return undefined;
  }
  const until = models.planLimitedUntil(ep.id);
  if (until === undefined || models.planFallingBack(ep.id)) return undefined;
  let next: string | undefined;
  try {
    next = models.resolve("chat", ctx, {}, { except: new Set([ep.id]) }).label;
  } catch {
    // No other model in the list: falling back has nowhere to go.
  }
  return { endpointId: ep.id, name: ep.name, until: new Date(until).toISOString(), ...(next ? { next } : {}) };
}

/** Everything of the user's waiting for a plan to reset, by plan. */
export function planWaits(d: Lyricad, userId: string): PlanWait[] {
  const { host, models, wakeups, sleep } = d.services!;
  const by = new Map<string, PlanWait>();
  const of = (endpointId: string): PlanWait | undefined => {
    const until = models.planLimitedUntil(endpointId);
    const name = models.endpoint(userId, endpointId)?.name;
    if (until === undefined || !name || models.planFallingBack(endpointId)) return undefined;
    let w = by.get(endpointId);
    if (!w) by.set(endpointId, w = { endpointId, name, until: new Date(until).toISOString(), threads: [], sleep: [] });
    return w;
  };
  const seen = new Set<string>();
  for (const { pool, thread } of [...wakeups.waitingForPlans(userId), ...host.waitingForPlans(userId)]) {
    if (seen.has(`${pool}/${thread}`)) continue;
    seen.add(`${pool}/${thread}`);
    const t = threadPlanWait(d, userId, pool, thread);
    if (t) of(t.endpointId)?.threads.push({ pool, thread });
  }
  for (const s of sleep.planWaits(userId)) of(s.endpointId)?.sleep.push(s.pool);
  return [...by.values()];
}

/** The user falls back from a limited plan until it resets: its waiting threads and sleep carry on now, on the next model. */
export function fallBack(d: Lyricad, userId: string, endpointId: string): void {
  const { models } = d.services!;
  if (!isPlan(models.endpoint(userId, endpointId)?.api)) throw new HttpError(404, "no such plan");
  const waiting = planWaits(d, userId).find((w) => w.endpointId === endpointId);
  if (!models.fallBackFromLimit(endpointId)) throw new HttpError(409, "this plan hasn't reached its usage limit");
  carryOn(d, userId, waiting);
}

/** What waited for a plan goes now. */
function carryOn(d: Lyricad, userId: string, waiting: PlanWait | undefined): void {
  const { host, wakeups, sleep } = d.services!;
  for (const { pool, thread } of waiting?.threads ?? []) host.peek(userId, pool, thread)?.planOver();
  if (waiting) wakeups.resumeNow(userId, waiting.threads);
  sleep.resumeWaiting();
}

/** The user clears a plan's limit by hand, as it wasn't true: its waiting threads and sleep carry on now, on the plan. */
export function clearLimit(d: Lyricad, user: User, endpointId: string): void {
  const { models } = d.services!;
  if (!isPlan(models.endpoint(user.id, endpointId)?.api)) throw new HttpError(404, "no such plan");
  // Who waits is read while the limit still holds: a thread's wait is found from it.
  const waiting = planWaits(d, user.id).find((w) => w.endpointId === endpointId);
  if (!models.clearPlanLimit(user, endpointId)) throw new HttpError(409, "this plan hasn't reached its usage limit");
  carryOn(d, user.id, waiting);
}
