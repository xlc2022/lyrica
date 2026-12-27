import { type AppliedLora, CLOUD_IMAGE_PROVIDERS, type GeneratedImage, imageAt, type ImageInput, type ImageRequest, PLAN_IMAGE_MODEL, type Sampling, setsJob, validateImageRequest } from "./images.ts";
import { type GeneratedVideo, upscaleVideoAt, validateVideoRequest, validateVideoUpscale, videoAt, type VideoRequest, type VideoUpscaleRequest } from "./videos.ts";
import { type LoraAsk, loraFiles, loraName } from "./loras.ts";
import type { JobProgress } from "./progress.ts";
import { type CallContext, type ModelRef, type Task, TASK_NAMES } from "../types/index.ts";
import type { Users } from "../users.ts";
import { hostOrigin, HostRefused } from "./host.ts";
import { isList } from "./refs.ts";
import type { Named } from "./match.ts";
import { letterAt, type Lettered, type LetterLine, type PictureKind, readAt, type ReadLine } from "./koharu.ts";
import { cantRun, CloudModelForbidden, isUnreachable, NoModel, Offline } from "./errors.ts";
import { creates, createTask, type Endpoint, GONE_DAYS, HEALTH_MS, imageTask, isRestricted, knownPaid, labelOf, modelName, type Need, type Offering, originalLabel, OWN_LIST_ONLY, PROBE_MS, type Resolution, type ResolveOptions, STALE_DAYS } from "./catalog.ts";
import { ModelStore } from "./store.ts";
import type { Models } from "./index.ts";

/** What the router reads and records through Models: its catalog, host checks and health. Models passes these in, so they stay private there. */
export interface RouterModels {
  endpoints: Models["endpoints"];
  offerings: Models["offerings"];
  fetchFor: Models["fetchFor"];
  freeOnly: Models["freeOnly"];
  planFallingBack: Models["planFallingBack"];
  reportDown: Models["reportDown"];
  reportUp: Models["reportUp"];
  answers: Models["answers"];
  columnName: Models["columnName"];
  presetRow: Models["presetRow"];
  readColumn: Models["readColumn"];
  rediscover: Models["rediscover"];
  seen: Models["seen"];
  /** Endpoint ID → whether it answered lately; Models and the router both record it. */
  health: Models["health"];
  isLocalOnly: Models["isLocalOnly"];
  codexImages(): Models["codexImages"];
}

/**
 * The router: which model answers a task for a context (presets, the two
 * columns, a thread's list, health and fallbacks), and the calls that go
 * through it (images, video, reading and lettering pictures). Models answers
 * for it: its methods of the same names delegate here.
 */
export class ModelRouter {
  /** Models whose host answered but couldn't run them (`model_unavailable`, `too_big`), skipped for HEALTH_MS without marking the host down. */
  private readonly modelDown = new Map<string, number>();

  constructor(private readonly store: ModelStore, private readonly users: Users, private readonly models: RouterModels) {}

  /** The saved conversation route, without health, capability checks or probes. */
  conversationRoute(ctx: CallContext): string {
    const listed = this.listFor("chat", ctx);
    return JSON.stringify([isRestricted(ctx), ctx.fallback, this.models.freeOnly(ctx.userId), listed?.source, listed?.list]);
  }

  /** The model for a task, as `resolve` chooses it. */
  resolveModel(task: Task, ctx: CallContext, need: Need = {}): { offeringId: string } {
    return this.resolve(task, ctx, need).ref;
  }

  /**
   * The model for a task: the first usable one in the thread's list for it,
   * else its preset's, else its column's (private when restricted, general
   * otherwise), following `same` one level. A task with neither uses the
   * chat list, except embeddings and images.
   *
   * A removed model counts as not there. A model is skipped when it is gone,
   * its endpoint is stale or known to be down, or it can't handle the call
   * (tools, context window, images). A general preset mixes freely, each
   * model marked; in a private or local-only context a cloud model throws
   * CloudModelForbidden. With Fallback off (`ctx.fallback === false`) only
   * the list's first entry can answer, and nothing after it is tried. With Free models only on, a model whose price
   * is known and isn't free is skipped.
   */
  resolve(task: Task, ctx: CallContext, need: Need = {}, opts: ResolveOptions = {}): Resolution {
    const c = this.store.catalog(ctx.userId);
    const restricted = isRestricted(ctx);
    const listed = this.listFor(task, ctx, c);
    if (!listed && !need.first?.length && !need.after?.length) throw new NoModel(`no model is set for ${TASK_NAMES[task]} in ${this.models.columnName(ctx)}`);
    const found = { source: "column" as const, profile: "Custom", ...listed, list: [...(need.first ?? []).map((offeringId) => ({ offeringId })), ...need.only ? [] : [...listed?.list ?? [], ...(need.after ?? []).map((offeringId) => ({ offeringId }))]] };
    const cut = ctx.fallback === false && found.list.length > 1;
    const seen = new Set<string>();
    const unique = (cut ? found.list.slice(0, 1) : found.list).map((ref) => ref.offeringId).filter((id) => !seen.has(id) && !!seen.add(id));
    const skipped: { label: string; reason: string }[] = [];
    const passedOver: { label: string; reason: string }[] = [];
    const freeOnly = this.models.freeOnly(ctx.userId);
    let away = false;
    let free: { label: string; reason: string } | undefined;
    for (let i = 0; i < unique.length; i++) {
      const id = unique[i]!;
      const o = c.offerings.get(id);
      const named = !!need.first?.includes(id);
      if (!o) {
        const off = c.disabled.get(id);
        skipped.push(off ? { label: labelOf(c.endpoints.get(off.endpointId)!, off), reason: `it is switched off in ${c.endpoints.get(off.endpointId)!.name}'s list` } : { label: id, reason: "it no longer exists" });
        if (named) passedOver.push(skipped.at(-1)!);
        continue;
      }
      const ep = c.endpoints.get(o.endpointId)!;
      const label = labelOf(ep, o);
      if (restricted && ep.kind !== "local") throw new CloudModelForbidden(`${label} is a cloud model, and only local models are allowed here`);
      // Unfit first: a model that couldn't take the call even with its machine up doesn't make the task offline.
      // A model asked for by name answers whatever the tier.
      const unfit = this.unfit(task, o, ep, named ? { ...need, imageTier: undefined } : need);
      const paid = knownPaid(ep, o);
      const why = unfit ?? (freeOnly && paid ? "it costs money, and Free models only is on" : undefined);
      const reason = why ?? this.away(ep, opts, o);
      if (reason) {
        skipped.push({ label, reason });
        // Passing over a model for the LoRAs a call names is a fallback the agent reports, like one for its machine.
        if (!unfit || named || unfit === this.loraUnfit(o, need)) passedOver.push({ label, reason });
        if (!why) away = true;
        if (!free && (ep.kind === "local" || o.price?.free)) free = { label, reason };
        continue;
      }
      const paidAfter = free && paid ? { paidAfter: free } : {};
      return { ref: { offeringId: o.id }, endpoint: ep, offering: o, label, profile: found.profile, source: found.source, skipped, passedOver, remaining: unique.length - i - 1, ...paidAfter };
    }
    // Something would answer once its machine is back: offline, not unset.
    if (away) throw new Offline(task, skipped);
    const reasons = skipped.map((s) => `${s.label}: ${s.reason}`).join("; ");
    throw new NoModel(`no model for ${TASK_NAMES[task]} can answer now${reasons ? ` (${reasons})` : ""}${cut ? ", and Fallback is off" : ""}`);
  }

  /**
   * Like `resolve`, but first probes a chosen endpoint whose health isn't
   * known lately, when there is a later model to fall back to (or always, with
   * `probeLast`), so a machine that is off is passed over before the call
   * rather than after. When the health cache says every machine is away, it
   * asks them again, once, in order, so one that has just come back answers.
   * Throws Offline when none does. `exceptModels`: models this call has tried already.
   */
  async resolveLive(task: Task, ctx: CallContext, need: Need = {}, opts: { probeMs?: number; probeLast?: boolean; exceptModels?: ReadonlySet<string> } = {}): Promise<Resolution> {
    const ms = opts.probeMs ?? PROBE_MS;
    let revived = false;
    for (;;) {
      let r: Resolution;
      try {
        r = this.resolve(task, ctx, need, { exceptModels: opts.exceptModels });
      } catch (err) {
        if (!(err instanceof Offline) || revived) throw err;
        revived = true;
        if (!(await this.revive(task, ctx, need, ms, opts.exceptModels))) throw err;
        continue;
      }
      const h = this.models.health.get(r.endpoint.id);
      if ((!r.remaining && !opts.probeLast) || (h && Date.now() - h.at < HEALTH_MS)) return r;
      // Only whether it answers, never the address check: a slow resolver mustn't hold up a turn.
      const up = (await this.models.answers(ctx.userId, r.endpoint, ms)) === "up";
      this.models.seen(r.endpoint, up, ctx.userId);
      if (up) return r;
    }
  }

  /** Asks the task's machines that the health cache calls down, in order, until one answers. */
  private async revive(task: Task, ctx: CallContext, need: Need, ms: number, tried?: ReadonlySet<string>): Promise<boolean> {
    const except = new Set<string>();
    // A model its own host couldn't run says nothing about the machines: it is no reason to ask one.
    const exceptModels = new Set([...tried ?? [], ...[...this.modelDown].filter(([, at]) => Date.now() - at < HEALTH_MS).map(([id]) => id)]);
    for (;;) {
      let r: Resolution;
      try {
        r = this.resolve(task, ctx, need, { evenIfDown: true, except, exceptModels });
      } catch {
        return false;
      }
      except.add(r.endpoint.id);
      const up = (await this.models.answers(ctx.userId, r.endpoint, ms)) === "up";
      this.models.seen(r.endpoint, up, ctx.userId);
      if (up) return true;
    }
  }

  /**
   * One call, on the task's models in turn: a model whose machine can't be
   * reached or is away (`isUnreachable`) is marked down and the next one
   * tries; so does one too big for its machine's GPU. Each model is tried once, however long the call takes. Any other failure is the call's own and is thrown as is. When none
   * answers, throws Offline naming every model tried. The call records itself.
   * `ctx` may be older than the thread's local-only switch, so that is read again before each cloud model (`stillAllowed`).
   */
  async callWithFallback<T>(task: Task, ctx: CallContext, need: Need, call: (r: Resolution) => Promise<T>, opts: { probeMs?: number } = {}): Promise<T> {
    const tried: { label: string; reason: string }[] = [];
    const used = new Set<string>();
    for (;;) {
      let r: Resolution;
      try {
        r = await this.resolveLive(task, ctx, need, { ...opts, exceptModels: used });
      } catch (err) {
        if (err instanceof Offline && tried.length) throw new Offline(task, [...tried, ...err.tried.filter((t) => !tried.some((x) => x.label === t.label))]);
        throw err;
      }
      used.add(r.offering.id);
      // What a call failed on is said once, with why it failed, ahead of what this resolve skipped.
      const fresh = <T extends { label: string }>(l: T[]) => l.filter((x) => !tried.some((t) => t.label === x.label));
      if (tried.length) r = { ...r, skipped: [...tried, ...fresh(r.skipped)], passedOver: [...tried, ...fresh(r.passedOver ?? [])] };
      this.stillAllowed(ctx, r.endpoint);
      try {
        const out = await call(r);
        this.models.reportUp(ctx.userId, r.endpoint.id);
        return out;
      } catch (err) {
        if (!this.passOver(r.endpoint.id, r.offering.id, err)) throw err;
        // A model too big for its machine's GPU never fits there.
        if (cantRun(err) && err.code === "too_big") {
          tried.push({ label: r.label, reason: "it's too big for that machine's GPU, so retrying won't help" });
          continue;
        }
        // A host that answered says why in plain words, never with the prompt (host/API.md, errors).
        tried.push({ label: r.label, reason: cantRun(err) ? `its host said: ${err.message.replace(/\.$/, "")}` : "it couldn't be reached" });
      }
    }
  }

  /** Refuses a cloud endpoint once the context's thread is local-only, whatever it was when the context was read. */
  private stillAllowed(ctx: CallContext, ep: Endpoint): void {
    if (ep.kind !== "local" && ctx.threadId && this.models.isLocalOnly(ctx.userId, ctx.threadId)) throw new CloudModelForbidden("This thread uses local models only.");
  }

  /**
   * Whether another model should answer after a call failed with `err`. If so, what failed is skipped for HEALTH_MS:
   * the machine, or only the model when its host answered but couldn't run it, so the host stays up for its others.
   */
  passOver(endpointId: string, offeringId: string, err: unknown): boolean {
    if (cantRun(err)) this.modelDown.set(offeringId, Date.now());
    else if (isUnreachable(err)) this.models.reportDown(endpointId);
    else return false;
    return true;
  }

  /** The next eligible image model on a different endpoint, without probing or sending. */
  nextImageModel(ctx: CallContext, action: "create" | "edit" | "upscale", need: Need, afterEndpoint: string): Resolution | undefined {
    const task = imageTask(action, need.imageTier);
    const catalog = this.store.catalog(ctx.userId), listed = this.listFor(task, ctx, catalog);
    if (!listed && !need.first?.length && !need.after?.length) return undefined;
    const found = { source: "column" as const, profile: "Custom", ...listed, list: [...(need.first ?? []).map((offeringId) => ({ offeringId })), ...need.only ? [] : [...listed?.list ?? [], ...(need.after ?? []).map((offeringId) => ({ offeringId }))]] };
    const list = ctx.fallback === false ? found.list.slice(0, 1) : found.list;
    const ids = list.map((ref) => ref.offeringId);
    const freeOnly = this.models.freeOnly(ctx.userId);
    let passed = false;
    for (const raw of ids) {
      const id = this.store.follow(raw), offering = id ? catalog.offerings.get(id) : undefined;
      if (!offering) continue;
      const endpoint = catalog.endpoints.get(offering.endpointId);
      if (!endpoint) continue;
      if (endpoint.id === afterEndpoint) { passed = true; continue; }
      if (!passed || isRestricted(ctx) && endpoint.kind !== "local") continue;
      if (freeOnly && knownPaid(endpoint, offering)) continue;
      if (this.unfit(task, offering, endpoint, need) || this.away(endpoint, {}, offering)) continue;
      return { ref: { offeringId: offering.id }, endpoint, offering, label: labelOf(endpoint, offering),
        profile: found.profile, source: found.source, skipped: [], remaining: 0 };
    }
    return undefined;
  }

  /**
   * A signed-in ChatGPT plan that has no image model yet (it was added
   * before plans had one) is discovered, which reads no network for a plan
   * and moves its image lists over. The Models page and every image call do this.
   */
  async planImages(userId: string): Promise<void> {
    const actor = this.users.get(userId);
    if (!actor) return;
    for (const e of this.models.endpoints(userId)) {
      if (e.api === "chatgpt" && !e.signedOut && !this.models.offerings(userId, e.id).some((o) => o.modelId === PLAN_IMAGE_MODEL)) await this.models.rediscover(actor, e.id);
    }
  }

  /**
   * The image models a name asks for, for one call: those whose name is it, ignoring
   * case, spaces and punctuation, or when none is, those whose name contains it
   * ("Krea2" finds "Krea 2 Turbo"), that can do the action, in the list's order and
   * then the rest. An exact name never widens to its variants: "Qwen-Image 2.1" is
   * the base model, not "Qwen-Image 2.1 Turbo". A local-only or private context
   * matches local models only. `names`: the models on the context's image lists that
   * can do the action (`imageModels`), for the error the agent reads when it matches none:
   * a model off the lists is used only when asked for by name. `unable`: why a model
   * with exactly that name can't do the action, when none of its copies can.
   */
  namedImageModels(ctx: CallContext, action: "create" | "edit" | "translate" | "upscale", name: string): { ids: string[]; names: string[]; unable?: string } {
    const task = `image.${action}` as Task, c = this.store.catalog(ctx.userId);
    const flat = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
    const order = (this.listFor(task, ctx, c)?.list ?? []).map((r) => r.offeringId);
    const reachable = [...c.offerings.values()].flatMap((o) => {
      const ep = c.endpoints.get(o.endpointId);
      return ep && !(isRestricted(ctx) && ep.kind !== "local") ? [{ o, ep }] : [];
    });
    const able = reachable.filter(({ o, ep }) => !this.unfit(task, o, ep, {})).map(({ o }) => o)
      .sort((a, b) => (order.indexOf(a.id) + 1 || Infinity) - (order.indexOf(b.id) + 1 || Infinity));
    const names = () => this.imageModels(ctx).filter((m) => m.actions.includes(action)).map((m) => m.name);
    const want = flat(name);
    if (!want) return { ids: [], names: names() };
    const exact = reachable.filter(({ o }) => flat(modelName(o)) === want);
    if (exact.length) {
      const ids = able.filter((o) => flat(modelName(o)) === want).map((o) => o.id);
      if (ids.length) return { ids, names: names() };
      return { ids, names: names(), unable: this.unfit(task, exact[0]!.o, exact[0]!.ep, {}) };
    }
    return { ids: able.filter((o) => flat(modelName(o)).includes(want)).map((o) => o.id), names: names() };
  }

  /**
   * The models on a local host a name asks for ("mystria"), for one call, so a recipe on several hosts runs on the one
   * they chose. The host's name matches as a model's does, an exact match winning over a partial one. With `named`
   * (models asked for by name), those on the host, in their order; without, the models on the tasks' lists
   * that are on the host and can do a task, in list order: a model off the lists answers only when asked
   * for by name. `hosts`: those it matched; `known`: every host with a model for the tasks, for the error the agent reads.
   */
  modelsOnHost(ctx: CallContext, tasks: readonly Task[], host: string, named?: readonly string[]): { ids: string[]; hosts: string[]; known: string[] } {
    const c = this.store.catalog(ctx.userId);
    const flat = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
    const fits = (o: Offering, ep: Endpoint) => ep.kind === "local" && tasks.some((t) => !this.unfit(t, o, ep, {}));
    const offerings = [...c.offerings.values()];
    const eps = [...c.endpoints.values()].filter((ep) => offerings.some((o) => o.endpointId === ep.id && fits(o, ep)));
    const want = flat(host), exact = eps.filter((ep) => flat(ep.name) === want);
    const on = exact.length ? exact : want ? eps.filter((ep) => flat(ep.name).includes(want)) : [];
    const ids = new Set(on.map((ep) => ep.id));
    const onHost = (id: string | undefined) => { const o = id ? c.offerings.get(id) : undefined; return !!o && ids.has(o.endpointId) && fits(o, c.endpoints.get(o.endpointId)!); };
    const listed = tasks.flatMap((t) => (this.listFor(t, ctx, c)?.list ?? []).map((r) => this.store.follow(r.offeringId)));
    const found = (named ?? listed).filter((id): id is string => onHost(id));
    return { ids: [...new Set(found)], hosts: on.map((ep) => ep.name), known: eps.map((ep) => ep.name) };
  }

  /**
   * The models on the context's Images lists (create, edit and upscale) that can do
   * their list's task, by name in list order: what each does here and, for create and edit, how many
   * reference images it takes (0: none; unknown when its host doesn't say) and the local hosts it is on. For the
   * image tool's description, so the agent names only models and hosts that exist; no model is called.
   */
  imageModels(ctx: CallContext): { name: string; actions: ("create" | "edit" | "translate" | "upscale")[]; references?: number; hosts: string[] }[] {
    const c = this.store.catalog(ctx.userId), out = new Map<string, { name: string; actions: ("create" | "edit" | "translate" | "upscale")[]; references?: number; hosts: string[] }>();
    for (const [action, task] of [["create", "image.fast"], ["create", "image.create"], ["edit", "image.edit"], ["translate", "image.translate"], ["upscale", "image.upscale"]] as const) {
      for (const ref of this.listFor(task, ctx, c)?.list ?? []) {
        const id = this.store.follow(ref.offeringId), o = id ? c.offerings.get(id) : undefined, ep = o && c.endpoints.get(o.endpointId);
        if (!o || !ep || (isRestricted(ctx) && ep.kind !== "local") || this.unfit(task, o, ep, {})) continue;
        const name = modelName(o), m = out.get(name) ?? { name, actions: [], hosts: [] };
        if (!m.actions.includes(action)) m.actions.push(action);
        if (ep.kind === "local" && !m.hosts.includes(ep.name)) m.hosts.push(ep.name);
        if (action === "create" || action === "edit") {
          const takes = ep.kind === "cloud" ? (CLOUD_IMAGE_PROVIDERS[ep.api]?.references ? undefined : 0) : o.references;
          if (takes !== undefined) m.references = Math.max(m.references ?? 0, takes);
        }
        out.set(name, m);
      }
    }
    return [...out.values()];
  }

  /**
   * The local image models (host recipes) that can make, edit or upscale here but are on none of the
   * context's Images lists, by name: for the image tool's description, so the agent knows a name they ask
   * for ("Qwen-Image 2.1 Max Realism") is a model, though one off the lists answers only when named.
   */
  unlistedImageModels(ctx: CallContext): string[] {
    const c = this.store.catalog(ctx.userId), listed = new Set(this.imageModels(ctx).map((m) => m.name)), out = new Set<string>();
    for (const o of c.offerings.values()) {
      const ep = c.endpoints.get(o.endpointId), name = modelName(o);
      if (!o.recipe || ep?.kind !== "local" || listed.has(name)) continue;
      if ((["image.create", "image.edit", "image.translate", "image.upscale"] as const).some((t) => !this.unfit(t, o, ep, {}))) out.add(name);
    }
    return [...out].sort();
  }

  /**
   * For a create with reference images: the local models on the context's Edit list that also create
   * and take that many references, to try after the Create list's models, which may take none. A cloud
   * model there isn't added: one off the Create list answers a create only when asked for by name.
   */
  private referenceModels(ctx: CallContext, refs: number, task: Task): string[] {
    const c = this.store.catalog(ctx.userId);
    return (this.listFor("image.edit", ctx, c)?.list ?? []).map((r) => r.offeringId).filter((raw) => {
      const id = this.store.follow(raw), o = id ? c.offerings.get(id) : undefined, ep = o && c.endpoints.get(o.endpointId);
      return !!o && ep?.kind === "local" && (o.references ?? 0) >= refs && !this.unfit(task, o, ep, {});
    });
  }

  /**
   * The models that take every LoRA a call names (`loraFiles`), local only and able to do the task, in the
   * task's list order and then the rest: tried first for that call, so a LoRA in the library finds a model
   * that takes it even when the list's first doesn't. `names`: every LoRA a model there takes, for the error
   * the agent reads when one isn't found, and for the tool's description.
   */
  loraModels(ctx: CallContext, task: "image.fast" | "image.create" | "image.edit" | "video", asks: readonly LoraAsk[]): { ids: string[]; names: string[] } {
    const c = this.store.catalog(ctx.userId);
    const order = (this.listFor(task, ctx, c)?.list ?? []).map((r) => r.offeringId);
    const able = [...c.offerings.values()].filter((o) => {
      const ep = c.endpoints.get(o.endpointId);
      return ep && ep.kind === "local" && o.loras?.length && !this.unfit(task, o, ep, {});
    }).sort((a, b) => (order.indexOf(a.id) + 1 || Infinity) - (order.indexOf(b.id) + 1 || Infinity));
    const ids = asks.length ? able.filter((o) => !loraFiles(asks, o.loras!).missing.length).map((o) => o.id) : [];
    return { ids, names: [...new Set(able.flatMap((o) => o.loras!.map(loraName)))].sort() };
  }

  /** Images stay in memory; the caller stores results and records the call. */
  /** `onProgress`: how far a model host's job has got (cloud models report none). */
  /** `first`: models asked for by name (`namedImageModels`), tried before the list. */
  /** `loras`: those a host job applied, when its answer names them. */
  async image(ctx: CallContext, request: ImageRequest, opts: { signal?: AbortSignal; beforeSend?: (resolution: Resolution) => Promise<void>; onProgress?: (p: JobProgress) => void; first?: string[] } = {}): Promise<{ images: GeneratedImage[]; resolution: Resolution; sampling?: Sampling; loras?: AppliedLora[]; unused?: string[]; stopped?: string; stopCode?: string }> {
    validateImageRequest(request);
    await this.planImages(ctx.userId);
    const refs = request.action === "upscale" ? 0 : request.references?.length ?? 0;
    const asks = request.action === "upscale" ? [] : request.loras ?? [];
    const need: Need = { ...request.action === "create" ? { imageTier: request.tier } : request.action === "edit" ? { imageMask: !!request.mask } : {},
      ...(refs ? { imageReferences: refs } : {}), ...(asks.length ? { loras: asks.map((a) => a.name) } : {}) };
    // Settings for this job: only a model host takes them, so a cloud model is passed over rather than ignoring them.
    if (request.action !== "upscale" && setsJob(request)) need.sampling = true;
    if (opts.first?.length) need.first = opts.first;
    // A create with references may find no Create model that takes them; an Edit model that also creates can.
    const task: Task = request.action === "create" ? createTask(request.tier) : `image.${request.action}`;
    if (request.action === "create" && refs) { const after = this.referenceModels(ctx, refs, task); if (after.length) need.after = after; }
    return this.callWithFallback(task, ctx, need, async (r) => {
      opts.signal?.throwIfAborted();
      await opts.beforeSend?.(r);
      opts.signal?.throwIfAborted();
      const ep = r.endpoint;
      // ChatGPT Images is made by the user's own Codex, not over the plan's sign-in, which OpenAI refuses for images.
      const images = this.models.codexImages();
      // Its calls wait for each other, so the thread is checked again as each image's turn comes.
      const codex = ep.api === "chatgpt" && images ? (q: ImageRequest, signal?: AbortSignal) => images(ctx.userId, q, signal, () => this.stillAllowed(ctx, ep)) : undefined;
      const made = await imageAt({ fetch: this.models.fetchFor(ep) ?? fetch, baseUrl: ep.api === "host" ? hostOrigin(ep.addresses![0]!) : ep.baseUrl,
        host: ep.api === "host", api: ep.api, modelId: r.offering.modelId, apiKey: ep.api === "chatgpt" ? undefined : ep.apiKey, codex,
        ...(asks.length ? { loras: loraFiles(asks, r.offering.loras ?? []).loras } : {}) }, request, opts.signal, opts.onProgress);
      return { ...made, resolution: r };
    });
  }

  /**
   * Reads the text in a picture with the first translation pipeline on the Image translation list (a model host's
   * Headless Koharu): the lines in reading order, and the scan the host keeps for `letterImage`. Lyrica translates the
   * lines itself; the host never sees a translation it didn't letter, and nothing is sent to any other model. A
   * picture other than a comic (`as: "picture"`) comes back with each line's crop and no text: the caller reads them.
   */
  async readImage(ctx: CallContext, request: { image: ImageInput; as: PictureKind }, opts: { signal?: AbortSignal; beforeSend?: (resolution: Resolution) => Promise<void>; first?: string[] } = {}): Promise<{ scan: string; lines: ReadLine[]; resolution: Resolution }> {
    return this.callWithFallback("image.translate", ctx, { ...(opts.first?.length ? { first: opts.first } : {}) }, async (r) => {
      opts.signal?.throwIfAborted();
      await opts.beforeSend?.(r);
      opts.signal?.throwIfAborted();
      const read = await readAt(this.koharuTarget(r), request.image, request.as, opts.signal);
      return { ...read, resolution: r };
    });
  }

  /**
   * Letters the agent's translations into a picture `readImage` read: only the pipeline that holds the scan can, so no other
   * model stands in. A host that no longer holds it (restarted, or 15 minutes passed) refuses, and the picture is read again.
   */
  async letterImage(ctx: CallContext, request: { offeringId: string; scan: string; language: string; lines: LetterLine[] }, opts: { signal?: AbortSignal; beforeSend?: (resolution: Resolution) => Promise<void> } = {}): Promise<{ image: GeneratedImage; lettered: Lettered[]; resolution: Resolution }> {
    return this.callWithFallback("image.translate", ctx, { first: [request.offeringId], only: true }, async (r) => {
      opts.signal?.throwIfAborted();
      await opts.beforeSend?.(r);
      opts.signal?.throwIfAborted();
      const { lettered, ...image } = await letterAt(this.koharuTarget(r), request.scan, request.language, request.lines, opts.signal);
      return { image, lettered, resolution: r };
    });
  }

  private koharuTarget(r: Resolution) {
    const ep = r.endpoint;
    if (ep.api !== "host") throw new HostRefused("invalid", "only a model host runs Headless Koharu");
    return { fetch: this.models.fetchFor(ep) ?? fetch, baseUrl: hostOrigin(ep.addresses![0]!) };
  }

  /**
   * Whether the context's Videos list holds a model that can make a clip of any kind (from a prompt, a first frame, a
   * driving clip or a clip to edit), its host answering now or not: the image tool offers its clip actions by it
   * (principle 8), so a host that is away for a while doesn't change the agent's tools.
   */
  hasVideoModel(ctx: CallContext): boolean {
    const c = this.store.catalog(ctx.userId);
    return (this.listFor("video", ctx, c)?.list ?? []).some((ref) => {
      const id = this.store.follow(ref.offeringId), o = id ? c.offerings.get(id) : undefined, ep = o && c.endpoints.get(o.endpointId);
      return !!o && !!ep && !this.unfit("video", o, ep, {});
    });
  }

  /**
   * The first model on the context's Videos list that could make a clip now, for the image tool's description:
   * its name, its longest video, whether it extends clips and whether it renders sound. No model is called.
   */
  firstVideoModel(ctx: CallContext): { name: string; longestSeconds?: number; extend: boolean; sound: boolean } | undefined {
    const c = this.store.catalog(ctx.userId);
    for (const ref of this.listFor("video", ctx, c)?.list ?? []) {
      const id = this.store.follow(ref.offeringId), o = id ? c.offerings.get(id) : undefined, ep = o && c.endpoints.get(o.endpointId);
      if (!o || !ep || this.unfit("video", o, ep, { animate: false }) || this.away(ep, {}, o)) continue;
      return { name: modelName(o), ...(o.longestSeconds ? { longestSeconds: o.longestSeconds } : {}), extend: !!o.extend, sound: !!o.sound };
    }
    return undefined;
  }

  /**
   * One clip from the context's Videos list, in memory; the caller stores it and records the call.
   * Local models only: a cloud video model is never resolved, whatever the list holds.
   */
  /** `first`: models tried before the list (`loraModels`). */
  async video(ctx: CallContext, request: VideoRequest, opts: { signal?: AbortSignal; beforeSend?: (resolution: Resolution) => Promise<void>; onProgress?: (p: JobProgress) => void; first?: string[] } = {}): Promise<{ video: GeneratedVideo; resolution: Resolution }> {
    validateVideoRequest(request);
    const asks = request.loras ?? [];
    const need: Need = { ...request.extend ? { extend: true } : request.source ? { videoEdit: true } : request.drive ? { motion: true } : { animate: !!request.image },
      ...(asks.length ? { loras: asks.map((a) => a.name) } : {}), ...(opts.first?.length ? { first: opts.first } : {}) };
    // Extending, the duration is what's added, whatever the clip's length.
    if (request.duration !== undefined && !request.extend && !request.drive && !request.source) need.seconds = request.duration;
    return this.callWithFallback("video", ctx, need, async (r) => {
      opts.signal?.throwIfAborted();
      await opts.beforeSend?.(r);
      opts.signal?.throwIfAborted();
      const ep = r.endpoint;
      const video = await videoAt({ fetch: this.models.fetchFor(ep) ?? fetch, baseUrl: hostOrigin(ep.addresses![0]!), modelId: r.offering.modelId,
        ...(asks.length ? { loras: loraFiles(asks, r.offering.loras ?? []).loras } : {}) }, request, opts.signal, opts.onProgress);
      return { video, resolution: r };
    });
  }

  /**
   * A whole clip upscaled by the context's Image upscaling list, in memory; only a host recipe that upscales clips
   * takes it (`upscalesClips`), so no cloud model is resolved. The caller stores it and records the call.
   */
  async upscaleVideo(ctx: CallContext, request: VideoUpscaleRequest, opts: { signal?: AbortSignal; beforeSend?: (resolution: Resolution) => Promise<void>; onProgress?: (p: JobProgress) => void; first?: string[] } = {}): Promise<{ video: GeneratedVideo; resolution: Resolution }> {
    validateVideoUpscale(request);
    return this.callWithFallback("image.upscale", ctx, { clip: true, ...(opts.first?.length ? { first: opts.first } : {}) }, async (r) => {
      opts.signal?.throwIfAborted();
      await opts.beforeSend?.(r);
      opts.signal?.throwIfAborted();
      const ep = r.endpoint;
      const video = await upscaleVideoAt({ fetch: this.models.fetchFor(ep) ?? fetch, baseUrl: hostOrigin(ep.addresses![0]!), modelId: r.offering.modelId }, request, opts.signal, opts.onProgress);
      return { video, resolution: r };
    });
  }

  /**
   * The chat models a context may use, by label, for the agent to name: listed, and not image, speech or embedding models.
   * `paid` when its price is known and isn't free.
   */
  /** `claudePlan`: on the user's Claude plan (docs/models.md, "Claude on the user's plan"), which a step naming Claude picks. */
  textModels(ctx: CallContext): (Named & { local: boolean; vision: boolean; paid: boolean; claudePlan?: true })[] {
    return this.allowed(ctx).flatMap(({ endpoint, offerings }) => offerings
      .filter((o) => o.status === "listed" && o.tools !== false && !o.embedding && !o.rerank && !o.image && !o.transcribe && !o.speak && !o.recipe && !o.translates)
      .map((o) => ({ id: o.id, label: labelOf(endpoint, o), ...(o.displayName ? { originalLabel: originalLabel(endpoint, o) } : {}), local: endpoint.kind === "local", vision: !!o.vision, paid: knownPaid(endpoint, o), ...(endpoint.api === "claude" ? { claudePlan: true as const } : {}) })));
  }

  /** Every endpoint and model a context may use. For a restricted context, local endpoints only. */
  allowed(ctx: CallContext): { endpoint: Endpoint; offerings: Offering[] }[] {
    const c = this.store.catalog(ctx.userId);
    return [...c.endpoints.values()]
      .filter((e) => !isRestricted(ctx) || e.kind === "local")
      .map((endpoint) => ({ endpoint, offerings: [...c.offerings.values()].filter((o) => o.endpointId === endpoint.id) }));
  }

  /**
   * The list that decides a task, after `same` and the chat fallback, with
   * tombstoned entries dropped: the thread's own list, else its preset's,
   * else its column's. A restricted context ignores a general preset and
   * reads the Private column. `profile` names the preset the list came
   * from, or "Custom" for a column's own table.
   */
  listFor(task: Task, ctx: CallContext, c = this.store.catalog(ctx.userId)): { list: ModelRef[]; source: "thread" | "preset" | "column"; profile: string } | undefined {
    const restricted = isRestricted(ctx);
    const column = restricted ? "private" : "general";
    return this.store.withUser(ctx.userId, (db) => {
      const col = this.models.readColumn(db, column);
      const chosen = ctx.preset ? this.models.presetRow(db, ctx.preset) : undefined;
      const honored = chosen && (!restricted || chosen.scope === "private") ? chosen : undefined;
      const columnPreset = col.preset && (!restricted || col.preset.scope === "private") ? col.preset : null;
      const table = honored?.entries ?? columnPreset?.entries ?? col.entries;
      const profile = honored?.name ?? columnPreset?.name ?? "Custom";
      const live = (list: ModelRef[] | undefined) => list?.flatMap((r): ModelRef[] => {
        const id = this.store.follow(r.offeringId);
        return id ? [{ offeringId: id }] : [];
      });
      const of = (t: Task, threadOverride = true): { list: ModelRef[]; source: "thread" | "preset" | "column"; profile: string } | undefined => {
        const own = threadOverride ? live(ctx.overrides?.[t]) : undefined;
        if (own?.length) return { list: own, source: "thread", profile };
        let e = table[t];
        if (e && !isList(e)) e = table[e.same];
        const listed = live(isList(e) ? e : undefined);
        return listed?.length ? { list: listed, source: honored ? "preset" : "column", profile } : undefined;
      };
      // Fast images with no list of its own goes down the column's Quality images list, where a quality-only model is passed by (unfit);
      // not a thread's own Quality images pick, which replaces the whole list and may hold quality models only.
      return of(task) ?? (task === "image.fast" ? of("image.create", false) : OWN_LIST_ONLY.includes(task) ? undefined : of("chat"));
    });
  }

  /**
   * The context Dictation runs in: as given when it has a Dictation list
   * (the thread's or its column's); otherwise made local-only, so the
   * Private column's list answers and every cloud model is skipped. A cloud model hears a voice only when it was picked.
   */
  dictationContext(ctx: CallContext): CallContext {
    return isRestricted(ctx) || this.listFor("speech.transcribe", ctx) ? ctx : { ...ctx, localOnly: true };
  }

  /** Why a model's machine is away now, if it is: stale, or down in the health cache. */
  private away(ep: Endpoint, opts: ResolveOptions, o: Offering): string | undefined {
    if (ep.stale) return `${ep.name} hasn't answered for ${STALE_DAYS} days`;
    if (ep.signedOut) return `${ep.name} is signed out`;
    if (ep.pausedAt) return `${ep.name} is paused`;
    if (this.models.planFallingBack(ep.id)) return `${ep.name} has reached its plan's limit`;
    const m = this.modelDown.get(o.id);
    if (opts.exceptModels?.has(o.id) || (!opts.evenIfDown && m !== undefined && Date.now() - m < HEALTH_MS)) return `${ep.name} couldn't run it`;
    if (opts.except?.has(ep.id)) return `${ep.name} is down`;
    const h = this.models.health.get(ep.id);
    if (!opts.evenIfDown && h && !h.up && Date.now() - h.at < HEALTH_MS) return `${ep.name} is down`;
    return undefined;
  }

  /** Why a model can't take this call now, if it can't. */
  private unfit(task: Task, o: Offering, ep: Endpoint, need: Need): string | undefined {
    if (o.status === "gone") return `it has been missing from ${ep.name} for ${GONE_DAYS} days`;
    if (ep.api === "claude-console" && (task === "embedding" || task === "rerank" || task.startsWith("speech."))) return "Claude Console only answers with text";
    if (creates(task) && !o.image) return "it doesn't make images";
    // Only a model host makes clips, and only one whose recipe does what the call needs.
    if (task === "video" && ep.api !== "host") return "only a model host makes videos";
    if (task === "video" && !o.video && !o.animate && !o.motion && !o.videoEdit) return "it doesn't make videos";
    // A call says what kind of clip it makes; a need without one (the thread drawer's Videos row) takes any video recipe.
    if (task === "video" && need.extend) { if (!o.extend) return "it doesn't extend clips"; }
    else if (task === "video" && need.videoEdit) { if (!o.videoEdit) return "it doesn't edit clips"; }
    else if (task === "video" && need.motion && !o.motion) return "it doesn't move an image as a clip does";
    else if (task === "video" && !need.motion && need.animate !== undefined && (need.animate ? !o.animate : !o.video)) return need.animate ? "it doesn't animate images" : "it doesn't make videos from a prompt";
    if (task === "video" && need.seconds !== undefined && o.longestSeconds && need.seconds > o.longestSeconds) return `it makes videos of at most ${o.longestSeconds} s`;
    if (task === "vision" && !o.vision) return "it can't see images";
    // Cloud adapters constrain their tasks; local endpoints keep capability-based routing.
    if (task.startsWith("image.") && ep.kind === "cloud") {
      const provider = CLOUD_IMAGE_PROVIDERS[ep.api];
      if (!provider || task === "image.upscale" || task === "image.translate" || (creates(task) && !provider.create) || (task === "image.edit" && !provider.edit)) return "this endpoint has no image provider for the task";
      if (task === "image.edit" && need.imageMask && !provider.mask) return "this image provider does not accept masks";
      if (need.imageReferences && !provider.references) return "this image provider does not take reference images";
    }
    // A job's own settings: only a model host takes them, whatever kind its endpoint is.
    if (task.startsWith("image.") && need.sampling && ep.api !== "host") return "this image provider does not take steps, CFG, a seed or other sampling settings";
    if (creates(task) && need.imageTier
      && o.useFor && o.useFor !== "both" && o.useFor !== need.imageTier) return `it is for ${o.useFor} images`;
    if (task === "image.upscale" && !o.upscale) return "it doesn't upscale images";
    if (task === "image.upscale" && need.clip && !o.upscalesClips) return "it doesn't upscale clips";
    if (task === "image.edit" && !o.edit) return "it doesn't edit images";
    // Only a translation pipeline on a model host is tried: a picture's text stays on the operator's machines.
    if (task === "image.translate" && (!o.translates || ep.api !== "host")) return "it isn't a translation pipeline";
    // A host recipe whose template takes no mask; one listed before hosts said so is tried.
    if (task === "image.edit" && need.imageMask && o.mask === false) return "it doesn't take a mask";
    // A host recipe takes as many reference images as its template; one listed before hosts said so is tried.
    if (need.imageReferences && o.references !== undefined && o.references < need.imageReferences)
      return o.references ? `it takes at most ${o.references} reference images` : "it doesn't take reference images";
    const lora = this.loraUnfit(o, need);
    if (lora) return lora;
    if (task === "rerank" && !o.rerank) return "it isn't a reranker";
    if (task === "speech.transcribe" && !o.transcribe) return "it doesn't transcribe speech";
    if (task === "speech.speak" && !o.speak?.voices.length) return "it doesn't speak";
    if (need.tools && o.tools === false) return "it can't use tools";
    if (need.tokens && o.contextWindow && o.contextWindow < need.tokens) return `its context window (${o.contextWindow} tokens) is smaller than the conversation`;
    return undefined;
  }

  /** Why a model can't take the LoRAs a call names, if it can't: only a host recipe takes LoRAs, and only those on its host that fit it. */
  private loraUnfit(o: Offering, need: Need): string | undefined {
    if (!need.loras?.length) return undefined;
    if (!o.loras?.length) return "it takes no LoRAs";
    const { missing } = loraFiles(need.loras.map((name) => ({ name, strength: 1 })), o.loras);
    return missing.length ? `it has no LoRA called ${missing.map((n) => `"${n}"`).join(" or ")}` : undefined;
  }

  /**
   * Checks a list before it is saved: every entry exists; `kind` local takes
   * local models only; image and speech tasks
   * take models that can do the job. A switched-off model that the `stored` list already held is dropped: an
   * administrator may have switched it off, and it mustn't stop the user's edit. One that would leave the list empty
   * is what the user chose, so it is refused, unless the whole table is only `carried` along.
   */
  checkList(userId: string, list: ModelRef[], opts: { kind?: "local"; task: Task; stored?: ModelRef[]; carried?: boolean }): ModelRef[] {
    const c = this.store.catalog(userId);
    const out: ModelRef[] = [];
    let off: string | undefined;
    const fits = (o: Offering) => (opts.task === "vision" ? !!o.vision : opts.task === "rerank" ? !!o.rerank : creates(opts.task) ? !!o.image : opts.task === "image.edit" ? !!o.edit : opts.task === "image.translate" ? !!o.translates : opts.task === "image.upscale" ? !!o.upscale
      : opts.task === "video" ? !!(o.video || o.animate || o.motion || o.videoEdit) : opts.task === "speech.transcribe" ? !!o.transcribe : opts.task === "speech.speak" ? !!o.speak?.voices.length : true);
    for (const ref of list) {
      const id = ref && typeof ref === "object" ? ref.offeringId : undefined;
      if (!id || typeof id !== "string") throw new NoModel("a list holds models");
      if (out.some((r) => r.offeringId === id)) continue;
      const o = c.offerings.get(id);
      if (!o && c.disabled.has(id) && opts.stored?.some((r) => r.offeringId === id)) { off = id; continue; }
      if (!o) throw new NoModel(`no model ${id}`);
      const ep = c.endpoints.get(o.endpointId)!;
      if (opts.kind === "local" && ep.kind !== "local") throw new CloudModelForbidden(`${labelOf(ep, o)} is a cloud model, and only local models are allowed here`);
      if (!fits(o)) throw new Error(`${labelOf(ep, o)} can't do ${opts.task}`);
      out.push({ offeringId: o.id });
    }
    if (off && !out.length && !opts.carried) throw new NoModel(`no model ${off}`);
    return out;
  }

  check(userId: string, ref: ModelRef, localOnly: boolean): void {
    this.checkList(userId, [ref], { kind: localOnly ? "local" : undefined, task: "chat" });
  }
}
