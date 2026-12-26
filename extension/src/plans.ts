import { isDeepStrictEqual } from "node:util";
import { createAssistantMessageEventStream, InMemoryCredentialStore, type Api, type AssistantMessageEventStream, type ProviderAuthInteraction, type AuthOperationOptions, type Context, type Credential, type CredentialInfo, type CredentialStore, type Model, type Provider, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { xaiProvider } from "@earendil-works/pi-ai/providers/xai";
import { HostRefused, isPlanLimit, Locked } from "@lyrica/core";
import type { ClaudePlanDirs, ClaudeSignedIn, DiscoveredModel, Endpoint, Models, PlanCredential, PlanKind } from "@lyrica/core";
import { claudePlanModels, claudePlanStream, forgetClaudePlanSession, sweepClaudePlanSessions } from "./claude-plan/index.ts";
import { threadSessionId } from "./session.ts";
import { startClaudeSignIn } from "./claude-plan/sign-in.ts";
export { claudeSignOut } from "./claude-plan/sign-in.ts";
import { claudeCodeInstalled, claudeCodeKnownInstalled } from "./claude-plan/sign-in.ts";

/** Whether this server can run the Claude plan: Claude Code runs here (the Agent SDK's copy, or the operator's). */
export function claudePlanInstalled(): Promise<boolean> {
  return claudeCodeInstalled(claudeHome?.executable);
}

/** The same, as last asked, for a synchronous reply: true until asked, and the question is asked again in the background. */
export function claudePlanInstalledNow(): boolean {
  void claudePlanInstalled();
  return claudeCodeKnownInstalled() ?? true;
}
export { claudePlanEvents, onClaudePlanNotice } from "./claude-plan/index.ts";

// Subscription plans (docs/models.md, "Subscription plans"): Pi's sign-in and
// provider for ChatGPT (Sign in with ChatGPT), Codex (the Codex CLI's own
// ChatGPT login, which Pi calls legacy) and Grok (xAI's device code), with
// the sign-in kept in the user's user.db; and Claude, through Claude Code
// itself (claude-plan/), which keeps its own sign-in in the user's folder.

/** A plan Pi signs in to and calls itself. */
type PiPlan = Exclude<PlanKind, "claude">;

/**
 * What a ChatGPT sign-in refuses, as Pi's own check for one omits it: the
 * thinking level as a `configuration_update` input item (it goes in
 * `reasoning.effort` instead), `max_output_tokens` and the prompt cache's
 * retention fields.
 */
const CHATGPT_SIGN_IN = { supportsMidConvoEffort: false, supportsMaxOutputTokens: false, supportsLongCacheRetention: false, supportsExplicitPromptCacheMode: false } as const;

/** Pi's provider for each plan. */
const PROVIDERS: Record<PiPlan, () => Provider> = { chatgpt: openaiProvider, codex: openaiCodexProvider, grok: xaiProvider };
const PLAN_NAMES: Record<PlanKind, string> = { chatgpt: "ChatGPT", codex: "Codex", grok: "Grok", claude: "Claude" };

/** The models a plan offers, as Pi's catalogue lists them (for Claude, as Claude Code serves them on a plan), for discovery. */
export function planCatalog(kind: PlanKind): DiscoveredModel[] {
  if (kind === "claude") {
    return claudePlanModels().map((m) => ({
      modelId: m.id, contextWindow: m.contextWindow, tools: true, vision: m.input.includes("image"), ...(m.maxTokens ? { maxOutput: m.maxTokens } : {}),
      ...(m.reasoning ? { reasoning: ["low", "medium", "high"] as ("low" | "medium" | "high")[] } : {}),
    }));
  }
  return PROVIDERS[kind]().getModels().map((m) => ({
    modelId: m.id, contextWindow: m.contextWindow, tools: true, vision: m.input.includes("image"),
    ...(m.reasoning ? { reasoning: ["low", "medium", "high"] as ("low" | "medium" | "high")[] } : {}),
  }));
}

/**
 * Pi's provider for the plan under its endpoint ID, offering only the plan's
 * listed models, signing in only with the plan. `onLimit` hears every reply
 * that ends on the plan's usage limit, from any thread, subagent or job.
 */
export function planProvider(ep: Endpoint & { api: PiPlan }, modelIds: string[], onLimit?: (message: string) => void): Provider {
  const base = PROVIDERS[ep.api]();
  const wanted = new Set(modelIds);
  // Under the endpoint's ID, Pi no longer sees a ChatGPT sign-in, so the models' compat says what it refuses.
  const models = base.getModels().filter((m) => wanted.has(m.id))
    .map((m) => ({ ...m, provider: ep.id, ...(ep.api === "chatgpt" ? { compat: { ...m.compat, ...CHATGPT_SIGN_IN } } : {}) }) as Model<Api>);
  // A refusal that comes as a stream event (Codex over SSE or a WebSocket) keeps its reset time only in the raw event, so it's read there.
  const call = <O extends { onProviderStreamEvent?: (event: unknown, model: Model<Api>) => unknown }>(run: (o: O | undefined) => AssistantMessageEventStream, options: O | undefined) => {
    if (!onLimit) return run(options);
    const reset: { at?: string } = {};
    const own = options?.onProviderStreamEvent;
    const stream = run({ ...options, onProviderStreamEvent: (event: unknown, model: Model<Api>) => { reset.at ??= resetIn(event); return own?.(event, model); } } as O);
    return limits(stream, (message) => onLimit(reset.at ? `${message} ${reset.at}` : message));
  };
  return {
    ...base, id: ep.id, name: `${ep.name} (cloud)`, auth: { oauth: base.auth.oauth! },
    stream: (model, context, options) => call((o) => base.stream(model, context, o), options),
    streamSimple: (model, context, options) => call((o) => base.streamSimple(model, context, o), options),
    getModels: () => models, getAllModels: () => models, filterModels: undefined, filterAllModels: undefined, refreshModels: undefined,
  };
}

/** A raw provider event's reset time, as planLimitReset reads it (`resets_at=<seconds>` or `resets_in_seconds=<n>`), from an error event only. */
function resetIn(event: unknown): string | undefined {
  const e = event as { type?: unknown; error?: Record<string, unknown>; response?: { error?: Record<string, unknown> } } | null;
  if (!e || (e.type !== "error" && e.type !== "response.failed")) return undefined;
  for (const o of [e as Record<string, unknown>, e.error, e.response?.error]) {
    if (typeof o?.resets_at === "number") return `resets_at=${Math.round(o.resets_at)}`;
    if (typeof o?.resets_in_seconds === "number") return `resets_in_seconds=${Math.round(o.resets_in_seconds)}`;
  }
  return undefined;
}

/** Where lyricad keeps each user's Claude plan (Workspace.claudePlanDirs), and the Claude Code program it runs. Set once at start. */
let claudeHome: { dirs: (userId: string) => ClaudePlanDirs; executable?: string } | undefined;
export function useClaudePlanHome(dirs: (userId: string) => ClaudePlanDirs, executable?: string): void {
  claudeHome = { dirs, ...(executable ? { executable } : {}) };
}

/** The Claude plan's folders for a user, and the program; throws while their home isn't mounted. */
export function claudePlanHome(userId: string): { dirs: ClaudePlanDirs; executable?: string } {
  if (!claudeHome) throw new Error("this server has no Claude plan support set up");
  return { dirs: claudeHome.dirs(userId), ...(claudeHome.executable ? { executable: claudeHome.executable } : {}) };
}

/** Forgets forgotten threads' Claude plan sessions, while the user's home is mounted; nothing when it isn't, or the server has no Claude plan support. */
export function forgetClaudePlanThreads(userId: string, pool: string, threadIds: string[]): void {
  if (!claudeHome || !threadIds.length) return;
  let dirs: ClaudePlanDirs;
  try { dirs = claudeHome.dirs(userId); } catch { return; }
  for (const id of threadIds) forgetClaudePlanSession(dirs, threadSessionId(userId, pool, id));
}

/**
 * Forgets the Claude plan sessions of every thread not in `live` (pool → thread ids), as the
 * nightly sweep does for threads forgotten while the home was locked. 0 when the home isn't
 * mounted or the server has no Claude plan support.
 */
export function sweepClaudePlanThreads(userId: string, live: Record<string, string[]>): number {
  if (!claudeHome) return 0;
  let dirs: ClaudePlanDirs;
  try { dirs = claudeHome.dirs(userId); } catch { return 0; }
  return sweepClaudePlanSessions(dirs, Object.entries(live).flatMap(([pool, ids]) => ids.map((id) => threadSessionId(userId, pool, id))));
}

/**
 * The stream for a user's Claude plan endpoint (docs/models.md, "Claude on the user's plan"): each
 * request runs Claude Code in the user's own folders, found at the call, so a locked home makes the
 * model unavailable rather than the runtime. `onLimit` hears a reply that ends on the plan's usage limit.
 */
export function claudePlanProvider(userId: string, plain: () => boolean, onLimit?: (message: string) => void) {
  return (model: Model<Api>, context: Context, options?: SimpleStreamOptions): AssistantMessageEventStream => {
    let stream: AssistantMessageEventStream;
    try {
      const home = claudePlanHome(userId);
      stream = claudePlanStream({ ...home, plain })(model, context, options);
    } catch (e) {
      stream = createAssistantMessageEventStream();
      const message = e instanceof Locked ? "Claude isn't available while the home workspace is locked." : (e as Error).message;
      queueMicrotask(() => {
        stream.push({ type: "error", reason: "error", error: {
          role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id, stopReason: "error", errorMessage: message, timestamp: Date.now(),
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } });
        stream.end();
      });
    }
    return onLimit ? limits(stream, onLimit) : stream;
  };
}

/** Passes a stream through, telling `onLimit` when it ends on a usage limit. */
function limits(source: AssistantMessageEventStream, onLimit: (message: string) => void): AssistantMessageEventStream {
  const out = createAssistantMessageEventStream();
  void (async () => {
    try {
      for await (const event of source) {
        if (event.type === "error" && isPlanLimit(event.error.errorMessage)) onLimit(event.error.errorMessage!);
        out.push(event);
      }
    } finally {
      out.end();
    }
  })();
  return out;
}

/** OpenAI or xAI refused the refresh token: the sign-in is over, not just unreachable. */
const refused = (e: unknown) => /token (request|refresh) failed \((HTTP )?(400|401)\)/.test(e instanceof Error ? e.message : String(e));

/**
 * A provider's error as the agent and the interface see it: an HTTP refusal is one
 * fixed line with its status, since the provider's own text may echo what it
 * was sent; anything else keeps its first line.
 */
export function planError(e: unknown, kind: PlanKind | undefined, what: string): Error {
  const m = e instanceof Error ? e.message : String(e);
  const status = /\((\d{3})\)|HTTP (\d{3})/.exec(m);
  const who = kind ? PLAN_NAMES[kind] : "The provider";
  return new Error(status ? `${who} refused the ${what} (HTTP ${status[1] ?? status[2]}).` : m.split("\n")[0]!.slice(0, 200));
}

/** One refresh at a time per plan, across every runtime in this process. */
const chains = new Map<string, Promise<unknown>>();
function serially<T>(key: string, task: () => Promise<T>): Promise<T> {
  const run = (chains.get(key) ?? Promise.resolve()).catch(() => {}).then(task);
  const tail = run.catch(() => {});
  chains.set(key, tail);
  void tail.then(() => { if (chains.get(key) === tail) chains.delete(key); });
  return run;
}

/**
 * Pi's credential store for one user's runtime: a plan's sign-in is read from
 * and written back to their user.db, so Pi's refresh survives a restart;
 * everything else stays in memory, as before. A refresh OpenAI refuses signs
 * the plan out, and the router skips it until it signs in again.
 */
export class PlanCredentials implements CredentialStore {
  private readonly memory = new InMemoryCredentialStore();
  constructor(private readonly models: Models, private readonly userId: string, private readonly plans: ReadonlySet<string>) {}

  private stored(id: string): Credential | undefined {
    const c = this.models.planCredential(this.userId, id);
    return c && { ...c, type: "oauth" };
  }

  async read(id: string, options?: AuthOperationOptions): Promise<Credential | undefined> {
    return this.plans.has(id) ? this.stored(id) : this.memory.read(id, options);
  }

  async list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
    const plans = [...this.plans].filter((id) => this.stored(id)).map((providerId) => ({ providerId, type: "oauth" as const }));
    return [...plans, ...await this.memory.list(options)];
  }

  modify(id: string, fn: (current: Credential | undefined) => Promise<Credential | undefined>, options?: AuthOperationOptions): Promise<Credential | undefined> {
    if (!this.plans.has(id)) return this.memory.modify(id, fn, options);
    return serially(`${this.userId}\u0000${id}`, async () => {
      const current = this.stored(id);
      // A sign-in made or ended while this one was renewed wins.
      const unchanged = () => isDeepStrictEqual(this.stored(id), current);
      let next: Credential | undefined;
      try {
        next = await fn(current);
      } catch (e) {
        if (refused(e) && unchanged()) this.models.setPlanCredential(this.userId, id, null);
        throw planError(e, this.models.endpoint(this.userId, id)?.api as PlanKind | undefined, "sign-in refresh");
      }
      if (next && next !== current) {
        if (next.type !== "oauth") throw new Error("a plan signs in with its provider, not an API key");
        if (!unchanged()) return this.stored(id);
        this.models.setPlanCredential(this.userId, id, next as PlanCredential);
      }
      return next ?? current;
    });
  }

  async delete(id: string, options?: AuthOperationOptions): Promise<void> {
    if (!this.plans.has(id)) return this.memory.delete(id, options);
    await serially(`${this.userId}\u0000${id}`, async () => this.models.setPlanCredential(this.userId, id, null));
  }
}


/**
 * A sign-in under way. ChatGPT and Codex: open `url`, approve, and hand `finish` the
 * address the browser was sent to. Grok: open `url`, enter `code` if asked,
 * approve, and call `finish`, which waits for xAI to confirm.
 */
export interface PlanSignIn {
  url: string;
  code?: string;
  /** ChatGPT and Codex: the address the browser was sent to. Claude: the code claude.ai showed. Grok: nothing. */
  finish(redirectUrl?: string): Promise<PlanCredential | ClaudeSignedIn>;
  cancel(): void;
}

/**
 * Starts a plan's sign-in for a headless server. ChatGPT and Codex: Pi listens
 * on 127.0.0.1:1455 for OpenAI's redirect, which only a browser on this
 * machine reaches; from any other device the person copies the address the
 * browser couldn't open, and `finish` hands it to Pi, which checks it and
 * exchanges the code. Codex is asked for its browser login, the Codex CLI's
 * default, since its device code works only once the user has turned it on
 * in ChatGPT's settings. Grok: xAI's device code, which Pi polls for until it's approved
 * or expires. Nothing here is logged.
 */
export async function startPlanSignIn(kind: PlanKind, installationId: string, userId?: string): Promise<PlanSignIn> {
  if (kind === "claude") {
    if (!userId) throw new Error("a Claude sign-in runs in a user's own folder");
    const signIn = await startClaudeSignIn(claudePlanHome(userId).dirs, claudeHome?.executable);
    return {
      url: signIn.url,
      async finish(code) {
        const { email } = await signIn.finish(code ?? "");
        return { claude: true, ...(email ? { email } : {}) };
      },
      cancel: () => signIn.cancel(),
    };
  }
  const abort = new AbortController();
  let pasted!: (value: string) => void;
  const paste = new Promise<string>((resolve) => { pasted = resolve; });
  let shown!: (v: { url: string; code?: string }) => void;
  const show = new Promise<{ url: string; code?: string }>((resolve) => { shown = resolve; });
  const interaction: ProviderAuthInteraction = {
    signal: abort.signal,
    notify: (e) => {
      if (e.type === "auth_url") shown({ url: e.url });
      if (e.type === "device_code") shown({ url: e.verificationUri, code: e.userCode });
    },
    prompt: async (p) => {
      // Codex asks which of its logins: the browser one, like ChatGPT's.
      if (p.type === "select" && kind === "codex" && p.options.some((o) => o.id === "browser")) return "browser";
      if (p.type !== "manual_code") throw new Error("the sign-in asked for something Lyrica doesn't answer");
      // Pi waits on this prompt and the callback server; an abort has to settle it, or the listener on 1455 is never closed.
      return Promise.race([paste, new Promise<never>((_, reject) => { abort.signal.addEventListener("abort", () => reject(new Error("sign-in cancelled")), { once: true }); })]);
    },
  };
  const login = PROVIDERS[kind]().auth.oauth!.login(interaction, { getDeviceId: () => installationId, agentName: "Lyrica" })
    .catch((e: unknown) => {
      // Pi's ChatGPT listener holds 127.0.0.1:1455 for one sign-in at a time on this server.
      if (/Port \d+ is in use/.test(e instanceof Error ? e.message : "")) throw new Error("Another sign-in is under way on this server. Try again in a few minutes.");
      throw planError(e, kind, "sign-in");
    });
  login.catch(() => {});
  const first = await Promise.race([show, login.then(() => { throw new Error("the sign-in gave no address to open"); })]);
  return {
    ...first,
    async finish(redirectUrl) {
      if (kind !== "grok") pasted((redirectUrl ?? "").trim());
      const { type: _t, ...credential } = await login as Credential & PlanCredential;
      return credential as PlanCredential;
    },
    cancel: () => abort.abort(),
  };
}
