/**
 * A plan's usage limit, as the provider reports it: it resets after hours,
 * not seconds. Only the provider's own codes count, or its own line for one
 * on a 429 or a stream's error, never any text that mentions a usage limit:
 * a refusal's body can echo what it was sent, and a false limit holds every
 * thread on the plan until its reset.
 *
 * A refusal that comes as a stream's `error` event loses its code on the way:
 * the OpenAI SDK throws only its message (Pi keeps none of the rest), and Pi
 * puts "Codex error: " before a Codex stream's. So OpenAI's own sentence for
 * the Subscription Sharing limit counts, at the message's start.
 */
export function isPlanLimit(message: string | undefined): boolean {
  const text = message ?? "";
  if (/subscription_sharing_\w*usage_limit_exceeded|\busage_limit_reached\b/i.test(text)) return true;
  const status = /\berror \((\d{3})\)|^(\d{3})\b/i.exec(text);
  if (status && (status[1] ?? status[2]) !== "429") return false;
  return /\bhit your (\w+ )?usage limit|^(error code \w+: |codex error: )?(the )?(usage limit (has been |was )?(reached|exceeded)|chatgpt user has reached their subscription sharing usage limit\b)/i.test(text);
}
/** How long a plan that reached its limit is skipped when it doesn't say when it resets: an hour, doubled each time it's still limited at the guess, up to six. */
const PLAN_LIMIT_MS = 60 * 60_000;
const PLAN_LIMIT_MAX_MS = 6 * PLAN_LIMIT_MS;
/** A refusal this soon after a guessed reset means the guess was early. */
const PLAN_LIMIT_AGAIN_MS = 15 * 60_000;
/** When a plan's limit resets, from its error (OpenAI's `resets_at` or `resets_in_seconds`, or Pi's "Try again in ~N min."); undefined when it doesn't say. */
export function planLimitReset(message: string | undefined, now = Date.now()): number | undefined {
  const text = message ?? "";
  const at = /"?resets_at"?\s*[:=]\s*(\d{9,})/.exec(text);
  if (at) return Number(at[1]) * 1000;
  const after = /"?resets_in_seconds"?\s*[:=]\s*(\d+)/.exec(text);
  if (after) return now + Number(after[1]) * 1000;
  const minutes = /try again in ~?(\d+)\s*min/i.exec(text);
  return minutes ? now + Number(minutes[1]) * 60_000 : undefined;
}

/**
 * Plans at their usage limit, in memory only: when each resets, the guessed
 * waits for plans that don't say, and which ones the user chose to fall back
 * from. Models answers for it (reportPlanLimit and the rest delegate here).
 */
export class PlanLimits {
  /** Plans that reached their usage limit, until when they're skipped. */
  private readonly limited = new Map<string, number>();
  /** The last guessed wait for a plan that didn't say when it resets, and when that guess ran out. */
  private readonly guessed = new Map<string, { ms: number; until: number }>();
  /** Limited plans the user chose to fall back from until they reset. */
  private readonly fallingBack = new Set<string>();

  /**
   * A plan answered that its usage limit is reached, until it resets
   * (`until`, or an hour). The router still picks it for every task: a model
   * set to a plan is set so for a reason, so its callers wait for the reset
   * rather than falling back, unless the user chooses to (`fallBackFromLimit`).
   * True when it wasn't already known, so the owner is told once.
   */
  reportPlanLimit(endpointId: string, until?: number): boolean {
    const known = this.planLimitedUntil(endpointId) !== undefined;
    if (!known) this.fallingBack.delete(endpointId);
    const now = Date.now();
    if (until && until > now) {
      this.guessed.delete(endpointId);
      this.limited.set(endpointId, until);
      return !known;
    }
    // No reset given: still limited right after the last guess ran out waits twice as long, so waiting threads don't retry every hour.
    const last = this.guessed.get(endpointId);
    const ms = known ? last?.ms ?? PLAN_LIMIT_MS
      : last && now - last.until < PLAN_LIMIT_AGAIN_MS ? Math.min(PLAN_LIMIT_MAX_MS, last.ms * 2) : PLAN_LIMIT_MS;
    const at = known ? this.limited.get(endpointId)! : now + ms;
    this.guessed.set(endpointId, { ms, until: at });
    this.limited.set(endpointId, at);
    return !known;
  }

  /**
   * The user chose to fall back from a limited plan: until it resets, the
   * router skips it, as for a machine that is away. False when it isn't
   * limited now.
   */
  fallBackFromLimit(endpointId: string): boolean {
    if (this.planLimitedUntil(endpointId) === undefined) return false;
    this.fallingBack.add(endpointId);
    return true;
  }

  /** Whether the router skips a limited plan for the user's choice, until it resets. */
  planFallingBack(endpointId: string): boolean {
    if (this.planLimitedUntil(endpointId) !== undefined) return this.fallingBack.has(endpointId);
    this.fallingBack.delete(endpointId);
    return false;
  }

  /** When a plan that reached its usage limit resets, while it is limited. */
  planLimitedUntil(endpointId: string): number | undefined {
    const until = this.limited.get(endpointId);
    return until !== undefined && until > Date.now() ? until : undefined;
  }

  /** Clears a plan's limit at once: a later refusal starts from an hour again. False when it wasn't limited now. */
  clear(endpointId: string): boolean {
    const limited = this.planLimitedUntil(endpointId) !== undefined;
    this.limited.delete(endpointId);
    this.guessed.delete(endpointId);
    this.fallingBack.delete(endpointId);
    return limited;
  }
}
