import { type Task, TASK_NAMES } from "../types/index.ts";
import { HostRefused } from "./host.ts";

/** A cloud model was asked for where only local models are allowed. Nothing falls back. */
export class CloudModelForbidden extends Error {}
/** No usable model is set for a task, or the one set no longer exists. */
export class NoModel extends Error {}
/**
 * The model a turn would run on is a plan at its usage limit, and the user
 * didn't choose to fall back: nothing is sent, and the turn waits for the reset (`until`).
 */
export class PlanWaiting extends Error {
  override readonly name = "PlanWaiting";
  constructor(readonly endpointId: string, readonly until: number) {
    super("the plan reached its usage limit; waiting for it to reset");
  }
}
/**
 * The model a turn would run on has no known context window (its server
 * doesn't report one and none was set by hand): nothing is sent, and the turn
 * waits for the user to set one. `canSet` is false on a shared endpoint for
 * someone who isn't an administrator.
 */
export class ContextUnknown extends Error {
  override readonly name = "ContextUnknown";
  constructor(readonly offeringId: string, readonly model: string, readonly canSet: boolean) {
    super(`${model}'s context window is unknown. ${canSet ? "Set it in Models." : "Ask an administrator to set it."}`);
  }
}
/**
 * Every model that could take a task's call is away (its machine down, paused
 * or stale) or failed to answer: nothing can answer now, though something may
 * once a machine is back. A NoModel, so whatever handles one handles this.
 * `tried` holds labels and reasons, never text.
 */
export class Offline extends NoModel {
  readonly code = "offline";
  override readonly name = "Offline";
  constructor(readonly task: Task, readonly tried: { label: string; reason: string }[]) {
    super(`no model for ${TASK_NAMES[task]} can be reached now${tried.length ? ` (${tried.map((t) => `${t.label}: ${t.reason}`).join("; ")})` : ""}`);
  }
}

// "terminated" is a reply cut off mid-stream when its connection dropped; the timeouts are a machine that stopped answering.
// Anchored: a provider's own error text that merely mentions connecting mustn't mark a healthy endpoint down.
const UNREACHABLE = /ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|fetch failed|socket hang up|^Connection error\.?$|connect(ion)? (refused|reset|timed out|timeout)|^terminated$|other side closed|timed out|Timeout Error|UND_ERR_(HEADERS|BODY|CONNECT)_TIMEOUT/i;
/** A model host's answers that mean another model should answer for a while. */
const AWAY_CODES = new Set(["unreachable", "paused", "busy", "restarting", "unavailable", "unpaired", "identity_changed", "model_unavailable"]);


/**
 * Whether a failed call (or a reply's error message) means its machine couldn't
 * be reached or is away, so the next model should try, rather than that the
 * model refused this request.
 */
export function isUnreachable(err: unknown): boolean {
  if (err instanceof HostRefused) return AWAY_CODES.has(err.code);
  if (typeof err === "string") return UNREACHABLE.test(err);
  const e = err as { name?: string; message?: string; code?: string; cause?: unknown } | undefined;
  if (!e) return false;
  if (e.name === "TimeoutError" || UNREACHABLE.test(e.message ?? "") || UNREACHABLE.test(e.code ?? "")) return true;
  return e.cause !== undefined && e.cause !== err && isUnreachable(e.cause);
}
