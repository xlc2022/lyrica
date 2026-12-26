import { createHash } from "node:crypto";
import { createAssistantMessageEventStream, type Api, type AssistantMessageEventStream, type Model, type TranscriptContext } from "@earendil-works/pi-ai";
import { estimateTokens, ModelRuntime, type ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { claudePlanProvider, PlanCredentials, planProvider } from "./plans.ts";
import { acceptedSettings, HostRefused, replyFailure, DEFAULT_CONTEXT, replyCap, isPlan, planLimitReset, CloudModelForbidden, isRestricted, NoModel, PlanWaiting, ContextUnknown, modelName, payloadFields, withProgress, type CallContext, type Endpoint, type JobProgress, type Models, type Offering, type Pool, type Resolution, type Task, type GpuWait } from "@lyrica/core";
import { streamSimple as streamAnthropic } from "@earendil-works/pi-ai/api/anthropic-messages";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { streamWithInlineThinking } from "./inline-thinking.ts";
import { capToolCalls, objectTools } from "./tool-stream.ts";
import { markOverflow, sharedStream, shareModel } from "./model-share.ts";
import { reserveFor } from "./context.ts";
import { liveFields } from "./live-call.ts";
import { PLAN_API } from "./claude-plan/convert.ts";
import { claudePlanModels } from "./claude-plan/index.ts";
export type { GpuWait } from "@lyrica/core";

const FREE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

// Local servers (LM Studio, KoboldCpp, llama-server) take `system` and
// `max_tokens`; they don't all know `developer`, `store` or `max_completion_tokens`.
const LOCAL_COMPAT = { supportsDeveloperRole: false, supportsStore: false, supportsReasoningEffort: false, maxTokensField: "max_tokens" } as const;

// A model that thinks gets `reasoning_effort` (OpenAI-compatible endpoints) at the thread's level.
// A host or plain llama-server model with an on/off thinking switch (one level) thinks through the chat template's switch instead.
// A thread's context limit narrows the window it plans by (compaction, the meter, the reply cap).
const windowOf = (m: Offering, limit?: number) => Math.min(m.contextWindow ?? DEFAULT_CONTEXT, limit ?? Infinity);
const replyRoom = (ep: Pick<Endpoint, "kind">, m: Offering, contextWindow: number) => replyCap(contextWindow, { local: ep.kind === "local", ...(m.maxOutput ? { maxOutput: m.maxOutput } : {}) });
/** Keeps a runtime model's window and reply cap on its copy as it is now (a context set by hand, or a load at another one). */
function follow(model: Model<Api>, ep: Pick<Endpoint, "kind">, now: Offering, limit?: number): void {
  const contextWindow = windowOf(now, limit);
  const maxTokens = replyRoom(ep, now, contextWindow);
  if (model.contextWindow !== contextWindow || model.maxTokens !== maxTokens) Object.assign(model, { contextWindow, maxTokens });
}
// A shared local cache keeps room for the reply a request usually gives, not the longest it may.
const SHARE_REPLY = 32_768;

function piModel(ep: Endpoint, m: Offering, limit?: number): ProviderModelConfig {
  const contextWindow = windowOf(m, limit);
  const reasoning = !!m.reasoning?.length;
  // A reply cap too small for the smallest thinking budget and an answer beside it gets no thinking.
  const consoleThinks = ep.api === "claude-console" && !!m.reasoning?.length && replyRoom(ep, m, contextWindow) >= MIN_BUDGET + MIN_ANSWER;
  if (ep.api === "claude-console") return {
    id: m.modelId, name: modelName(m), input: m.vision ? ["text", "image"] : ["text"], cost: FREE, reasoning: consoleThinks,
    contextWindow, maxTokens: replyRoom(ep, m, contextWindow),
    // The conversation lives in Lyrica, not in Anthropic's beta message threads. What the model itself takes
    // comes from Pi's catalogue for that ID: adaptive thinking, native tool changes and strict tools are per model.
    compat: { ...ANTHROPIC_COMPAT.get(m.modelId), supportsMessageThreads: false, ...(m.anthropicAdaptive ? { forceAdaptiveThinking: true } : {}) },
    ...(m.alwaysThinks ? { thinkingLevelMap: { off: null } } : {}),
  };
  const toggle = (ep.api === "host" || !!m.llamaServer) && m.reasoning?.length === 1;
  const compat = ep.api === "host" || toggle ? { ...LOCAL_COMPAT, ...(toggle ? { thinkingFormat: "qwen-chat-template" as const } : { supportsReasoningEffort: reasoning }) }
    : ep.kind === "local" ? { ...LOCAL_COMPAT, supportsReasoningEffort: reasoning } : undefined;
  return {
    id: m.modelId, name: modelName(m), input: m.vision ? ["text", "image"] : ["text"], cost: FREE, reasoning,
    // LM Studio thinks unless asked not to: off is `reasoning_effort: "none"`. So is a host model with efforts and an
    // off (Qwen 4), which the host turns into the template's switch.
    ...((m.lmStudio || (ep.api === "host" && !toggle)) && reasoning && !m.alwaysThinks ? { thinkingLevelMap: { off: "none" } } : {}),
    contextWindow, maxTokens: replyRoom(ep, m, contextWindow),
    ...(compat ? { compat } : {}),
  };
}

/** Tokens Anthropic leaves for the answer when a thinking budget shares the reply's ceiling. */
const MIN_ANSWER = 1024;
/** Anthropic's smallest fixed thinking budget (`budget_tokens`), which must also stay under `max_tokens`. */
const MIN_BUDGET = 1024;

/**
 * A Console request's fixed thinking budget, fitted to its `max_tokens` as sent: that is the reply's real ceiling,
 * after Pi's own cap, the context's room and a copy's Maximum reply length. A budget that can't keep 1,024 tokens
 * and an answer under it goes, and the request asks for no thinking. Adaptive thinking has no budget to fit.
 */
function fitThinkingBudget(params: Record<string, unknown>): Record<string, unknown> {
  const thinking = params.thinking as { type?: string; budget_tokens?: number } | undefined;
  const ceiling = params.max_tokens;
  if (thinking?.type !== "enabled" || typeof ceiling !== "number") return params;
  const budget = Math.min(thinking.budget_tokens ?? MIN_BUDGET, ceiling - MIN_ANSWER);
  if (budget >= MIN_BUDGET) return budget === thinking.budget_tokens ? params : { ...params, thinking: { ...thinking, budget_tokens: budget } };
  const { thinking: _none, ...rest } = params;
  return rest;
}

/** What Pi's own Anthropic catalogue says each of its models takes, for a Console endpoint that serves the same ID. */
const ANTHROPIC_COMPAT = new Map(anthropicProvider().getModels().map((m) => [m.id, m.compat]));

/** A reply can start inside a thought when the template opens `<think>` itself: always, or when its switch is on. */
export function startsMidThought(o: Offering | undefined, level: string | undefined): boolean {
  return !!o?.opensThinking && (!o.reasoning?.length || (!!level && level !== "off"));
}

/**
 * A Pi ModelRuntime holding exactly the endpoints this context may use, and
 * nothing else: none of Pi's built-in providers, no auth.json, no models.json,
 * no environment keys. For a private or local-only context that means no cloud
 * model at all, so Pi's compaction and retries have nothing cloud-based to reach.
 * The runtime is sealed: nothing can register another provider into it.
 */
/** How long a model host's request may take to start its answer: its 15 minutes for the GPU, then the prompt's read. */
export const HOST_ANSWER_MS = 30 * 60_000;

/**
 * A host's fetch whose chat requests are tagged with X-Lyrica-Job, so each waits for the GPU up to 15 minutes
 * (rather than the host's two minutes) and says while it waits what holds it. `onWait` hears the latest waiting
 * request, and null once none waits.
 */
export function waitingFetch(f: typeof fetch, origin: string, onWait: (w: GpuWait | null) => void, every?: number): typeof fetch {
  const waits = new Map<symbol, GpuWait>();
  let last = "null";
  const report = () => {
    const w = [...waits.values()].at(-1) ?? null;
    const key = JSON.stringify(w);
    if (key !== last) { last = key; onWait(w); }
  };
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if ((init?.method ?? "GET").toUpperCase() !== "POST" || !/\/v1\/chat\/completions$/.test(new URL(url).pathname)) return f(input, init);
    const key = Symbol("wait");
    const heard = (p: JobProgress) => {
      if (p.queued) waits.set(key, { ...(p.busyWith ? { busyWith: p.busyWith } : {}), ...(p.loading ? { loading: true as const } : {}) });
      else waits.delete(key);
      report();
    };
    try {
      return await withProgress({ fetch: f, baseUrl: origin }, heard, (tag) => {
        const headers = new Headers(init?.headers);
        for (const [k, v] of Object.entries(tag)) headers.set(k, v);
        return f(input, { ...init, headers });
      }, every);
    } finally {
      // The answer has started (or the request ended): it no longer waits.
      if (waits.delete(key)) report();
    }
  }) as typeof fetch;
}

/**
 * What a runtime for this context would be made of: its endpoints, how each is
 * reached, and what each model can do. An open session's runtime is fixed, so
 * lyricad opens the session again when this has changed. A window alone isn't
 * part of it: that one an open session follows. A digest, since it covers keys.
 */
export function runtimeKey(models: Models, ctx: CallContext): string {
  const seen = models.allowed(ctx).map(({ endpoint: e, offerings }) => [
    e.id, e.name, e.kind, e.api, e.baseUrl, e.addresses, e.fingerprint, isPlan(e.api) ? undefined : e.apiKey,
    offerings.map((o) => ({ ...piModel(e, o), contextWindow: undefined, maxTokens: undefined, opensThinking: o.opensThinking })),
  ]);
  return createHash("sha256").update(JSON.stringify(seen)).digest("base64url");
}

export async function modelRuntimeFor(models: Models, ctx: CallContext, opts: {
  onGpuWait?: (w: GpuWait | null) => void; live?: boolean;
  /** Before each of the Pi session's own requests (including compaction), not calls made directly on its runtime; throwing stops the request. */
  beforeDispatch?: () => void;
  /** Read the thread's LoRA and ablation choices again at each request. */
  threadSettings?: () => Pick<CallContext, "loras" | "ablate">;
} = {}): Promise<ModelRuntime> {
  const allowed = models.allowed(ctx);
  const kinds = new Map(allowed.map(({ endpoint }) => [endpoint.id, endpoint.kind]));
  // A plan's sign-in lives in the user's user.db, where Pi's refresh writes it back. Claude Code keeps a Claude plan's itself.
  const plans = new Set(allowed.filter(({ endpoint }) => isPlan(endpoint.api) && endpoint.api !== "claude").map(({ endpoint }) => endpoint.id));
  const runtime = await ModelRuntime.create({ credentials: new PlanCredentials(models, ctx.userId, plans), modelsPath: null, refreshOnCreate: false });
  // Pi 1.4.0 always loads its built-in catalog. Drop it, so the runtime starts empty.
  const internals = runtime as unknown as { defaultBuiltins: Map<string, unknown>; builtins: Map<string, unknown>; rebuildProviders(): void };
  internals.defaultBuiltins.clear();
  internals.builtins.clear();
  internals.rebuildProviders();

  // Each request carries the offering's saved settings (only those set), and a model host's requests its pinned fetch.
  // With `onGpuWait` (a thread's own turns, not sleep, subagents or watching), a host's chat requests say what they wait for.
  const fetches = new Map(allowed.flatMap(({ endpoint }) => {
    const f = models.fetchFor(endpoint);
    if (!f) return [];
    return [[endpoint.id, opts.onGpuWait ? waitingFetch(f, new URL(endpoint.baseUrl).origin, opts.onGpuWait) : f] as const];
  }));
  const offerings = new Map(allowed.flatMap(({ endpoint, offerings: list }) => list.map((o) => [`${endpoint.id}\u0000${o.modelId}`, { endpoint, offering: o }] as const)));
  type Prepared = { provider: { streamSimple: ModelRuntime["streamSimple"] }; options: { sessionId?: string; signal?: AbortSignal; fetch?: typeof fetch; timeoutMs?: number; identity?: { attribution?: unknown; [k: string]: unknown }; onPayload?: (payload: unknown, model: Model<Api>) => unknown } };
  const r = runtime as unknown as { prepareRequest(model: Model<Api>, options?: object): Promise<Prepared> };
  const prepare = r.prepareRequest.bind(runtime);
  r.prepareRequest = async (model, options) => {
    const prepared = await prepare(model, options);
    // Don't tag Lyrica's requests as Pi's (HTTP-Referer: pi.dev, X-OpenRouter-Title, etc.).
    if (prepared.options.identity?.attribution) prepared.options.identity = { ...prepared.options.identity, attribution: undefined };
    const f = fetches.get(model.provider);
    // Pi gives up when no answer has started in 5 minutes. A host's request may wait 15 for the GPU (loading a very
    // large model) and then read a long prompt before it answers, so it waits longer.
    if (f) Object.assign(prepared.options, { fetch: f, timeoutMs: HOST_ANSWER_MS });
    const found = offerings.get(`${model.provider}\u0000${model.id}`);
    // The window follows the copy as it is now (a context set by hand, or a load at another one), even mid-turn:
    // the session plans by this same model object, so compaction, the meter and the reply cap follow it.
    const now = found && models.offering(ctx.userId, found.offering.id)?.offering;
    if (now) follow(model, found.endpoint, now, ctx.contextLimit);
    if (found) {
      // A DSpark benchmark can take two loads before the one that serves this request.
      if (found.endpoint.api === "host" && (now ?? found.offering).dspark) prepared.options.timeoutMs = 75 * 60_000;
      const { values, ablate: defaultAblation } = models.offeringSettings(ctx.userId, found.offering.id);
      // A thread's own turns ask a server that can say more while it streams to say it (live-call.ts).
      const live = opts.live ? now ?? found.offering : undefined;
      // The thread's own LoRA strengths go to the host copy they were chosen for (only a host's copy has LoRAs to choose),
      // which maps them to llama.cpp's ids (host/API.md).
      const settings = opts.threadSettings?.() ?? ctx;
      const chosen = settings.loras;
      const ablate = defaultAblation === undefined ? undefined : settings.ablate ?? defaultAblation;
      const loras = chosen?.offering === found.offering.id ? chosen.list : undefined;
      if (Object.keys(values).length || live || loras || ablate !== undefined) {
        const before = prepared.options.onPayload;
        const repetition = found.endpoint.kind === "local" && found.endpoint.api !== "host" ? "repeat_penalty" : "repetition_penalty";
        prepared.options.onPayload = async (payload, m) => {
          const params = ((await before?.(payload, m)) ?? payload) as Record<string, unknown>;
          const fields = payloadFields(values, repetition, params, acceptedSettings(found.endpoint));
          if (found.endpoint.api === "claude-console") {
            const { stop, ...rest } = fields;
            return { ...params, ...rest, ...(stop ? { stop_sequences: stop } : {}) };
          }
          return { ...params, ...fields, ...(live ? liveFields(live, params) : {}), ...(loras ? { loras } : {}), ...(ablate !== undefined ? { ablate } : {}) };
        };
      }
    }
    const beforeDispatch = opts.beforeDispatch;
    // Pi sets a session ID on its chat and summary streams. Direct title calls have none.
    if (beforeDispatch && prepared.options.sessionId) {
      const { provider } = prepared;
      return { ...prepared, provider: { ...provider, streamSimple: (...args) => {
        prepared.options.signal?.throwIfAborted();
        beforeDispatch();
        return provider.streamSimple(...args);
      } } };
    }
    return prepared;
  };
  for (const { endpoint, offerings: list } of allowed) {
    if (!list.length) continue;
    if (endpoint.api === "claude") {
      // Claude on the user's plan: each request runs Claude Code in the user's own folders (claude-plan/), its sign-in its own.
      const catalog = new Map(claudePlanModels().map((m) => [m.id, m]));
      runtime.registerProvider(endpoint.id, {
        name: `${endpoint.name} (cloud)`, baseUrl: endpoint.baseUrl, api: PLAN_API,
        models: list.flatMap((o) => {
          const m = catalog.get(o.modelId);
          if (!m) return [];
          const contextWindow = windowOf({ ...o, contextWindow: o.contextWindow ?? m.contextWindow }, ctx.contextLimit);
          return [{ ...m, name: modelName(o), contextWindow, maxTokens: Math.min(m.maxTokens, replyRoom(endpoint, o, contextWindow)) }];
        }),
        streamSimple: claudePlanProvider(ctx.userId, () => models.plainPrompt(ctx.userId, endpoint.id), (message) => models.reportPlanLimit(endpoint.id, planLimitReset(message))),
      });
      // Pi needs a key to call a provider; Claude Code signs in with its own.
      await runtime.setRuntimeApiKey(endpoint.id, "claude-code");
      continue;
    }
    if (isPlan(endpoint.api)) {
      // A reply on the plan's usage limit, from anything on this runtime, makes the router skip the plan until it resets.
      runtime.registerNativeProvider(planProvider({ ...endpoint, api: endpoint.api }, list.map((m) => m.modelId), (message) => models.reportPlanLimit(endpoint.id, planLimitReset(message))));
      continue;
    }
    if (endpoint.api === "claude-console") {
      const fetch = models.claudeConsoleFetch(ctx, endpoint.id);
      // The Anthropic SDK supplies /v1/messages itself, unlike the OpenAI-compatible adapter.
      const baseUrl = new URL(endpoint.baseUrl).origin;
      runtime.registerProvider(endpoint.id, {
        name: `${endpoint.name} (cloud)`, baseUrl, api: "anthropic-messages",
        models: list.map((m) => piModel(endpoint, m, ctx.contextLimit)),
        streamSimple: (model, context, options) => {
          const stop = new AbortController();
          const signal = options?.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal;
          // The budget is fitted last, after every other change to the request (a copy's Maximum reply length among them).
          const before = options?.onPayload;
          const onPayload = async (payload: unknown, m: Model<Api>) => fitThinkingBudget(((await before?.(payload, m)) ?? payload) as Record<string, unknown>);
          return markOverflow(capToolCalls(stopReasons(streamAnthropic({ ...model, baseUrl } as Model<"anthropic-messages">, objectTools(context),
            { ...options, temperature: undefined, apiKey: "claude-console", fetch, signal, onPayload,
              ...(model.reasoning ? {} : { reasoning: undefined }) })), () => stop.abort()));
        },
      });
      // Pi needs a runtime key to resolve the provider. The real key is attached in core's native fetch.
      await runtime.setRuntimeApiKey(endpoint.id, "claude-console");
      continue;
    }
    runtime.registerProvider(endpoint.id, {
      name: `${endpoint.name} (${endpoint.kind})`, baseUrl: endpoint.baseUrl, api: "openai-completions",
      models: list.map((m) => piModel(endpoint, m, ctx.contextLimit)),
      streamSimple: (model, context, options) => {
        // Its own signal, so a runaway reply can stop the request; the caller's still stops it.
        const stop = new AbortController();
        const signal = options?.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal;
        const offering = list.find((m) => m.modelId === model.id);
        const request = (reasoning = options?.reasoning, slot?: number) => markUnservable(model.id, markOverflow(capToolCalls(streamWithInlineThinking(model as Model<"openai-completions">, objectTools(context),
          { ...options, reasoning, signal, ...(slot !== undefined ? { onPayload: inSlot(options?.onPayload, slot) } : {}) }, startsMidThought(offering, reasoning)), () => stop.abort())));
        // Asked not to think, a model whose provider requires it is asked again at medium, or the nearest level it has.
        const must = offering && !options?.reasoning ? models.mandatoryThinking(offering) : undefined;
        const send = (slot?: number) => must ? thinkWhenRequired(request(undefined, slot), () => request(must, slot), () => models.mustThink(offering!.id)) : request(undefined, slot);
        if (endpoint.kind !== "local") return send();
        // A local server's cache is shared by everything it serves at once: wait for room (model-share.ts).
        const need = Math.min(model.contextWindow, requestTokens(context) + Math.min(model.maxTokens, SHARE_REPLY));
        const failed = (reason: "aborted" | "error", message: string) => ({ type: "error" as const, reason, error: {
          role: "assistant" as const, content: [], api: model.api, provider: model.provider, model: model.id,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: reason, errorMessage: message, timestamp: Date.now() } });
        const now = models.offering(ctx.userId, offerings.get(`${endpoint.id}\u0000${model.id}`)?.offering.id ?? "")?.offering;
        // A llama.cpp server is told which slot to use, so another thread's prompt doesn't land on this one's cache.
        // Maya refuses a request that names one, and Strata serves one request at a time.
        const pins = !!now && !now.engine && (now.server === "llama.cpp" || !!now.llamaServer);
        // This session's runtime marks its calls, so its slot can stay warm between them.
        return sharedStream(shareModel(models, `${endpoint.baseUrl}\u0000${model.id}`, need, model.contextWindow, options?.signal, now?.parallel, runtime), (slot) => {
          const reply = send(pins ? slot : undefined);
          // Only a thread's own turns move to the next model.
          return endpoint.api === "host" && opts.live ? retryElsewhere(reply) : reply;
        }, failed);
      },
    });
    // A runtime key is used literally; a key in the provider config would be read as `$ENV` or `!command`.
    await runtime.setRuntimeApiKey(endpoint.id, endpoint.apiKey ?? "none");
  }

  for (const p of runtime.getProviders()) {
    const kind = kinds.get(p.id);
    if (!kind || (isRestricted(ctx) && kind !== "local")) throw new CloudModelForbidden(`the model runtime holds an unexpected provider: ${p.id}`);
  }
  const sealed = () => { throw new Error("Lyrica's model runtime takes no other providers"); };
  Object.assign(runtime, { registerProvider: sealed, registerNativeProvider: sealed, registerVirtualModel: sealed, login: sealed });
  return runtime;
}

/** A request's payload with llama.cpp's `id_slot`, after any other change made to it. */
export function inSlot(before: ((payload: unknown, model: Model<Api>) => unknown) | undefined, slot: number) {
  return async (payload: unknown, model: Model<Api>) => ({ ...((await before?.(payload, model)) ?? payload) as Record<string, unknown>, id_slot: slot });
}

// OpenRouter's words when a model's provider won't run it without thinking.
const MUST_THINK = /reasoning (is mandatory|.{0,40}cannot be disabled)/i;

/**
 * A request sent with thinking off: when the provider refuses it because the
 * model must think, `refused` is told and the request is sent again (`again`).
 */
export function thinkWhenRequired(first: AssistantMessageEventStream, again: () => AssistantMessageEventStream, refused: () => void): AssistantMessageEventStream {
  const out = createAssistantMessageEventStream();
  void (async () => {
    let answered = false;
    try {
      for await (const event of first) {
        if (!answered && event.type === "error" && MUST_THINK.test(event.error.errorMessage ?? "")) {
          refused();
          for await (const e of again()) out.push(e);
          break;
        }
        answered = true;
        out.push(event);
      }
    } finally {
      out.end();
    }
  })();
  return out;
}

// OpenRouter's 404 when the provider it routed to can't run the model (a
// retired deployment, an account it lacks). Pi retries "Provider returned
// error" as a passing fault; this one won't pass within the turn.
const unservable = (message: string) => /\b404\b/.test(message) && /provider returned error/i.test(message);

/**
 * Says plainly that the model's provider can't serve it, in words Pi doesn't
 * retry, instead of OpenRouter's raw 404.
 */
export function markUnservable(modelId: string, source: AssistantMessageEventStream): AssistantMessageEventStream {
  const out = createAssistantMessageEventStream();
  void (async () => {
    try {
      for await (const event of source) {
        const message = event.type === "error" ? event.error.errorMessage ?? "" : "";
        if (event.type === "error" && unservable(message)) {
          const provider = /"provider_name"\s*:\s*"([^"]{1,60})"/.exec(message)?.[1];
          out.push({ ...event, error: { ...event.error, errorMessage: `${provider ?? "The provider"} can't serve ${modelId} right now (OpenRouter answered 404). Pick another model, or try again later.` } });
        } else out.push(event);
      }
    } finally {
      out.end();
    }
  })();
  return out;
}

/**
 * Gives a host's refusal a status that Pi retries, since the retry is what moves a turn to the next model
 * (daemon/src/hosted.ts): Pi doesn't retry a model too big for its GPU (507) or a pairing the host dropped (401).
 */
export function retryElsewhere(source: AssistantMessageEventStream): AssistantMessageEventStream {
  const out = createAssistantMessageEventStream();
  void (async () => {
    try {
      for await (const event of source) {
        const message = event.type === "error" ? event.error.errorMessage ?? "" : "";
        out.push(event.type === "error" && replyFailure(message) instanceof HostRefused
          ? { ...event, error: { ...event.error, errorMessage: message.replace(/^\d{3}/, "503") } }
          : event);
      }
    } finally { out.end(); }
  })();
  return out;
}

/**
 * Pi 1.6 throws on a stop reason it doesn't know. Anthropic documents one more, which its newer models return
 * when the reply filled the window: said in Lyrica's words rather than as Pi's own.
 */
export function stopReasons(source: AssistantMessageEventStream): AssistantMessageEventStream {
  const out = createAssistantMessageEventStream();
  void (async () => {
    try {
      for await (const event of source) {
        const message = event.type === "error" ? event.error.errorMessage ?? "" : "";
        const full = /Unhandled stop reason: model_context_window_exceeded/.exec(message);
        out.push(full && event.type === "error"
          ? { ...event, error: { ...event.error, errorMessage: "This reply filled Claude's context window. Start a new thread, or ask for a shorter answer." } }
          : event);
      }
    } finally { out.end(); }
  })();
  return out;
}

/** About how many tokens a request's transcript takes: Pi's estimate per message, and its tool schemas. */
function requestTokens(context: TranscriptContext): number {
  let n = 0;
  for (const m of context.messages) {
    if (m.role === "system") n += Math.ceil(JSON.stringify(m).length / 4);
    else n += estimateTokens(m as Parameters<typeof estimateTokens>[0]);
  }
  return n;
}

/** The Pi model for a task, resolved through the router. Throws CloudModelForbidden like resolveModel. */
export function piModelFor(runtime: ModelRuntime, models: Models, task: Task, ctx: CallContext, resolution?: Resolution): { ref: { offeringId: string }; model: Model<Api>; resolution: Resolution } {
  const r = resolution ?? models.resolve(task, ctx);
  const model = runtime.getModel(r.endpoint.id, r.offering.modelId);
  if (!model) throw new CloudModelForbidden(`${r.label} is not in this thread's model runtime`);
  return { ref: r.ref, model, resolution: r };
}

/** A turn a model that costs money answered because a free one earlier in its list couldn't: a session entry kept out of the agent's context, shown under the reply. */
export const PAID_FALLBACK = "lyrica-paid-fallback";
/** `cleared`: Pi retried the turn and a model that isn't a paid fallback answered, so the turn has no line. */
export type PaidFallback = { model: string; from: string; reason: string } | { cleared: true };

/**
 * Before a turn: picks the chat model again, passing over any whose machine
 * is away (probed when there is a fallback), switches the session to it,
 * sets the thinking level it can do, and records which model answers and why
 * (and, when a paid model answers in place of a free one, a PAID_FALLBACK entry).
 * With `thinking: false` the session keeps its own level (a subagent role's).
 */
export async function prepareTurn(o: {
  session: AgentSession; runtime: ModelRuntime; models: Models; call: CallContext; pool: Pool; threadId: string; task?: Task; thinking?: boolean;
  /** Pi is retrying within the turn: probe for at most a second (its pause before the retry is two), and rewrite the turn's call record. */
  retry?: boolean;
  /** Only a compaction the person asked for follows: the model is picked, and nothing is compacted here, recorded or shown as a reply's. */
  forCompaction?: boolean;
  /** A hosted turn can discard its prepared route before dispatch. Record it only once accepted. */
  deferRecord?: (record: () => void) => void;
}): Promise<Resolution> {
  const task = o.task ?? "chat";
  const tokens = o.session.getContextUsage()?.tokens ?? undefined;
  // Tools are asked for only when the thread has them, so a model without tools can still chat.
  const tools = o.session.getActiveToolNames().length > 0;
  const live = (need: { tokens?: number }) => o.models.resolveLive(task, o.call, { ...(tools ? { tools } : {}), ...need }, o.retry ? { probeMs: 1000 } : {});
  // A model the conversation outgrew is passed over for one it fits; when none fits, the first takes it compacted (below).
  const r = await live(tokens ? { tokens } : {}).catch((err) => { if (tokens && err instanceof NoModel) return live({}); throw err; });
  // A plan at its usage limit would only refuse again: nothing is sent or recorded, and the turn waits for its reset.
  const limit = o.models.planLimitedUntil(r.endpoint.id);
  if (limit !== undefined && !o.models.planFallingBack(r.endpoint.id)) throw new PlanWaiting(r.endpoint.id, limit);
  // A model LM Studio loaded at another context since the endpoint was read plans by that from this turn.
  if (!o.retry) await o.models.refreshServed(o.call.userId, r.ref.offeringId).catch(() => {});
  const { model } = piModelFor(o.runtime, o.models, task, o.call, r);
  const current = o.session.model;
  const switching = !current || current.provider !== model.provider || current.id !== model.id;
  // The session holds its own copy of the model: both follow the copy as it is now, so compaction plans by it from here.
  const now = o.models.offering(o.call.userId, r.offering.id)?.offering ?? r.offering;
  // A window nothing reports isn't guessed: the turn waits for the user to set it (a plan's own catalogue knows its models').
  if (now.contextWindow === undefined && r.endpoint.api !== "claude" && !isPlan(r.endpoint.api)) {
    throw new ContextUnknown(r.offering.id, modelName(now), o.models.mayChange(o.call.userId, r.endpoint.id));
  }
  for (const m of switching ? [model] : [model, current!]) follow(m, r.endpoint, now, o.call.contextLimit);
  // Pi compacts only after a reply, and a reply on a full window has no room left to ask for it: a conversation over
  // this model's compaction edge (after a switch to a smaller window, or a load at one) compacts before it is sent.
  // First on the model it came from, which holds it whole; else on this one. A retry is mid-turn, so it can't.
  const over = () => { const t = o.session.getContextUsage()?.tokens; return !!t && t > model.contextWindow - reserveFor(model.contextWindow); };
  const compact = () => o.session.compact().then(() => true, () => false);
  let compacted = false;
  // Only on one that costs nothing (local, or free): a model left behind over its price or a plan limit isn't called again.
  const was = current && o.models.endpoint(o.call.userId, current.provider);
  const costless = !!was && (was.kind === "local" || !!o.models.offerings(o.call.userId, was.id).find((x) => x.modelId === current!.id)?.price?.free);
  const mayCompact = !o.retry && !o.forCompaction;
  if (mayCompact && over() && switching && current && costless && current.contextWindow > model.contextWindow) compacted = await compact();
  if (switching) await o.session.setModel(model);
  if (mayCompact && !compacted && over()) await compact();
  let note: string | undefined;
  if (o.thinking !== false) {
    const t = o.models.thinkingFor(r, o.call.thinking, o.call.thinkingUnset);
    o.session.setThinkingLevel(t.level);
    note = t.note;
  }
  if (o.forCompaction) return r;
  const record = () => o.models.recordCall(o.call.userId, { pool: o.pool, threadId: o.threadId, task, resolution: r, ...(note ? { note } : {}) }, { retry: !!o.retry && !o.deferRecord });
  if (o.deferRecord) o.deferRecord(record);
  else record();
  // A model said to be unable to think may think anyway (its server lists no levels): the first reply with thinking clears the note.
  if (note && !r.offering.reasoning?.length) {
    const offeringId = r.offering.id;
    const stop = o.session.subscribe((e) => {
      if (e.type === "agent_end") stop();
      if (e.type !== "message_end" || e.message.role !== "assistant") return;
      if (!e.message.content.some((c) => c.type === "thinking" && c.thinking.trim())) return;
      o.models.sawThinking(o.call.userId, offeringId, { pool: o.pool, threadId: o.threadId, task });
      stop();
    });
  }
  if (r.paidAfter) o.session.sessionManager.appendCustomEntry(PAID_FALLBACK, { model: r.label, from: r.paidAfter.label, reason: r.paidAfter.reason } satisfies PaidFallback);
  else if (o.retry) o.session.sessionManager.appendCustomEntry(PAID_FALLBACK, { cleared: true } satisfies PaidFallback);
  return r;
}
