export { companionKind, ggufCompanions, GGUF_SHARD } from "./companions.ts";
import { PLAN_IMAGE, PLAN_IMAGE_MODEL, type ImageInput, type ImageRequest, type GeneratedImage, type Sampling, type AppliedLora } from "./images.ts";
export { CLOUD_IMAGE_PROVIDERS, COLOR_MATCH, ImagesCut, JOB_SETTINGS, MAX_IMAGE_COUNT, MAX_SEED, MAX_UPSCALE_SEED, PLAN_IMAGE_MODEL, ratioSize, type JobSettings, type ImageRequest, type GeneratedImage, type ImageInput, type Sampling, type AppliedLora } from "./images.ts";
import type { GeneratedVideo, VideoRequest, VideoUpscaleRequest } from "./videos.ts";
import type { LoraAsk } from "./loras.ts";
export { isMp4, LONGEST_VIDEO_SECONDS, type GeneratedVideo, type VideoRequest, type VideoUpscaleRequest } from "./videos.ts";
export { loraFiles, loraName, matchLora, MAX_LORAS, type LoraAsk } from "./loras.ts";
export { type JobProgress, type JobStage, withProgress } from "./progress.ts";
import type { JobProgress } from "./progress.ts";
export { CODEX_DISABLED, codexImage, codexSignedIn, codexSignIn, codexSignOut, type CodexBox, type CodexSignIn } from "./codex.ts";
import { randomUUID } from "node:crypto";
import type { Keyring } from "../keyring.ts";
import { checkLoras, DEFAULT_THINKING, TASK_NAMES, TASKS, THINKING_LEVELS, type CallContext, type ThreadLoras, type Column, type ModelRef, type Pool, type PresetScope, type Task, type ThinkingLevel } from "../types/index.ts";

const ABLATE_KEY = "thread.ablate.";
import { selfName } from "../persona.ts";
import { Forbidden, type User, type Users, type UserDb } from "../users.ts";
import { discoverModels, llamaServerModel, type LlamaServerModel, modelDefaults, lmStudioLoad, lmStudioModel, lmStudioModels, probeUrl, type DiscoveredModel, type ModelDefaults, type ModelIdentity } from "./http.ts";
import { hostError, hostFetch, HostRefused, hostOrigin, listIn, lyricaIdentity, pair } from "./host.ts";
import { baseName } from "./identity.ts";
import { copyIdentity } from "./library.ts";
import { acceptedSettings, ANSWER_SETTINGS, checkSettings, DEFAULT_CONTEXT, type AnswerSettings, type SettingSource } from "./settings.ts";
import { checkClaudeConsoleKey, CLAUDE_CONSOLE_URL, claudeMessagesFetch, discoverClaudeConsole, probeClaudeConsole } from "./claude-console.ts";
// The endpoint's key is read here, so a key this release cannot send is refused before any request goes out.
import { collectRefs, isList, LORAS_KEY, type Entry, type Use } from "./refs.ts";
import type { Named } from "./match.ts";
import { addNotice, NOTICE } from "./schema.ts";
import { MAX_CLIP_BYTES, MAX_CLIP_SECONDS, MAX_SPEAK_CHARS, speakAt, transcribeAt, wavSeconds, type SpeechTarget } from "./speech.ts";
import { embedAt, queryText } from "./embed.ts";
import { rerankAt } from "./rerank.ts";
import type { LetterLine, Lettered, PictureKind, ReadLine } from "./koharu.ts";
import type { ColumnState, Hub, Profiles, Preset } from "../types/index.ts";
export type { ColumnState, Hub, Voice, Profiles, Preset } from "../types/index.ts";

export type SpeechTask = "speech.transcribe" | "speech.speak";

export { addressesOutside, discoverModels, inOwnNetwork, openRouterPrice, openRouterReasoning, probeUrl, type DiscoveredModel, type ModelDefaults, type ModelIdentity, type ModelPrice } from "./http.ts";
export { baseName } from "./identity.ts";
export { acceptedSettings, ANSWER_SETTINGS, payloadFields, replyCap, DEFAULT_CONTEXT, type AnswerSettings, type SettingSource } from "./settings.ts";
export { EndpointRefused, fingerprint, HostIdentityChanged, HostRefused, hostOrigin, normaliseCode, PairingFailed, pairingProofs } from "./host.ts";
export { tailnetSocket, useTailnetProxy } from "./tailnet.ts";
export { type Entry, type Use } from "./refs.ts";
export { claudeAlias, claudePlanModel, isClaudeModel, matchModel, meansClaude, namedOutright, sameModelName, singledOut, unmatched, type ClaudeAlias, type Match, type Named } from "./match.ts";
export { MAX_CLIP_BYTES, MAX_CLIP_SECONDS, MAX_SPEAK_CHARS, pcmSeconds, SPEECH_CONTENT_TYPE, SPEECH_FORMAT, wavData, wavSeconds } from "./speech.ts";
export { EMBED_BATCH, queryText, type EmbedTarget } from "./embed.ts";
export { RERANK_BATCH } from "./rerank.ts";
export { LINE_SIZES, MAX_LETTER_CHARS, MAX_READ_LINES, PICTURE_KINDS, type LetterLine, type Lettered, type LineFit, type PictureKind, type ReadLine } from "./koharu.ts";
import { CloudModelForbidden, NoModel, Offline } from "./errors.ts";
import { PlanLimits } from "./plan-limits.ts";
import { type CallRecord, CALLS_DAYS, CALLS_KEPT, CALLS_MAX, type CallSampling, CAPABILITIES, type Capabilities, capability, CARRY_PIECE, checkTask, type ClaudeSignedIn, type CleanupItem, CLOUD_PAGE_PROBE_MS, creates, DAY, DELETE_TIMEOUT, DROPPABLE, type Endpoint, type EndpointRow, type EndpointUse, factsOf, GONE_DAYS, HEALTH_MS, isPlan, isRestricted, labelOf, LANGUAGE, type LibraryEntry, LOAD_TIMEOUT, localWarning, MANAGE, modelName, namesTranscriber, type Need, NEW_PRESET, type Offering, type OfferingRow, type Pace, PLAIN_PROMPT, PLAN_APIS, PLAN_NAMES, PLAN_URLS, type PlanCredential, type PlanKind, type PresetRow, RECIPE_ACTIONS, type Resolution, type ResolveOptions, type ServingEntry, SHARED, SHARED_GONE_DAYS, toOffering, type UsageRow, WORKFLOWS } from "./catalog.ts";
import { checkAddresses, checkName, checkPresetName, checkSignIn, checkThinking, checkUrl, checkVoices, downloadBody, folderField, hostVoices, nearestLevel } from "./checks.ts";
import { ModelStore } from "./store.ts";
import { UsageLedger } from "./ledger.ts";
import { ModelRouter } from "./router.ts";
export { cantRun, CloudModelForbidden, ContextUnknown, isUnreachable, NoModel, Offline, PlanWaiting, replyFailure } from "./errors.ts";
export { isPlanLimit, planLimitReset } from "./plan-limits.ts";
export { type CallRecord, CALLS_DAYS, type CallSampling, type Capabilities, CAPABILITIES, checkTask, type ClaudeSignedIn, type CleanupItem, createTask, type Endpoint, type EndpointUse, GONE_DAYS, HEALTH_MS, imageTask, isPlan, isRestricted, LANGUAGE, type LibraryEntry, modelName, namesTranscriber, type Need, type Offering, originalLabel, type Pace, PLAN_KINDS, PLAN_NAMES, PLAN_URLS, type PlanCredential, type PlanKind, type Recommended, type Resolution, type ResolveOptions, type ServingEntry, SHARED_GONE_DAYS, SPEED_CALLS, SPEED_WINDOW_MS, speeds, STALE_DAYS, type UsageRow } from "./catalog.ts";


/**
 * Endpoints, offerings, presets and the router. Shared endpoints live in
 * self.db and change only with an administrator actor; a user's own
 * endpoints, presets and thread choices live in their
 * user.db, so the user must be unlocked. Opening a user's user.db first
 * applies any redirects they haven't applied yet, so their lists follow
 * replacements and removals made while they were locked.
 */
export class Models {
  /** An in-flight discovery may have read the host before a deletion. Discard that snapshot. */
  private readonly hostRemovals = new Map<string, number>();
  /** Only while a confirmed copy deletion is running. Sizes come from the host's download record. */
  /** Copies being deleted now, by offering, so a second Delete is refused. */
  private readonly deletingCopies = new Set<string>();
  /** Endpoint ID → whether it answered lately, from probes and calls. */
  private readonly health = new Map<string, { up: boolean; at: number }>();
  /** Hosts that answered `unpaired`: they revoked this server, so pairing again is the fix. Cleared when one answers or is paired again. */
  private readonly unpaired = new Set<string>();
  /** Each host's pinned fetch, by endpoint, key and addresses. */
  private readonly fetches = new Map<string, typeof fetch>();
  /** The address each host last answered on, for its dashboard link. */
  private readonly reached = new Map<string, string>();
  /** Each host's last status that wasn't running (paused, pausing, restarting): the page keeps showing it, with Resume, while the router skips the host. */
  private readonly awayStatus = new Map<string, { status: unknown; at: number }>();
  /** Finished downloads already read as offerings, by host and download ID. */
  private readonly discovered = new Set<string>();
  /** Offerings whose provider refused a request with thinking off (mustThink). */
  private readonly alwaysThinks = new Set<string>();
  /** Models seen thinking though their server lists no thinking levels: they think on their own, so nothing says they can't. */
  private readonly thinksUnasked = new Set<string>();
  private codexImages?: (userId: string, request: ImageRequest, signal?: AbortSignal, check?: () => void) => Promise<GeneratedImage[]>;

  /** The models each plan offers (setPlanCatalog). */
  private planCatalog: (kind: PlanKind) => DiscoveredModel[] = () => [];

  private readonly store: ModelStore;
  private readonly ledger: UsageLedger;
  private readonly router: ModelRouter;
  private readonly limits = new PlanLimits();

  constructor(private readonly keyring: Keyring, private readonly users: Users) {
    this.store = new ModelStore(keyring, users);
    this.ledger = new UsageLedger(this.store, this);
    this.router = new ModelRouter(this.store, users, {
      endpoints: (...a) => this.endpoints(...a),
      offerings: (...a) => this.offerings(...a),
      fetchFor: (...a) => this.fetchFor(...a),
      freeOnly: (...a) => this.freeOnly(...a),
      planFallingBack: (...a) => this.planFallingBack(...a),
      reportDown: (...a) => this.reportDown(...a),
      reportUp: (...a) => this.reportUp(...a),
      answers: (...a) => this.answers(...a),
      columnName: (...a) => this.columnName(...a),
      presetRow: (...a) => this.presetRow(...a),
      readColumn: (...a) => this.readColumn(...a),
      rediscover: (...a) => this.rediscover(...a),
      seen: (...a) => this.seen(...a),
      health: this.health,
      codexImages: () => this.codexImages,
      isLocalOnly: (...a) => this.isLocalOnly(...a),
    });
  }

  // --- Endpoints ---

  addEndpoint(actor: User, input: { name: string; kind: "cloud" | "local"; baseUrl: string; apiKey?: string }, opts: { shared?: boolean } = {}): Endpoint {
    checkName(input.name);
    if (input.kind !== "cloud" && input.kind !== "local") throw new Error("an endpoint is either cloud or local");
    return this.insertEndpoint(actor, { ...input, baseUrl: checkUrl(input.baseUrl, input.kind), api: "openai-compatible" }, !!opts.shared);
  }

  /** Refuses an unusable key before saving, leaving the drawer open for a correction. */
  async addClaudeConsole(actor: User, input: { name: string; apiKey: string }, opts: { shared?: boolean } = {}): Promise<Endpoint> {
    checkName(input.name);
    const shared = !!opts.shared;
    this.store.place(actor, shared, (db) => this.checkNewEndpoint(db, input.name));
    const apiKey = checkClaudeConsoleKey(input.apiKey);
    const found = await discoverClaudeConsole(apiKey);
    const ep = this.insertEndpoint(actor, { name: input.name, kind: "cloud", api: "claude-console", baseUrl: CLAUDE_CONSOLE_URL, apiKey }, shared);
    this.saveDiscovery(actor, ep, found, new Set());
    return ep;
  }

  private checkNewEndpoint(db: UserDb, name: string): void {
    if (db.prepare("SELECT 1 FROM endpoints WHERE name = ?").get(name)) throw new Error(`endpoint ${name} already exists`);
  }

  private insertEndpoint(actor: User, input: Pick<Endpoint, "name" | "kind" | "api" | "baseUrl" | "apiKey">, shared: boolean): Endpoint {
    const id = randomUUID();
    this.store.place(actor, shared, (db) => {
      this.checkNewEndpoint(db, input.name);
      db.prepare("INSERT INTO endpoints (id, name, kind, api, base_url, api_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(id, input.name, input.kind, input.api, input.baseUrl, input.apiKey || null, new Date().toISOString());
    });
    return this.endpoint(actor.id, id)!;
  }

  private claudeConsoleKey(userId: string, id: string): string | undefined {
    const row = this.store.withUser(userId, (db) => {
      const sql = "SELECT api, api_key FROM endpoints WHERE id = ?";
      return (this.store.self().prepare(sql).get(id) ?? db.prepare(sql).get(id)) as Pick<EndpointRow, "api" | "api_key"> | undefined;
    });
    return row?.api === "claude-console" && row.api_key !== null ? checkClaudeConsoleKey(row.api_key) : undefined;
  }

  claudeConsoleFetch(ctx: CallContext, id: string): typeof fetch {
    if (isRestricted(ctx)) throw new CloudModelForbidden("Claude Console is a cloud endpoint");
    return claudeMessagesFetch(() => this.claudeConsoleKey(ctx.userId, id));
  }

  /** Renames an endpoint, changes its URL or key, or pauses or resumes it. Its IDs, and its models' IDs, never change. A null key removes it. */
  editEndpoint(actor: User, id: string, change: { name?: string; baseUrl?: string; apiKey?: string | null; paused?: boolean }): Endpoint {
    if (change.name !== undefined) checkName(change.name);
    const ep = this.endpoint(actor.id, id);
    const api = ep?.api;
    if (change.paused !== undefined && api === "host") throw new Error("a model host pauses itself: use its Pause");
    if ((change.baseUrl !== undefined || change.apiKey !== undefined) && api === "host") throw new Error("a model host has addresses and a pinned key, not a URL or an API key");
    if ((change.baseUrl !== undefined || change.apiKey !== undefined) && isPlan(api)) throw new Error(`a ${PLAN_NAMES[api]} plan signs in with ${PLAN_NAMES[api]}; it has no URL or API key to change`);
    if (api === "claude-console" && change.baseUrl !== undefined) throw new Error("A Claude Console endpoint uses Anthropic's fixed API URL.");
    const apiKey = api === "claude-console" && change.apiKey != null ? checkClaudeConsoleKey(change.apiKey) : change.apiKey;
    const baseUrl = change.baseUrl === undefined ? undefined : checkUrl(change.baseUrl, ep?.kind ?? "local");
    this.store.write(actor, id, (db) => {
      const current = db.prepare("SELECT * FROM endpoints WHERE id = ?").get(id) as EndpointRow;
      if (change.name !== undefined && change.name !== current.name && db.prepare("SELECT 1 FROM endpoints WHERE name = ?").get(change.name)) {
        throw new Error(`endpoint ${change.name} already exists`);
      }
      db.prepare("UPDATE endpoints SET name = ?, base_url = ?, api_key = ?, paused_at = ? WHERE id = ?").run(
        change.name ?? current.name, baseUrl ?? current.base_url, apiKey === undefined ? current.api_key : apiKey || null,
        change.paused === undefined ? current.paused_at ?? null : change.paused ? new Date().toISOString() : null, id);
    });
    this.health.delete(id);
    return this.endpoint(actor.id, id)!;
  }

  /** Removes an endpoint. Each of its models leaves a tombstone, so lists that named them drop them. */
  removeEndpoint(actor: User, id: string): void {
    this.store.retire(actor, this.store.isShared(id), (db) => {
      if (!db.prepare("SELECT 1 FROM endpoints WHERE id = ?").get(id)) throw new Error(`no endpoint ${id}`);
      return (db.prepare("SELECT id FROM offerings WHERE endpoint = ?").all(id) as { id: string }[]).map((r) => [r.id, null]);
    }, (db) => {
      db.prepare("DELETE FROM endpoints WHERE id = ?").run(id);
      db.prepare("DELETE FROM settings WHERE key = ?").run(`${PLAIN_PROMPT}${id}`);
    });
  }

  /**
   * After a host's endpoint is removed: unpairs this server on the host
   * (host/PAIRING.md, DELETE /pair/v1) unless another endpoint, shared or any
   * user's own, still pins the same host key. A user whose user.db hasn't been
   * indexed might, so the host stays paired then. A host that can't be reached,
   * or is too old to unpair a client, stays paired and the answer says so
   * ("failed"): the endpoint is gone either way.
   */
  async releaseHost(ep: Endpoint): Promise<"unpaired" | "in_use" | "failed"> {
    if (ep.api !== "host") throw new Error(`${ep.name} isn't a model host`);
    try {
      if (this.hostInUse(ep.fingerprint ?? "")) return "in_use";
      try {
        await this.hostCall(ep, "DELETE", "/pair/v1", undefined, undefined, 10_000);
      } catch (err) {
        // Already unpaired there (revoked on its dashboard) is the same outcome.
        if (err instanceof HostRefused && err.code === "unpaired") return "unpaired";
        return "failed";
      }
      return "unpaired";
    } finally {
      for (const key of this.fetches.keys()) if (key.startsWith(`${ep.id}\u0000`)) this.fetches.delete(key);
      this.health.delete(ep.id);
      this.unpaired.delete(ep.id);
      this.reached.delete(ep.id);
      this.awayStatus.delete(ep.id);
    }
  }

  private hostInUse(pin: string): boolean {
    const self = this.store.self();
    if (!pin || self.prepare("SELECT 1 FROM endpoints WHERE api = 'host' AND pin = ?").get(pin)) return true;
    return this.users.all().some((u) => {
      const row = self.prepare("SELECT pins FROM host_pins WHERE user = ?").get(u.id) as { pins: string } | undefined;
      return !row || (JSON.parse(row.pins) as string[]).includes(pin);
    });
  }

  // --- Subscription plans ---

  /** ChatGPT Images runs the user's own Codex; the daemon installs the runner, which knows where their encrypted home is. */
  setCodexImages(run: (userId: string, request: ImageRequest, signal?: AbortSignal, check?: () => void) => Promise<GeneratedImage[]>): void {
    this.codexImages = run;
  }

  /** Throws when a name can't name an endpoint, so a sign-in isn't started for one that would be refused after it. */
  checkEndpointName(name: string): void { checkName(name); }

  /**
   * Adds a plan from a finished sign-in: always cloud, always the user's own (a plan belongs to one person),
   * calling its PLAN_URLS entry. Its sign-in is kept in the user's user.db, in the api_key column; a Claude
   * plan's holds only ClaudeSignedIn, since Claude Code keeps the credential.
   */
  addPlan(actor: User, input: { name: string; plan: PlanKind; credential: PlanCredential | ClaudeSignedIn }): Endpoint {
    checkName(input.name);
    if (!isPlan(input.plan)) throw new Error("a plan is ChatGPT, Codex, Grok or Claude");
    const id = randomUUID();
    this.store.place(actor, false, (db) => {
      if (db.prepare("SELECT 1 FROM endpoints WHERE name = ?").get(input.name)) throw new Error(`endpoint ${input.name} already exists`);
      db.prepare("INSERT INTO endpoints (id, name, kind, api, base_url, api_key, created_at) VALUES (?, ?, 'cloud', ?, ?, ?, ?)")
        .run(id, input.name, input.plan, PLAN_URLS[input.plan], JSON.stringify(checkSignIn(input.plan, input.credential)), new Date().toISOString());
    });
    return this.endpoint(actor.id, id)!;
  }

  /** A plan's sign-in, or undefined when it is signed out. Only its owner's user.db has it. A Claude plan has none: Claude Code holds it. */
  planCredential(userId: string, endpointId: string): PlanCredential | undefined {
    const c = this.planSignIn(userId, endpointId);
    return c && !("claude" in c) ? c : undefined;
  }

  /** What a plan's api_key column holds: its sign-in, or for Claude only that it is signed in. */
  private planSignIn(userId: string, endpointId: string): PlanCredential | ClaudeSignedIn | undefined {
    return this.store.withUser(userId, (db) => {
      const r = db.prepare(`SELECT api_key FROM endpoints WHERE id = ? AND api IN (${PLAN_APIS})`).get(endpointId) as { api_key: string | null } | undefined;
      return r?.api_key ? JSON.parse(r.api_key) as PlanCredential | ClaudeSignedIn : undefined;
    });
  }

  /** Only an explicit account label from sign-in; never decode or return tokens. */
  planAccount(userId: string, endpointId: string): string | undefined {
    const c = this.planSignIn(userId, endpointId) as Record<string, unknown> | undefined;
    const account = c?.email ?? c?.accountId;
    return typeof account === "string" && account.trim() ? account : undefined;
  }

  /**
   * Saves a plan's refreshed or new sign-in, keeping every ID. Null signs it
   * out: the router skips it until it signs in again.
   */
  setPlanCredential(userId: string, endpointId: string, credential: PlanCredential | ClaudeSignedIn | null): void {
    this.store.withUser(userId, (db) => {
      const row = db.prepare(`SELECT api FROM endpoints WHERE id = ? AND api IN (${PLAN_APIS})`).get(endpointId) as { api: PlanKind } | undefined;
      if (!row) throw new Error(`no plan ${endpointId}`);
      db.prepare("UPDATE endpoints SET api_key = ? WHERE id = ?").run(credential ? JSON.stringify(checkSignIn(row.api, credential)) : null, endpointId);
    });
    if (credential) this.health.delete(endpointId);
  }

  /**
   * A Claude plan's plain prompt option (docs/models.md, "Claude on the user's plan"): threads on it send
   * Claude Code none of the agent's own prompt, and each turn's message only the time. Off unless set.
   */
  plainPrompt(userId: string, endpointId: string): boolean {
    return this.store.setting(userId, `${PLAIN_PROMPT}${endpointId}`) === "1";
  }

  setPlainPrompt(userId: string, endpointId: string, on: boolean): void {
    if (this.endpoint(userId, endpointId)?.api !== "claude") throw new Error("only a Claude plan has a plain prompt option");
    if (on) this.store.setSetting(userId, `${PLAIN_PROMPT}${endpointId}`, "1");
    else this.store.withUser(userId, (db) => db.prepare("DELETE FROM settings WHERE key = ?").run(`${PLAIN_PROMPT}${endpointId}`));
  }

  /** This installation's ID for Sign in with ChatGPT, which OpenAI asks for: made on first use and kept in self.db. */
  installationId(): string {
    const db = this.store.self();
    const row = db.prepare("SELECT value FROM settings WHERE key = 'chatgpt.installation'").get() as { value: string } | undefined;
    if (row) return row.value;
    const id = randomUUID();
    db.prepare("INSERT INTO settings (key, value) VALUES ('chatgpt.installation', ?)").run(id);
    return id;
  }

  /** The models each plan offers, from Pi's catalogue (core has no Pi). Set once at start. */
  setPlanCatalog(list: (kind: PlanKind) => DiscoveredModel[]): void {
    this.planCatalog = list;
  }

  /** The user's own endpoints, then the shared ones. */
  endpoints(userId: string): Endpoint[] {
    return [...this.store.catalog(userId).endpoints.values()];
  }

  endpoint(userId: string, id: string): Endpoint | undefined {
    return this.store.catalog(userId).endpoints.get(id);
  }

  /** An endpoint's models, disabled ones included: the one list that still shows them. */
  offerings(userId: string, endpointId: string): Offering[] {
    const c = this.store.catalog(userId);
    return [...c.offerings.values(), ...c.disabled.values()].filter((o) => o.endpointId === endpointId).sort((a, b) => a.modelId.localeCompare(b.modelId));
  }

  /**
   * Switches models off or on in their endpoint's list. A disabled model
   * leaves every task list in this user's presets and columns, and the rest of Lyrica
   * never sees it: not the router, the pickers, the libraries or the
   * models the agent may name. An administrator decides for a shared endpoint, its
   * owner for a personal one.
   */
  setDisabled(actor: User, offeringIds: string[], disabled: boolean): void {
    const c = this.store.catalog(actor.id);
    for (const id of offeringIds) {
      const o = c.offerings.get(id) ?? c.disabled.get(id);
      if (!o) throw new NoModel(`no model ${id}`);
      this.store.write(actor, o.endpointId, (db) => {
        const row = db.prepare("SELECT hand FROM offerings WHERE id = ?").get(id) as { hand: string };
        const hand = JSON.parse(row.hand) as Record<string, unknown>;
        if (disabled) hand.disabled = true; else delete hand.disabled;
        db.prepare("UPDATE offerings SET hand = ? WHERE id = ?").run(JSON.stringify(hand), id);
      });
      if (disabled) this.dropFromLists(actor.id, id, [...TASKS]);
    }
  }

  /** An offering and its endpoint, if this user can see it. */
  offering(userId: string, offeringId: string): { endpoint: Endpoint; offering: Offering } | undefined {
    const c = this.store.catalog(userId);
    const offering = c.offerings.get(offeringId);
    return offering && { endpoint: c.endpoints.get(offering.endpointId)!, offering };
  }

  /** An offering, a switched-off one included — for tidying a model away, which its endpoint's list still offers when nothing else sees it. */
  private offeringOrOff(userId: string, offeringId: string): { endpoint: Endpoint; offering: Offering } | undefined {
    const c = this.store.catalog(userId);
    const offering = c.offerings.get(offeringId) ?? c.disabled.get(offeringId);
    return offering && { endpoint: c.endpoints.get(offering.endpointId)!, offering };
  }

  /**
   * How a model is named to people and to Lyrica: `<endpoint>/<model>`, with
   * shared endpoints as `shared.<name>` so the two never collide.
   */
  label(userId: string, id: string): string | undefined {
    const c = this.store.catalog(userId);
    const o = c.offerings.get(id);
    return o && labelOf(c.endpoints.get(o.endpointId)!, o);
  }

  /** Current names for history. Read just overrides, once per page, without touching saved messages or counts. */
  displayNames(userId: string) {
    const byId = new Map<string, { label: string; displayName: string }>();
    const byLabel = new Map<string, string>();
    const byModel = new Map<string, string>();
    const read = (db: UserDb, shared: boolean) => {
      const rows = db.prepare(`SELECT o.id, o.model, o.endpoint, e.name,
          coalesce(json_extract(o.hand, '$.displayName'), json_extract(o.found, '$.displayName')) AS displayName
        FROM offerings o JOIN endpoints e ON e.id = o.endpoint
        WHERE instr(o.hand, '"displayName"') OR instr(o.found, '"displayName"')`).all() as
        { id: string; model: string; endpoint: string; name: string; displayName: string | null }[];
      for (const r of rows) {
        if (!r.displayName) continue;
        const prefix = (shared ? SHARED : "") + r.name + "/";
        byId.set(r.id, { label: prefix + r.displayName, displayName: r.displayName });
        byLabel.set(prefix + r.model, prefix + r.displayName);
        byModel.set(r.endpoint + "/" + r.model, r.displayName);
      }
    };
    this.store.withUser(userId, (db) => read(db, false));
    read(this.store.self(), true);
    return { byId, byLabel, byModel };
  }

  /** Finds an offering by its ID or its label. */
  find(userId: string, idOrLabel: string): ModelRef | undefined {
    const c = this.store.catalog(userId);
    if (c.offerings.has(idOrLabel)) return { offeringId: idOrLabel };
    const i = idOrLabel.indexOf("/");
    if (i <= 0) return undefined;
    const ep = this.findEndpoint(userId, idOrLabel.slice(0, i));
    const model = idOrLabel.slice(i + 1);
    const on = ep ? [...c.offerings.values()].filter((x) => x.endpointId === ep.id) : [];
    // Keep the original ID usable, with priority over labels.
    const o = on.find((x) => x.modelId === model) ?? on.find((x) => x.recipe === model) ?? on.find((x) => x.displayName === model);
    return o && { offeringId: o.id };
  }

  /** Finds an endpoint by its ID or its label: its name, or `shared.<name>` for a shared one. */
  findEndpoint(userId: string, idOrLabel: string): Endpoint | undefined {
    return this.endpoints(userId).find((e) => e.id === idOrLabel || (e.shared ? SHARED + e.name : e.name) === idOrLabel);
  }

  /** Records a model by hand, for servers whose /v1/models says too little; one that was switched off is on again. Returns its offering. */
  addModel(actor: User, endpointId: string, m: { modelId: string } & Capabilities): Offering {
    if (!m.modelId) throw new Error("a model needs its ID");
    const { modelId, ...caps } = m;
    if (m.useFor !== undefined && !["fast", "quality", "both"].includes(m.useFor)) throw new Error("useFor is fast, quality or both");
    let id = "";
    this.store.write(actor, endpointId, (db) => {
      const row = db.prepare("SELECT id, hand FROM offerings WHERE endpoint = ? AND model = ?").get(endpointId, modelId) as { id: string; hand: string } | undefined;
      const hand = JSON.stringify(clean({ ...(row ? JSON.parse(row.hand) : {}), ...caps, disabled: undefined }));
      id = row?.id ?? randomUUID();
      // One the server stopped listing is now the person's to keep: the next refresh would call it missing again.
      if (row) db.prepare("UPDATE offerings SET hand = ?, manual = CASE WHEN missing_since IS NULL THEN manual ELSE 1 END, missing_since = NULL WHERE id = ?").run(hand, id);
      else db.prepare("INSERT INTO offerings (id, endpoint, model, hand, manual, created_at) VALUES (?, ?, ?, ?, 1, ?)").run(id, endpointId, modelId, hand, new Date().toISOString());
    });
    return this.offering(actor.id, id)!.offering;
  }

  /** Sets capabilities by hand. They win over what discovery reports; undefined leaves one as it is, null clears it. */
  setCapabilities(actor: User, offeringId: string, caps: { [K in keyof Capabilities]?: Capabilities[K] | null }): Offering {
    const o = this.offering(actor.id, offeringId);
    if (!o) throw new NoModel(`no model ${offeringId}`);
    if (caps.useFor != null && !["fast", "quality", "both"].includes(caps.useFor)) throw new Error("useFor is fast, quality or both");
    if (caps.reasoning?.some((l) => !THINKING_LEVELS.includes(l) || (l as string) === "off")) throw new Error("reasoning levels are low, medium and high");
    if (caps.transcribe !== undefined && caps.transcribe !== null && typeof caps.transcribe !== "boolean") throw new Error("transcribe is true or false");
    if (caps.speak) caps = { ...caps, speak: { voices: checkVoices(caps.speak.voices), ...(caps.speak.instruct === true ? { instruct: true as const } : {}) } };
    this.store.write(actor, o.endpoint.id, (db) => {
      const row = db.prepare("SELECT hand FROM offerings WHERE id = ?").get(offeringId) as { hand: string };
      const hand: Record<string, unknown> = JSON.parse(row.hand);
      for (const k of CAPABILITIES) if (caps[k] === null) delete hand[k]; else if (caps[k] !== undefined) hand[k] = caps[k];
      db.prepare("UPDATE offerings SET hand = ? WHERE id = ?").run(JSON.stringify(hand), offeringId);
    });
    const after = this.offering(actor.id, offeringId)!.offering;
    const lost = DROPPABLE.filter(([, has]) => has(o.offering) && !has(after)).map(([task]) => task);
    if (lost.length) this.dropFromLists(actor.id, offeringId, lost);
    return after;
  }

  /**
   * A model that can no longer do a task leaves that task's lists in this
   * user's presets and columns, so a list never holds an entry the router
   * would skip and the user couldn't remove.
   */
  private dropFromLists(userId: string, offeringId: string, tasks: Task[]): void {
    this.editLists(userId, (table) => {
      let changed = false;
      for (const task of tasks) {
        const e = table[task];
        if (!isList(e) || !e.some((r) => r.offeringId === offeringId)) continue;
        const kept = e.filter((r) => r.offeringId !== offeringId);
        if (kept.length) table[task] = kept; else delete table[task];
        changed = true;
      }
      return changed;
    });
  }

  /** Changes this user's presets and columns in one transaction; `edit` changes a table in place and says whether it did. */
  private editLists(userId: string, edit: (table: Profiles, scope: PresetScope) => boolean): void {
    const prune = (raw: string, scope: PresetScope): string | undefined => {
      const table = JSON.parse(raw) as Profiles;
      return edit(table, scope) ? JSON.stringify(table) : undefined;
    };
    this.store.withUser(userId, (db) => {
      db.transaction(() => {
        for (const r of db.prepare("SELECT id, scope, entries FROM model_presets").all() as { id: string; scope: PresetScope; entries: string }[]) {
          const next = prune(r.entries, r.scope);
          if (next) db.prepare("UPDATE model_presets SET entries = ?, updated_at = ? WHERE id = ?").run(next, new Date().toISOString(), r.id);
        }
        for (const r of db.prepare("SELECT column, entries FROM model_columns").all() as { column: Column; entries: string }[]) {
          const next = prune(r.entries, r.column);
          if (next) db.prepare("UPDATE model_columns SET entries = ? WHERE column = ?").run(next, r.column);
        }
      })();
      this.store.index(userId, db);
    });
  }

  /**
   * Re-reads what the endpoint lists. A new model gets an offering; one no
   * longer listed keeps its offering, marked missing; one listed again is
   * no longer missing. IDs never change.
   */
  async discover(actor: User, endpointId: string): Promise<Offering[]> {
    const ep = this.endpoint(actor.id, endpointId);
    if (!ep) throw new Error(`no endpoint ${endpointId}`);
    const before = this.hostRemovals.get(endpointId);
    let found: DiscoveredModel[];
    // LM Studio's and a router's models that aren't loaded: they keep what they were served with last time.
    const unasked = new Set<string>();
    try {
      if (ep.signedOut) throw new Error(`${ep.name} is signed out; sign in again`);
      found = ep.api === "host" ? await this.hostModels(ep) : isPlan(ep.api) ? this.planCatalog(ep.api)
        : ep.api === "claude-console" ? await discoverClaudeConsole(this.claudeConsoleKey(actor.id, ep.id)) : await discoverModels(ep.baseUrl, ep.apiKey);
      // LM Studio says which models are loaded and with what context: plan by that, like a host's.
      // An unloaded one keeps the context it was last loaded with, else the hand-set one: its maximum isn't what LM Studio loads it at.
      const lm = ep.kind === "local" && ep.api !== "host" && !isPlan(ep.api) ? await lmStudioModels(ep.baseUrl, ep.apiKey) : null;
      if (lm) found = found.map((m) => {
        const l = lmStudioModel(lm, m.modelId);
        const served = l?.instances[0]?.context;
        const parallel = l?.instances[0]?.parallel;
        if (l && !l.instances.length) unasked.add(m.modelId);
        // Its OpenAI-compatible list says nothing about images, thinking, embeddings or tools; its own API says.
        return { ...m, ...(served ? { servedContext: served } : {}), ...(parallel ? { servedParallel: parallel } : {}), ...(l ? { lmStudio: true } : {}), ...(m.vision === undefined && l?.vision !== undefined ? { vision: l.vision } : {}),
          ...(m.embedding === undefined && l?.embedding ? { embedding: true } : {}), ...(m.tools === undefined && l?.tools ? { tools: true } : {}),
          ...(m.reasoning === undefined && l?.reasoning ? { reasoning: l.reasoning.levels, ...(l.reasoning.canTurnOff ? {} : { alwaysThinks: true }) } : {}) };
      });
      // A plain llama-server lists only IDs and context; its /props has the chat template, a projector and the slots.
      // A router (its list gives each model's state) is asked only about loaded models, one at a time: it may load what it's asked about.
      // A server serving one model is asked once, without naming it.
      else if (ep.kind === "local" && ep.api !== "host" && !isPlan(ep.api)) {
        const router = found.some((m) => m.routerState !== undefined);
        const props = new Map<string, LlamaServerModel>();
        if (router) {
          for (const m of found) {
            if (m.routerState !== "loaded") { unasked.add(m.modelId); continue; }
            const l = await llamaServerModel(ep.baseUrl, ep.apiKey, m.modelId);
            if (l) props.set(m.modelId, l);
          }
        } else if (found.length === 1) {
          const l = await llamaServerModel(ep.baseUrl, ep.apiKey);
          if (l) props.set(found[0]!.modelId, l);
        }
        found = found.map((m) => {
          const l = props.get(m.modelId);
          if (!l) return m;
          return { ...m, llamaServer: true, ...(l.parallel ? { servedParallel: l.parallel } : {}), ...(l.opensThinking ? { opensThinking: true } : {}),
            ...(m.reasoning === undefined && l.reasoning ? { reasoning: l.reasoning } : {}), ...(m.tools === undefined && l.tools ? { tools: true } : {}),
            ...(m.vision === undefined && l.vision !== undefined ? { vision: l.vision } : {}) };
        });
      }
      found = found.map(({ routerState: _, ...m }) => m);
      // A plain endpoint's transcription models are known by name; a host and a plan say what theirs do.
      if (ep.api === "openai-compatible") found = found.map((m) => m.transcribe === undefined && namesTranscriber(m.modelId) ? { ...m, transcribe: true } : m);
      // A ChatGPT plan's image tool is one model of its own, not a switch on each chat model.
      if (ep.api === "chatgpt") found = [...found, PLAN_IMAGE];
    } catch (err) {
      this.seen(ep, false, actor.id);
      throw err;
    }
    if (before !== this.hostRemovals.get(endpointId)) return this.discover(actor, endpointId);
    return this.saveDiscovery(actor, ep, found, unasked);
  }

  /**
   * Reads an endpoint's model list again after something changed it (an install, copy, rename, saved settings, the
   * daily reread). A failure doesn't fail what changed it, which worked; it is kept for the endpoint's row
   * (listError) until a read succeeds, so a stale list says why.
   */
  private async rediscover(actor: User, endpointId: string): Promise<void> {
    try {
      await this.discover(actor, endpointId);
    } catch (err) {
      this.listErrors.set(endpointId, (err as Error).message || (err as Error).name);
    }
  }
  private readonly listErrors = new Map<string, string>();

  /** Whether the user may change the endpoint's models: their own, or a shared one as an administrator. */
  mayChange(userId: string, endpointId: string): boolean {
    return !this.store.isShared(endpointId) || !!this.users.get(userId)?.admin;
  }

  /** Why the endpoint's model list couldn't be read again after a change, until a read succeeds. */
  listError(endpointId: string): string | undefined {
    return this.listErrors.get(endpointId);
  }

  private saveDiscovery(actor: User, ep: Endpoint, found: DiscoveredModel[], unasked: Set<string>): Offering[] {
    const endpointId = ep.id;
    this.listErrors.delete(endpointId);
    this.seen(ep, true, actor.id);
    this.readAt.set(ep.id, Date.now());
    const now = new Date().toISOString();
    let planImage: string | undefined;
    this.store.write(actor, endpointId, (db) => {
      db.transaction(() => {
        const have = new Map((db.prepare("SELECT id, model FROM offerings WHERE endpoint = ?").all(endpointId) as { id: string; model: string }[]).map((r) => [r.model, r.id]));
        for (let m of found) {
          const id = have.get(m.modelId);
          if (id && unasked.has(m.modelId)) {
            const prev = JSON.parse((db.prepare("SELECT found FROM offerings WHERE id = ?").get(id) as { found: string }).found) as DiscoveredModel;
            const keep = prev.llamaServer ? ["contextWindow", "reasoning", "tools", "vision", "opensThinking", "servedParallel"] as const : ["contextWindow", "servedContext", "servedParallel"] as const;
            m = { ...m, ...(prev.llamaServer ? { llamaServer: true } : {}), ...Object.fromEntries(keep.filter((k) => m[k] === undefined && prev[k] !== undefined).map((k) => [k, prev[k]])) };
          }
          if (id) db.prepare("UPDATE offerings SET found = ?, missing_since = NULL WHERE id = ?").run(JSON.stringify(factsOf(m)), id);
          else {
            const added = randomUUID();
            db.prepare("INSERT INTO offerings (id, endpoint, model, found, manual, created_at) VALUES (?, ?, ?, ?, 0, ?)").run(added, endpointId, m.modelId, JSON.stringify(factsOf(m)), now);
            if (m.modelId === PLAN_IMAGE_MODEL) planImage = added;
          }
        }
        const listed = new Set(found.map((m) => m.modelId));
        const missing = db.prepare("UPDATE offerings SET missing_since = ? WHERE id = ? AND missing_since IS NULL AND manual = 0");
        for (const [model, id] of have) if (!listed.has(model)) missing.run(now, id);
      })();
    });
    // Once, when it is first found: image lists that named one of the plan's chat
    // models move to its image model, and an empty Image edits list that may use
    // cloud models gets it.
    if (planImage) {
      const to = planImage, before = new Set(this.offerings(actor.id, endpointId).filter((o) => o.id !== to).map((o) => o.id));
      this.editLists(actor.id, (table, scope) => {
        let changed = false;
        const edit = table["image.edit"];
        if (scope === "general" && (edit === undefined || (isList(edit) && !edit.length))) {
          table["image.edit"] = [{ offeringId: to }];
          changed = true;
        }
        for (const task of ["image.fast", "image.create", "image.edit"] as const) {
          const e = table[task];
          if (!isList(e) || !e.some((r) => before.has(r.offeringId))) continue;
          const seen = new Set<string>();
          table[task] = e.map((r) => (before.has(r.offeringId) ? { offeringId: to } : r)).filter((r) => !seen.has(r.offeringId) && !!seen.add(r.offeringId));
          changed = true;
        }
        return changed;
      });
    }
    return this.offerings(actor.id, endpointId);
  }

  /**
   * Whether the endpoint answers. For a local endpoint, also a warning when its
   * host resolves outside the operator's own network. It only warns: the kind stays as declared.
   */
  async probe(userId: string, endpointId: string, timeoutMs?: number): Promise<{ state: "up" | "down"; warning?: string }> {
    const ep = this.endpoint(userId, endpointId);
    if (!ep) throw new Error(`no endpoint ${endpointId}`);
    const [state, warning] = await Promise.all([
      this.answers(userId, ep, timeoutMs),
      ep.kind === "local" ? localWarning(ep) : undefined,
    ]);
    this.seen(ep, state === "up", userId);
    return warning ? { state, warning } : { state };
  }

  // --- The text model library ---

  /**
   * The text library: one entry per model with its copies on every endpoint,
   * and whether the user starred it. Search matches names and raw names;
   * filters by kind, endpoint and capability.
   * Starred entries come first. Image recipes are in the image library.
   */
  textLibrary(userId: string, q: { search?: string; kind?: "cloud" | "local"; endpointId?: string; capability?: "tools" | "vision" | "embedding" | "image" | "transcribe" | "speak"; offset?: number; limit?: number } = {}): { total: number; entries: LibraryEntry[] } {
    const c = this.store.catalog(userId);
    const starred = this.starredIds(userId);
    const entries = new Map<string, LibraryEntry>();
    const measured = this.speedsByOffering(userId);
    for (const o of c.offerings.values()) {
      if (o.recipe) continue;
      const ep = c.endpoints.get(o.endpointId)!;
      const id = copyIdentity(o);
      const e = entries.get(id.key) ?? { key: id.key, name: id.name, ...(id.base ? { base: id.base } : {}), starred: false, copies: [] };
      e.copies.push({
        offeringId: o.id, label: labelOf(ep, o), rawName: o.modelId, ...(o.displayName ? { displayName: o.displayName } : {}), endpointId: ep.id, endpointName: ep.name, kind: ep.kind, shared: ep.shared,
        status: o.status, downloaded: !!o.downloaded, capabilities: Object.fromEntries(CAPABILITIES.filter((k) => o[k] !== undefined).map((k) => [k, o[k]])) as Capabilities,
        ...(ep.api === "host" && o.ablate ? { ablate: this.offeringSettings(userId, o.id).ablate } : {}),
        ...(id.flagged ? { flagged: id.flagged } : {}), ...(o.size ? { size: o.size } : {}),
        ...(measured.get(o.id) ? { speed: measured.get(o.id) } : {}),
      });
      if (starred.has(o.id)) e.starred = true;
      entries.set(id.key, e);
    }
    // Group by model identity first. Conflicting copy names stay on their own rows.
    for (const e of entries.values()) {
      const names = new Set(e.copies.flatMap((copy) => copy.displayName ? [copy.displayName] : []));
      if (names.size === 1) {
        e.defaultName = e.name;
        e.name = [...names][0]!;
      }
    }
    for (const e of entries.values()) {
      if (e.base) e.base.name = entries.get(e.base.key)?.name ?? e.base.name;
    }
    const needle = q.search?.toLowerCase().trim();
    const list = [...entries.values()].filter((e) => {
      if (needle && !e.name.toLowerCase().includes(needle) && !e.defaultName?.toLowerCase().includes(needle) && !e.copies.some((x) => x.rawName.toLowerCase().includes(needle) || x.label.toLowerCase().includes(needle))) return false;
      if (q.kind && !e.copies.some((x) => x.kind === q.kind)) return false;
      if (q.endpointId && !e.copies.some((x) => x.endpointId === q.endpointId)) return false;
      if (q.capability && !e.copies.some((x) => x.capabilities[q.capability!])) return false;
      return true;
    }).sort((a, b) => Number(b.starred) - Number(a.starred) || a.name.localeCompare(b.name));
    const offset = Math.max(0, q.offset ?? 0);
    return { total: list.length, entries: list.slice(offset, offset + Math.min(200, Math.max(1, q.limit ?? 50))) };
  }

  /** Paired hosts own their names so every client sees them. Other endpoints keep them with hand edits. */
  async setDisplayName(actor: User, offeringId: string, value: unknown): Promise<void> {
    const o = this.offering(actor.id, offeringId);
    if (!o || o.offering.recipe) throw new NoModel("Choose a model in Text models.");
    if (value !== null && (typeof value !== "string" || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value) || value.trim().length > 120)) {
      throw new NoModel("Use a single line of up to 120 characters for the display name.");
    }
    const displayName = value?.trim() || null;
    const ep = o.endpoint;
    if (displayName && this.offerings(actor.id, ep.id).some((m) => m.id !== offeringId && (m.modelId === displayName || modelName(m) === displayName))) {
      throw new NoModel("Another model on this endpoint already uses that name.");
    }
    if (ep.api === "host") {
      await this.hostCall(this.manageable(actor, ep.id), "PUT", "/host/v1/models/display-name", { model: o.offering.modelId, displayName });
      await this.discover(actor, ep.id);
      return;
    }
    this.store.write(actor, ep.id, (db) => {
      const row = db.prepare("SELECT hand FROM offerings WHERE id = ?").get(offeringId) as { hand: string };
      const hand = JSON.parse(row.hand) as Record<string, unknown>;
      if (displayName && displayName !== o.offering.modelId) hand.displayName = displayName;
      else delete hand.displayName;
      db.prepare("UPDATE offerings SET hand = ? WHERE id = ?").run(JSON.stringify(hand), offeringId);
    });
  }

  /** The models this user starred, by offering ID. */
  starredIds(userId: string): Set<string> {
    return this.store.withUser(userId, (db) => new Set((db.prepare("SELECT offering FROM starred_offerings").all() as { offering: string }[]).map((r) => r.offering)));
  }

  /** Stars (or unstars) a model for this user; pickers show starred models first. */
  star(userId: string, offeringId: string, on: boolean): void {
    if (!this.offering(userId, offeringId)) throw new NoModel(`no model ${offeringId}`);
    this.store.withUser(userId, (db) => {
      if (on) db.prepare("INSERT OR IGNORE INTO starred_offerings (offering) VALUES (?)").run(offeringId);
      else db.prepare("DELETE FROM starred_offerings WHERE offering = ?").run(offeringId);
    });
  }

  /**
   * "Not this model": moves a copy to an entry of its own (or back, with
   * false). An administrator decides for a shared endpoint, its owner for a
   * personal one.
   */
  notThisModel(actor: User, offeringId: string, separate = true): void {
    const o = this.offering(actor.id, offeringId);
    if (!o) throw new NoModel(`no model ${offeringId}`);
    this.store.write(actor, o.endpoint.id, (db) => {
      const row = db.prepare("SELECT hand FROM offerings WHERE id = ?").get(offeringId) as { hand: string };
      const hand = JSON.parse(row.hand) as Record<string, unknown>;
      if (separate) hand.separate = true; else delete hand.separate;
      db.prepare("UPDATE offerings SET hand = ? WHERE id = ?").run(JSON.stringify(hand), offeringId);
    });
  }

  // --- Hub tokens ---

  /** The hub tokens this user can use, as the last four characters only: their own, and a shared one an administrator saved. */
  hubTokens(userId: string): { hub: Hub; shared: boolean; last4: string }[] {
    const read = (db: UserDb, shared: boolean) => (db.prepare("SELECT hub, token FROM hub_tokens ORDER BY hub").all() as { hub: Hub; token: string }[])
      .map((r) => ({ hub: r.hub, shared, last4: r.token.slice(-4) }));
    return [...this.store.withUser(userId, (db) => read(db, false)), ...read(this.store.self(), true)];
  }

  /** Saves or replaces a token for Hugging Face, ModelScope or Civitai: the user's own, or (administrators) one shared with every user. */
  setHubToken(actor: User, hub: Hub, token: string, opts: { shared?: boolean } = {}): void {
    if (hub !== "huggingface" && hub !== "modelscope" && hub !== "civitai") throw new Error("tokens are for huggingface, modelscope or civitai");
    const t = String(token ?? "").trim();
    if (t.length < 8 || /\s/.test(t)) throw new Error("that doesn't look like an access token");
    this.store.place(actor, !!opts.shared, (db) => db.prepare("INSERT OR REPLACE INTO hub_tokens (hub, token) VALUES (?, ?)").run(hub, t));
  }

  removeHubToken(actor: User, hub: Hub, opts: { shared?: boolean } = {}): void {
    this.store.place(actor, !!opts.shared, (db) => db.prepare("DELETE FROM hub_tokens WHERE hub = ?").run(hub));
  }

  /** The token sent with a request to `hub`: the user's own, else the shared one. Never returned by the API. */
  private tokenFor(userId: string, hub: string): string | undefined {
    const sql = "SELECT token FROM hub_tokens WHERE hub = ?";
    return (this.store.withUser(userId, (db) => db.prepare(sql).get(hub)) as { token: string } | undefined)?.token
      ?? (this.store.self().prepare(sql).get(hub) as { token: string } | undefined)?.token;
  }

  // --- Downloads, deleting, and the image library, through a host's management API ---

  /** A repository's files on a host: which are there already and which are too big for its free space. */
  async hubFiles(actor: User, hostId: string, q: { source: Hub; repo: string; revision?: string }): Promise<unknown> {
    const ep = this.manageable(actor, hostId);
    const params = new URLSearchParams({ source: q.source, repo: q.repo, ...(q.revision ? { revision: q.revision } : {}) });
    return this.hostCall(ep, "GET", `/host/v1/hub/files?${params}`, undefined, this.hubHeader(actor.id, q.source));
  }

  /** Starts downloads on a host (host/API.md): files from a repository, or one https link. */
  async startDownload(actor: User, hostId: string, body: ({ source: Hub; repo: string; revision?: string; files: string[] } | { source: "url"; url: string; sha256?: string }) & { folder?: string }): Promise<unknown> {
    const ep = this.manageable(actor, hostId);
    const checked = downloadBody(body);
    return this.hostCall(ep, "POST", "/host/v1/downloads", checked, checked.source === "url" ? undefined : this.hubHeader(actor.id, checked.source));
  }

  /**
   * A host's downloads. A download that finished since the last look is read
   * as a new offering at once.
   */
  async downloads(actor: User, hostId: string): Promise<{ downloads: { id: string; state: string }[] }> {
    const ep = this.manageable(actor, hostId);
    const listed = listIn<{ id: string; state: string }>(await this.hostCall(ep, "GET", "/host/v1/downloads"), "downloads") ?? [];
    // A file lyricad carries from another host says which, and why it stopped if it did.
    const downloads = listed.map((d) => {
      const c = this.carrying.get(`${hostId}/${d.id}`);
      return c ? { ...d, copyFrom: c.from, ...(c.error ? { copyStopped: c.error } : {}) } : d;
    });
    const fresh = downloads.filter((d) => d.state === "done" && !this.discovered.has(`${hostId}/${d.id}`));
    if (fresh.length) {
      await this.discover(actor, hostId);
      for (const d of fresh) this.discovered.add(`${hostId}/${d.id}`);
    }
    return { downloads: [...downloads, ...this.refusedOn(hostId)] };
  }

  /** Starts an upload of one file from the user's computer on a host, or answers the unfinished one with that name and size (host/API.md, "Uploads"). */
  async startUpload(actor: User, hostId: string, body: { name: string; size: number; folder?: string }): Promise<unknown> {
    const ep = this.manageable(actor, hostId);
    const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
    if (typeof b.name !== "string" || !b.name || b.name.length > 255) throw new Error("say the file's name");
    if (typeof b.size !== "number" || !Number.isSafeInteger(b.size) || b.size <= 0) throw new Error("say the file's size in bytes");
    return this.hostCall(ep, "POST", "/host/v1/uploads", { name: b.name, size: b.size, ...folderField(b) });
  }

  /** Passes one piece of an upload on to its host, as it came. */
  async uploadPiece(actor: User, hostId: string, uploadId: string, offset: number, piece: Uint8Array): Promise<unknown> {
    const ep = this.manageable(actor, hostId);
    if (!/^[0-9a-f-]{36}$/.test(uploadId)) throw new Error("that isn't an upload");
    // A piece on a slow link to the host may take a while, and waits behind the two before it (web/src/uploads.ts):
    // five minutes, so three 32 MiB pieces still pass at about 0.35 MiB/s.
    return this.hostCall(ep, "PUT", `/host/v1/uploads/${uploadId}?offset=${offset}`, piece, { "content-type": "application/octet-stream" }, 300_000);
  }

  /** Cancels an unfinished download (its partial file goes), or clears a finished one from the list. */
  async cancelDownload(actor: User, hostId: string, downloadId: string): Promise<unknown> {
    const ep = this.manageable(actor, hostId);
    if (this.refusedCopies.delete(`${hostId}/${downloadId}`)) return { ok: true };
    return this.hostCall(ep, "DELETE", `/host/v1/downloads/${encodeURIComponent(downloadId)}`);
  }

  /**
   * Deletes a copy from its model host, every file of it, downloaded or
   * not: the person asked. Without `confirm`, it lists the files and where
   * the copy is used. The offering leaves a tombstone, so every list skips it.
   */
  async deleteCopy(actor: User, offeringId: string, opts: { confirm?: boolean; preview?: string } = {}): Promise<{
    usedIn: Use[];
    folder?: string;
    preview?: string;
    files?: { path: string; size: number; downloaded: boolean }[];
    deleted?: string[];
    left?: { files: string[]; reason: string };
  }> {
    const o = this.offering(actor.id, offeringId);
    if (!o) throw new NoModel(`no model ${offeringId}`);
    const ep = this.manageable(actor, o.endpoint.id);
    const usedIn = [...(this.store.uses(actor.id).get(offeringId) ?? []), ...(collectRefs(this.store.self()).get(offeringId) ?? [])];
    const params = new URLSearchParams({ model: o.offering.modelId });
    if (!opts.confirm) {
      // What goes, for the dialog: an image recipe's parts come from the image library instead.
      if (o.offering.modelId.startsWith("recipe/")) return { usedIn };
      const listed = await this.hostCall(ep, "GET", `/host/v1/models/files?${params}`) as { folder?: string; preview?: string };
      const files = listIn<{ path: string; size: number; downloaded: boolean }>(listed, "files") ?? [];
      return { usedIn, files, folder: listed?.folder, preview: listed?.preview };
    }
    if (this.deletingCopies.has(offeringId)) throw new HostRefused("in_use", "Deletion already in progress.");
    // The host finds the model's files (its shards, its folder), wherever they came from, and deletes them first shard
    // first. If one can't go after another did, the copy is gone anyway: it says what's left.
    this.deletingCopies.add(offeringId);
    let result: { deleted?: string[]; left?: { files: string[]; reason: string } } | null;
    try {
      if (opts.preview) params.set("preview", opts.preview);
      result = await this.hostCall(ep, "DELETE", `/host/v1/models/files?${params}`, undefined, undefined, DELETE_TIMEOUT) as typeof result;
    } finally {
      this.deletingCopies.delete(offeringId);
    }
    const deleted = result?.deleted ?? [];
    const left = result?.left;
    this.removeOffering(actor, offeringId);
    return { usedIn, deleted, ...(left ? { left } : {}) };
  }

  /** A host's image library: its recipes (with proposals and missing parts) and its parts by role. */
  async imageLibrary(userId: string, hostId: string): Promise<{ recipes: unknown[]; parts: Record<string, unknown[]> }> {
    const ep = this.needHost(userId, hostId);
    const recipes = listIn<unknown>(await this.hostCall(ep, "GET", "/host/v1/recipes"), "recipes") ?? [];
    const parts = listIn<{ role?: string }>(await this.hostCall(ep, "GET", "/host/v1/parts"), "parts") ?? [];
    const byRole: Record<string, unknown[]> = {};
    for (const p of parts) (byRole[p.role ?? "unknown"] ??= []).push(p);
    return { recipes, parts: byRole };
  }

  /** The starter recipes a host ships, each part marked `present` when it is already on the host (host/API.md). */
  async starters(userId: string, hostId: string): Promise<unknown[]> {
    return listIn<unknown>(await this.hostCall(this.needHost(userId, hostId), "GET", "/host/v1/starters"), "starters") ?? [];
  }

  /**
   * The text, embedding, voice and dictation starters a host lists for its servers, each with its state there
   * (host/API.md, "Text starters").
   */
  async textStarters(userId: string, hostId: string): Promise<{ starters: unknown[] }> {
    return { starters: listIn<unknown>(await this.hostCall(this.needHost(userId, hostId), "GET", "/host/v1/text-starters"), "starters") ?? [] };
  }

  /** Downloads a text starter at its pinned revision, with the user's Hugging Face token when one is saved. A shared host needs an administrator. */
  async downloadTextStarter(actor: User, hostId: string, starterId: string, body?: unknown): Promise<unknown> {
    const ep = this.manageable(actor, hostId);
    const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
    return this.hostCall(ep, "POST", `/host/v1/text-starters/${encodeURIComponent(starterId)}/download`, folderField(b), this.hubHeader(actor.id, "huggingface"));
  }

  /**
   * Makes a starter recipe on a host: it downloads the parts not there yet,
   * with the user's hub token when one is saved, and confirms the recipe,
   * which becomes an offering. Again, it gives back the same recipe. A
   * shared host needs an administrator.
   */
  async installStarter(actor: User, hostId: string, starterId: string, body?: unknown): Promise<unknown> {
    const ep = this.manageable(actor, hostId);
    const all = listIn<{ id?: string; parts?: { source?: string; present?: boolean }[] }>(await this.hostCall(ep, "GET", "/host/v1/starters"), "starters") ?? [];
    const starter = all.find((s) => s.id === starterId);
    if (!starter) throw new Error(`${ep.name} has no starter ${starterId}`);
    const hubs = new Set((starter.parts ?? []).filter((p) => !p.present).map((p) => p.source));
    const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
    const folder = folderField(b);
    const result = await this.hostCall(ep, "POST", `/host/v1/starters/${encodeURIComponent(starterId)}/install`, folder.folder ? folder : undefined, this.partsTokens(actor.id, hubs));
    await this.rediscover(actor, hostId);
    return result;
  }

  /**
   * Changes a host's image library: confirm or ignore a proposal, download
   * its missing parts, change it (swap a part within its role and slot, add
   * or remove a LoRA, defaults, rename, create tiers), copy it, or delete it, which keeps
   * every part another recipe uses. A shared host needs an administrator.
   * Confirmed recipes become image offerings at once.
   */
  async recipe(actor: User, hostId: string, recipeId: string, action: { do: "confirm" | "ignore" | "download-parts" | "delete" } | { do: "change"; change: Record<string, unknown> } | { do: "copy"; name: string } | { do: "copy-to"; host: string; check?: boolean; folder?: string }): Promise<unknown> {
    if (action.do === "copy-to") return this.copyRecipe(actor, hostId, recipeId, String(action.host ?? ""), { check: action.check === true, ...folderField(action as Record<string, unknown>) });
    const ep = this.manageable(actor, hostId);
    const path = `/host/v1/recipes/${encodeURIComponent(recipeId)}`;
    const result = action.do === "delete" ? await this.hostCall(ep, "DELETE", path, undefined, undefined, DELETE_TIMEOUT)
      : action.do === "change" ? await this.hostCall(ep, "PATCH", path, action.change)
        : action.do === "copy" ? await this.hostCall(ep, "POST", `${path}/copy`, { name: action.name })
          : action.do === "download-parts" ? await this.hostCall(ep, "POST", `${path}/download-parts`, undefined, await this.partsHeader(actor.id, ep, path))
            : await this.hostCall(ep, "POST", `${path}/${action.do}`);
    // A recipe deleted here leaves a tombstone, like a deleted copy, so lists skip it at once.
    const gone = action.do === "delete" ? this.offerings(actor.id, hostId).find((o) => o.modelId === `recipe/${recipeId}`) : undefined;
    if (gone) this.removeOffering(actor, gone.id);
    await this.rediscover(actor, hostId);
    return result;
  }

  /**
   * Copies an image model to another host (host/API.md, "Copying a model to another host"): the source host
   * exports it, the target makes it and downloads the files it can from their hubs, and the rest are carried here,
   * one 32 MiB piece at a time and never written to disk, from the source's models folder into the target's
   * uploads. `check` only asks the target where each file would come from. Copying again carries on. Both hosts
   * must be ones the actor manages.
   */
  /** `folder`: the target's models folder for the files it downloads or receives; absent, the one with the most free space. */
  async copyRecipe(actor: User, fromId: string, recipeId: string, toId: string, opts: { check?: boolean; folder?: string } = {}): Promise<unknown> {
    const from = this.manageable(actor, fromId);
    const to = this.manageable(actor, toId);
    if (from.id === to.id) throw new Error("choose another host to copy it to");
    const bundle = await this.hostCall(from, "GET", `/host/v1/recipes/${encodeURIComponent(recipeId)}/export`).catch((e: HostRefused) => {
      throw e.code === "not_found" && !/recipe/i.test(e.message) ? new HostRefused("refused", `Update ${from.name} to copy its models.`) : e;
    }) as { files?: { origin?: { source?: string } | null }[] };
    const hubs = new Set((bundle.files ?? []).map((f) => f.origin?.source));
    const result = await this.hostCall(to, "POST", "/host/v1/recipes/import", { ...bundle, ...(opts.check ? { check: true } : {}), ...(opts.folder ? { folder: opts.folder } : {}) }, this.partsTokens(actor.id, hubs), 120_000).catch((e: HostRefused) => {
      throw e.code === "not_found" ? new HostRefused("refused", `Update ${to.name} to copy models to it.`) : e;
    }) as { copies?: { file: string; name: string; size: number; to: string }[] };
    if (opts.check) return result;
    for (const c of result.copies ?? []) void this.carry(from, to, c, opts.folder);
    await this.rediscover(actor, toId);
    return result;
  }

  /** Files lyricad carries, or carried, from one host to another, by the target's upload: the source's name, and why it stopped. */
  private readonly carrying = new Map<string, { from: string; error?: string }>();

  /** Copied files the target wouldn't start to take (no room, say), listed among its downloads as failed ones, by target host and ID, until copied again or cleared. */
  private readonly refusedCopies = new Map<string, { id: string; state: string; path: string } & Record<string, unknown>>();
  private refusedOn(hostId: string) {
    return [...this.refusedCopies].flatMap(([k, r]) => (k.startsWith(`${hostId}/`) ? [r] : []));
  }

  /**
   * Carries one file from a host's models folder to another host's uploads: each piece read from the source and
   * passed on as it came, five tries a piece. Stopped, the upload waits on the target: copying again carries on.
   */
  private async carry(from: Endpoint, to: Endpoint, c: { file: string; name: string; size: number }, folder?: string): Promise<void> {
    let d: { id: string; received: number; state: string };
    const refused = this.refusedOn(to.id).find((r) => r.path === `lyrica/upload/${c.name}`);
    try {
      d = (await this.hostCall(to, "POST", "/host/v1/uploads", { name: c.name, size: c.size, ...(folder ? { folder } : {}) })) as typeof d;
    } catch (e) {
      const { id } = refused ?? { id: `refused-${randomUUID()}` };
      this.refusedCopies.set(`${to.id}/${id}`, {
        id, source: "upload", repo: null, url: null, path: `lyrica/upload/${c.name}`, size: c.size, received: 0, state: "failed", verified: null,
        error: (e as Error).message, startedAt: new Date().toISOString(), ...(folder ? { folder } : {}), copyFrom: from.name,
      });
      return;
    }
    if (refused) this.refusedCopies.delete(`${to.id}/${refused.id}`);
    const key = `${to.id}/${d.id}`;
    if (this.carrying.has(key) && !this.carrying.get(key)!.error && d.state === "uploading") return;
    this.carrying.set(key, { from: from.name });
    let tries = 0;
    while (d.state === "uploading" && d.received < c.size) {
      try {
        const q = new URLSearchParams({ file: c.file, offset: String(d.received), length: String(CARRY_PIECE) });
        const piece = await this.hostBytes(from, `/host/v1/parts/content?${q}`);
        d = (await this.hostCall(to, "PUT", `/host/v1/uploads/${d.id}?offset=${d.received}`, piece, { "content-type": "application/octet-stream" }, 120_000)) as typeof d;
        tries = 0;
      } catch (e) {
        if (++tries >= 5) {
          this.carrying.set(key, { from: from.name, error: (e as Error).message });
          return;
        }
        // The target says where it stands, so the next try starts from there.
        const now = listIn<typeof d>(await this.hostCall(to, "GET", "/host/v1/downloads").catch(() => ({})), "downloads")?.find((x) => x.id === d.id);
        if (now) d = now;
      }
    }
    this.carrying.set(key, { from: from.name });
  }

  /** A host's answer as bytes: a piece of a file it reads out. */
  private async hostBytes(ep: Endpoint, path: string): Promise<Uint8Array> {
    const res = await this.fetchFor(ep)!(`${hostOrigin(ep.addresses![0]!)}${path}`, { signal: AbortSignal.timeout(120_000) }).catch(() => {
      throw new HostRefused("unreachable", `${ep.name} can't be reached.`);
    });
    const err = await hostError(res);
    if (err) throw new HostRefused(err.code, err.message);
    if (!res.ok) throw new HostRefused("error", `${ep.name} answered ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  }

  /**
   * Host management passed through as the host defines it: loading,
   * unloading and pinning models, GPU settings and placements, scanning.
   * Only these paths; a shared host needs an administrator.
   */
  async manageHost(actor: User, hostId: string, method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<unknown> {
    if (!MANAGE.some((re) => re.test(path.split("?")[0]!))) throw new Error(`${path} isn't host management Lyrica passes on`);
    const removeTranslation = method === "DELETE" && path.split("?")[0] === "/host/v1/starters/headless-koharu";
    const load = method === "POST" && /^\/host\/v1\/models\/(load|reload|pin)$/.test(path.split("?")[0]!);
    const result = await this.hostCall(this.manageable(actor, hostId), method, path, body, undefined, removeTranslation ? DELETE_TIMEOUT : load ? LOAD_TIMEOUT : undefined);
    // Koharu requires every part. If the host kept all of them (e.g. installed by hand), it still serves the model.
    if (removeTranslation && listIn<string>(result, "deleted")?.length) {
      const removed = this.offerings(actor.id, hostId).find((o) => o.modelId === "koharu");
      if (removed) this.removeOffering(actor, removed.id);
    }
    // A saved, changed or restored workflow changes its recipes: the image lists read them again.
    if (method !== "GET" && WORKFLOWS.test(path.split("?")[0]!) && !path.endsWith("/import")) await this.rediscover(actor, hostId);
    return result;
  }

  /**
   * A host model's placement and serving settings (host/API.md), with the
   * context length it is served with, its maximum, the KV cache at that
   * context, and what the model's card recommends. Anyone who can use the
   * host may read them.
   */
  async servingSettings(userId: string, offeringId: string): Promise<ServingEntry> {
    const { endpoint, offering } = this.hostOffering(userId, offeringId);
    return this.hostCall(endpoint, "GET", `/host/v1/models/settings?${new URLSearchParams({ model: offering.modelId })}`) as Promise<ServingEntry>;
  }

  /**
   * Saves a host model's settings, whole; the host refuses a placement that
   * can't work, with the reason, and a stretch above the one the card
   * documents unless `anyway`. The served context becomes the offering's
   * context window at once. A shared host needs an administrator.
   */
  async setServingSettings(actor: User, offeringId: string, settings: Record<string, unknown>, opts: { anyway?: boolean } = {}): Promise<unknown> {
    const { endpoint, offering } = this.hostOffering(actor.id, offeringId);
    this.manageable(actor, endpoint.id);
    const entry = await this.hostCall(endpoint, "PUT", "/host/v1/models/settings", { model: offering.modelId, settings, ...(opts.anyway ? { anyway: true } : {}) });
    await this.rediscover(actor, endpoint.id);
    return entry;
  }

  /**
   * Looks up a host model's recommended settings on its card, through the
   * host's fetch service: from the repository it was downloaded from, the
   * one its GGUF names, or `repo` (owner/name, modelscope:owner/name or a
   * link). Only the repository's name leaves the host, with the user's hub
   * token for that hub. A shared host needs an administrator.
   */
  async lookupRecommended(actor: User, offeringId: string, repo?: string): Promise<ServingEntry> {
    const { endpoint, offering } = this.hostOffering(actor.id, offeringId);
    this.manageable(actor, endpoint.id);
    const hub: Hub = repo && /^(modelscope:|https?:\/\/(www\.)?modelscope\.cn\/)/.test(repo.trim()) ? "modelscope" : "huggingface";
    // The token says which hub it is for, so the host never sends it to the other.
    const token = this.hubHeader(actor.id, hub);
    return this.hostCall(endpoint, "POST", "/host/v1/models/lookup", { model: offering.modelId, ...(repo ? { repo } : {}) },
      token ? { ...token, "x-hub": hub } : undefined, 60_000) as Promise<ServingEntry>;
  }

  /**
   * The hosts a thread's download tools may download to: the ones the user
   * can manage, and none at all for a private or local-only thread, since a
   * download is an outside call.
   */
  downloadHosts(actor: User, ctx: CallContext): { id: string; name: string }[] {
    if (isRestricted(ctx)) return [];
    const admin = !!this.users.get(actor.id)?.admin;
    return this.allowed(ctx)
      .filter(({ endpoint }) => endpoint.api === "host" && (!endpoint.shared || admin))
      .map(({ endpoint }) => ({ id: endpoint.id, name: endpoint.name }));
  }

  /**
   * The host text models a thread's `models` tool may name: on hosts the
   * user can manage, and none at all for a private or local-only thread,
   * since a lookup is an outside call.
   */
  hostCopies(actor: User, ctx: CallContext): { offering: string; name: string; host: string }[] {
    if (isRestricted(ctx)) return [];
    const admin = !!this.users.get(actor.id)?.admin;
    return this.allowed(ctx)
      .filter(({ endpoint }) => endpoint.api === "host" && (!endpoint.shared || admin))
      .flatMap(({ endpoint, offerings }) => offerings
        .filter((o) => o.status === "listed" && !o.recipe && !o.embedding && !o.rerank && !o.transcribe && !o.speak && !o.image && !o.translates)
        .map((o) => ({ offering: o.id, name: o.displayName ?? o.identity?.basename ?? o.modelId.split("/").pop()!.replace(/\.gguf$/, ""), host: endpoint.name })));
  }

  /**
   * LM Studio models on the user's own network, which a thread's `models`
   * tool may load again with another context: none for a private or
   * local-only thread, like hostCopies.
   */
  /**
   * The model hosts whose custom workflows a thread's `models` tool may read and change: those the actor
   * manages (an administrator for a shared one) that run ComfyUI workflows; none for a private or local-only thread.
   */
  workflowHosts(actor: User, ctx: CallContext): { id: string; name: string }[] {
    if (isRestricted(ctx)) return [];
    const admin = !!this.users.get(actor.id)?.admin;
    return this.allowed(ctx)
      .filter(({ endpoint, offerings }) => endpoint.api === "host" && (!endpoint.shared || admin) && offerings.some((o) => o.recipe))
      .map(({ endpoint }) => ({ id: endpoint.id, name: endpoint.name }));
  }

  localCopies(actor: User, ctx: CallContext): { offering: string; name: string; host: string }[] {
    if (isRestricted(ctx)) return [];
    const admin = !!this.users.get(actor.id)?.admin;
    return this.allowed(ctx)
      .filter(({ endpoint }) => endpoint.kind === "local" && endpoint.api !== "host" && !isPlan(endpoint.api) && (!endpoint.shared || admin))
      .flatMap(({ endpoint, offerings }) => offerings
        .filter((o) => o.status === "listed" && o.lmStudio && !o.embedding && !o.rerank && !o.transcribe && !o.speak && !o.image && !o.translates)
        .map((o) => ({ offering: o.id, name: modelName(o), host: endpoint.name })));
  }

  /** An LM Studio model's loaded context and its maximum; null when its server isn't LM Studio. */
  async localContext(userId: string, offeringId: string): Promise<{ served?: number; max?: number } | null> {
    const o = this.offering(userId, offeringId);
    if (!o || o.endpoint.kind !== "local" || o.endpoint.api === "host" || isPlan(o.endpoint.api)) return null;
    const lm = await lmStudioModels(o.endpoint.baseUrl, o.endpoint.apiKey);
    const m = lm && lmStudioModel(lm, o.offering.modelId);
    return m ? { ...(m.instances[0]?.context ? { served: m.instances[0].context } : {}), ...(m.maxContext ? { max: m.maxContext } : {}) } : null;
  }

  /**
   * Reads again what a model host or LM Studio says of a model before a request.
   * A host's served context, Parallel and vision change with each load, and an
   * automatic context fits what else is on the GPUs. From LM Studio: the context
   * it is loaded with, whether it has vision, and how it thinks. Each is kept
   * when it changed, so a load made in LM Studio itself is planned by from the
   * next request, and a model stored before discovery read vision or thinking
   * sees and thinks from then on. An unloaded model keeps its context. Nothing happens for other
   * servers, or when the server doesn't answer within `timeoutMs`.
   */
  async refreshServed(userId: string, offeringId: string, timeoutMs = 1500): Promise<void> {
    const o = this.offering(userId, offeringId);
    if (!o) return;
    if (o.endpoint.api === "host" && !o.offering.recipe) {
      const m = (await this.hostTextModels(o.endpoint, timeoutMs)).find((x) => x.modelId === o.offering.modelId);
      const found = m && JSON.stringify(factsOf(m));
      const update = (db: UserDb) => { if (found) db.prepare("UPDATE offerings SET found = ? WHERE id = ? AND found <> ?").run(found, offeringId, found); };
      if (o.endpoint.shared) update(this.store.self());
      else this.store.withUser(userId, update);
      return;
    }
    if (!o.offering.lmStudio) return;
    const lm = await lmStudioModels(o.endpoint.baseUrl, o.endpoint.apiKey, timeoutMs);
    const m = lm && lmStudioModel(lm, o.offering.modelId);
    if (!m) return;
    const served = m.instances[0]?.context;
    const parallel = m.instances[0]?.parallel;
    const update = (db: UserDb) => {
      const row = db.prepare("SELECT found FROM offerings WHERE id = ?").get(offeringId) as { found: string } | undefined;
      const found = row && JSON.parse(row.found) as DiscoveredModel;
      if (!found) return;
      const next: DiscoveredModel = { ...found, ...(served ? { servedContext: served } : {}), ...(parallel ? { servedParallel: parallel } : {}), ...(m.vision !== undefined ? { vision: m.vision } : {}) };
      if (m.reasoning) {
        next.reasoning = m.reasoning.levels;
        if (m.reasoning.canTurnOff) delete next.alwaysThinks;
        else next.alwaysThinks = true;
      }
      if (next.servedContext !== found.servedContext || next.servedParallel !== found.servedParallel || next.vision !== found.vision || String(next.reasoning) !== String(found.reasoning) || next.alwaysThinks !== found.alwaysThinks) db.prepare("UPDATE offerings SET found = ? WHERE id = ?").run(JSON.stringify(next), offeringId);
    };
    if (o.endpoint.shared) update(this.store.self());
    else this.store.withUser(userId, update);
  }

  /** Local endpoints read again since this daemon started (`rereadLocal`). */
  private reread = new Set<string>();

  /**
   * Reads the user's local endpoints again, once per daemon run, so what
   * discovery has learned to read since an offering was stored reaches it.
   * A shared endpoint is read as an administrator. Cloud and plan endpoints
   * aren't: their lists are long and rate limited. A server that doesn't
   * answer is tried again at the next user's unlock.
   */
  async rereadLocal(actor: User): Promise<void> {
    const admin = this.users.all().find((u) => u.admin);
    for (const ep of this.endpoints(actor.id)) {
      if (ep.kind !== "local" || isPlan(ep.api) || this.reread.has(ep.id)) continue;
      const as = ep.shared ? admin : actor;
      if (!as) continue;
      this.reread.add(ep.id);
      await this.discover(as, ep.id).catch(() => this.reread.delete(ep.id));
    }
  }

  /** When each endpoint's list was last read this run, by discovery or `rereadDaily`. */
  private readonly readAt = new Map<string, number>();
  private readingDaily?: Promise<void>;

  /**
   * Reads again, one at a time, every endpoint whose list hasn't been read
   * for a day, for each unlocked user with Read model lists daily on: their
   * own endpoints, and the shared ones when they are an administrator. Only
   * the list is read, never a model: one no longer listed is marked missing,
   * as by Refresh, and goes to Clean up when it's gone. Paused and signed-out
   * endpoints wait. One that doesn't answer is tried again a day later.
   */
  rereadDaily(now = Date.now()): Promise<void> {
    this.readingDaily ??= (async () => {
      for (const u of this.users.all()) {
        if (!this.keyring.hasUserKey(u.id) || !this.readDaily(u.id)) continue;
        for (const ep of this.endpoints(u.id)) {
          if (ep.pausedAt || ep.signedOut || (ep.shared && !u.admin) || now - (this.readAt.get(ep.id) ?? 0) < DAY) continue;
          this.readAt.set(ep.id, now);
          await this.rediscover(u, ep.id);
        }
      }
    })().finally(() => { this.readingDaily = undefined; });
    return this.readingDaily;
  }

  /**
   * Loads an LM Studio model again with another context, for everyone using
   * it, then reads the endpoint again so the offering plans by it. A shared
   * endpoint needs an administrator; LM Studio's own refusal is the error.
   */
  async loadLocalContext(actor: User, offeringId: string, contextLength: number): Promise<void> {
    const o = this.offering(actor.id, offeringId);
    if (!o || o.endpoint.kind !== "local" || o.endpoint.api === "host" || isPlan(o.endpoint.api)) throw new NoModel(`no model ${offeringId} on LM Studio`);
    if (o.endpoint.shared && !this.users.get(actor.id)?.admin) throw new Forbidden("only an administrator can reload a model on a shared endpoint");
    const lm = await lmStudioModels(o.endpoint.baseUrl, o.endpoint.apiKey);
    const m = lm && lmStudioModel(lm, o.offering.modelId);
    if (!m) throw new Error(`${o.endpoint.name} isn't LM Studio, so its context can't be changed from here`);
    await lmStudioLoad(o.endpoint.baseUrl, o.endpoint.apiKey, m, contextLength);
    await this.rediscover(actor, o.endpoint.id);
  }

  /** Applies a host model's saved settings now (Reload now). A shared host needs an administrator. */
  async reloadModel(actor: User, offeringId: string): Promise<unknown> {
    const { endpoint, offering } = this.hostOffering(actor.id, offeringId);
    this.manageable(actor, endpoint.id);
    const loaded = await this.hostCall(endpoint, "POST", "/host/v1/models/reload", { model: offering.modelId }, undefined, LOAD_TIMEOUT);
    // The host reports a saved context, vision or Parallel once it has loaded with them.
    await this.rediscover(actor, endpoint.id);
    return loaded;
  }

  private hostOffering(userId: string, offeringId: string): { endpoint: Endpoint; offering: Offering } {
    const o = this.offering(userId, offeringId);
    if (!o || o.endpoint.api !== "host") throw new NoModel(`no model ${offeringId} on a model host`);
    if (o.offering.recipe) throw new Error("an image recipe has no serving settings");
    return o;
  }

  /** A host's dashboard (a shared host's only for an administrator), opened directly (it has its own password away from the machine), at the address it last answered on. */
  hostDashboard(actor: User, hostId: string): string {
    const origins = (this.manageable(actor, hostId).addresses ?? []).map(hostOrigin);
    const last = this.reached.get(hostId);
    return `${last && origins.includes(last) ? last : origins[0]}/`;
  }

  /** A host the actor may manage: any they can see, but a shared one only as an administrator. */
  private manageable(actor: User, hostId: string): Endpoint {
    const ep = this.needHost(actor.id, hostId);
    if (ep.shared && !this.users.get(actor.id)?.admin) throw new Forbidden("only an administrator can manage a shared model host");
    return ep;
  }

  /** The tokens for a recipe's missing parts: the hubs they come from. */
  private async partsHeader(userId: string, ep: Endpoint, path: string): Promise<Record<string, string> | undefined> {
    const r = (await this.hostCall(ep, "GET", path)) as { parts?: { missing?: { source?: string } | null }[] };
    return this.partsTokens(userId, new Set((r.parts ?? []).map((p) => p.missing?.source)));
  }

  /**
   * Parts from several hubs: Hugging Face's token (else ModelScope's) as x-hub-token, and Civitai's apart as
   * x-civitai-token, so the host sends each only to its own hub's parts.
   */
  private partsTokens(userId: string, hubs: Set<string | undefined>): Record<string, string> | undefined {
    const hub = hubs.has("huggingface") ? "huggingface" : hubs.has("modelscope") ? "modelscope" : undefined;
    const civitai = hubs.has("civitai") ? this.tokenFor(userId, "civitai") : undefined;
    const headers = { ...(hub ? this.hubHeader(userId, hub) : {}), ...(civitai ? { "x-civitai-token": civitai } : {}) };
    return Object.keys(headers).length ? headers : undefined;
  }

  private hubHeader(userId: string, hub: string): Record<string, string> | undefined {
    const token = this.tokenFor(userId, hub);
    return token ? { "x-hub-token": token } : undefined;
  }

  // --- Sampling ---

  /**
   * An offering's settings for one user, with where each comes from: the
   * shared offering's values (self.db), then the user's own (user.db), which
   * win. Unset values are absent and never sent. Also its context window and
   * where that comes from.
   */
  offeringSettings(userId: string, offeringId: string): {
    /** Personal default for requests to a host copy with a refusal direction. */
    ablate?: boolean;
    values: AnswerSettings; sources: Partial<Record<keyof AnswerSettings, SettingSource>>;
    /** A shared offering's values for everyone, those the user's own win over included; absent on their own offering. */
    shared?: AnswerSettings;
    /** Saved values this endpoint's API doesn't take, so they aren't sent. */
    dropped: (keyof AnswerSettings)[];
    /** The sampling the model reports as its own, which applies where nothing is set; absent where it reports none. */
    defaults: ModelDefaults;
    /** "assumed" when nothing says how long the window is (DEFAULT_CONTEXT). */
    contextWindow: { value: number; source: "host" | "hand" | "discovered" | "assumed" };
  } {
    const o = this.offering(userId, offeringId);
    if (!o) throw new NoModel(`no model ${offeringId}`);
    const read = (db: UserDb) => {
      const row = db.prepare("SELECT settings FROM offering_settings WHERE offering = ?").get(offeringId) as { settings: string } | undefined;
      return row ? (JSON.parse(row.settings) as AnswerSettings & { ablate?: boolean }) : {};
    };
    const shared = o.endpoint.shared ? read(this.store.self()) : {};
    const { ablate, ...yours } = this.store.withUser(userId, read);
    const values: AnswerSettings = { ...shared, ...yours };
    // A voice is chosen per language: yours for one language leaves the shared one for another.
    if (shared.voices && yours.voices) values.voices = { ...shared.voices, ...yours.voices };
    const sources = Object.fromEntries(ANSWER_SETTINGS.filter((k) => values[k] !== undefined).map((k) => [k, k in yours ? "yours" : "shared"]));
    const db = o.endpoint.shared ? this.store.self() : undefined;
    const raw = (db ? db.prepare("SELECT found, hand FROM offerings WHERE id = ?").get(offeringId)
      : this.store.withUser(userId, (u) => u.prepare("SELECT found, hand FROM offerings WHERE id = ?").get(offeringId))) as { found: string; hand: string };
    const hand = JSON.parse(raw.hand).contextWindow as number | undefined;
    const found = JSON.parse(raw.found).contextWindow as number | undefined;
    const served = JSON.parse(raw.found).servedContext as number | undefined;
    const accepted = acceptedSettings(o.endpoint);
    return {
      ...(o.endpoint.api === "host" && o.offering.ablate ? { ablate: ablate ?? true } : {}),
      values, sources, ...(o.endpoint.shared ? { shared } : {}), dropped: ANSWER_SETTINGS.filter((k) => values[k] !== undefined && !accepted.includes(k)),
      defaults: (JSON.parse(raw.found).defaults as ModelDefaults | undefined) ?? {},
      contextWindow: served ? { value: served, source: "host" } : hand ? { value: hand, source: "hand" } : found ? { value: found, source: "discovered" } : { value: DEFAULT_CONTEXT, source: "assumed" },
    };
  }

  /**
   * Saves settings for an offering. `shared` sets a shared offering's values
   * for everyone (administrators only); `mine` sets the user's own: for their
   * offering, or over a shared one's for them alone. null clears a value.
   */
  setOfferingSettings(actor: User, offeringId: string, change: Record<string, unknown>, scope: "shared" | "mine" = "mine"): void {
    const o = this.offering(actor.id, offeringId);
    if (!o) throw new NoModel(`no model ${offeringId}`);
    const { ablate, ...sampling } = change;
    const checked: Record<string, unknown> = checkSettings(sampling);
    if (ablate !== undefined) {
      if (scope !== "mine" || o.endpoint.api !== "host" || !o.offering.ablate) throw new Error("Refusal ablation needs a personal setting on a supported model.");
      if (ablate !== null && typeof ablate !== "boolean") throw new Error("ablate is true, false or null");
      checked.ablate = ablate;
    }
    if (scope === "shared" && !o.endpoint.shared) throw new Error("only a shared model has shared settings");
    if (scope === "shared" && !this.users.get(actor.id)?.admin) throw new Forbidden("only an administrator can change a shared model's settings");
    const apply = (db: UserDb) => {
      const row = db.prepare("SELECT settings FROM offering_settings WHERE offering = ?").get(offeringId) as { settings: string } | undefined;
      const next: Record<string, unknown> = row ? JSON.parse(row.settings) : {};
      for (const [k, v] of Object.entries(checked)) if (v === null) delete next[k];
        // A voice given for one language leaves the others: voices never sent stay unset here, so the shared ones show through.
        else next[k] = k === "voices" ? { ...(next[k] as object | undefined), ...(v as object) } : v;
      if (Object.keys(next).length) db.prepare("INSERT OR REPLACE INTO offering_settings (offering, settings) VALUES (?, ?)").run(offeringId, JSON.stringify(next));
      else db.prepare("DELETE FROM offering_settings WHERE offering = ?").run(offeringId);
    };
    if (scope === "shared") apply(this.store.self()); else this.store.withUser(actor.id, apply);
  }

  // --- Model hosts ---

  /**
   * Pairs a model host (host/PAIRING.md) from its addresses and the code its
   * dashboard shows, and pins its key. Hosts are always local. A shared host
   * needs an administrator; a personal one is visible to its user only.
   * With `endpointId`, pairs an existing host again (its key changed),
   * keeping every ID.
   */
  async pairHost(actor: User, input: { name: string; addresses: string[]; code: string }, opts: { shared?: boolean; endpointId?: string } = {}): Promise<Endpoint> {
    checkName(input.name);
    const addresses = checkAddresses(input.addresses);
    const existing = opts.endpointId ? this.endpoint(actor.id, opts.endpointId) : undefined;
    if (opts.endpointId && existing?.api !== "host") throw new Error(`no model host ${opts.endpointId}`);
    const shared = existing ? existing.shared : !!opts.shared;
    if (shared && !this.users.get(actor.id)?.admin) throw new Forbidden("only an administrator can pair a shared model host");
    // Before pairing, so a taken name doesn't use up the code and leave the host pinned while Lyrica pins nothing.
    if (!existing && this.endpoints(actor.id).some((e) => e.name === input.name && e.shared === shared)) throw new Error(`endpoint ${input.name} already exists`);
    const name = selfName(this.store.self());
    const paired = await pair(lyricaIdentity(this.store.self(), name), addresses, input.code, `${name} (${input.name})`);
    const baseUrl = `${hostOrigin(addresses[0]!)}/v1`;
    const id = existing?.id ?? randomUUID();
    this.store.place(actor, shared, (db) => {
      if (existing) {
        db.prepare("UPDATE endpoints SET addresses = ?, pin = ?, base_url = ?, down_since = NULL WHERE id = ?").run(JSON.stringify(addresses), paired.fingerprint, baseUrl, id);
        return;
      }
      if (db.prepare("SELECT 1 FROM endpoints WHERE name = ?").get(input.name)) throw new Error(`endpoint ${input.name} already exists`);
      db.prepare("INSERT INTO endpoints (id, name, kind, api, base_url, api_key, created_at, addresses, pin) VALUES (?, ?, 'local', 'host', ?, NULL, ?, ?, ?)")
        .run(id, input.name, baseUrl, new Date().toISOString(), JSON.stringify(addresses), paired.fingerprint);
    });
    if (!shared) this.store.withUser(actor.id, (db) => this.store.index(actor.id, db));
    this.health.delete(id);
    this.unpaired.delete(id);
    return this.endpoint(actor.id, id)!;
  }

  /** Changes a host's addresses. Trust stays with its key, and its IDs stay as they are. */
  setHostAddresses(actor: User, id: string, addresses: string[]): Endpoint {
    const list = checkAddresses(addresses);
    this.store.write(actor, id, (db) => {
      if ((db.prepare("SELECT api FROM endpoints WHERE id = ?").get(id) as { api: string }).api !== "host") throw new Error("only a model host has addresses");
      db.prepare("UPDATE endpoints SET addresses = ?, base_url = ? WHERE id = ?").run(JSON.stringify(list), `${hostOrigin(list[0]!)}/v1`, id);
    });
    this.health.delete(id);
    return this.endpoint(actor.id, id)!;
  }

  /** Makes this server's identity now if it has none yet, so a settings backup can carry it. */
  ensureIdentity(): void {
    lyricaIdentity(this.store.self(), selfName(this.store.self()));
  }

  /** Lets go of every host's connection and health, after a settings import changed endpoints or this server's identity: each is made again at its next call. */
  forgetHosts(): void {
    this.fetches.clear();
    this.health.clear();
    this.unpaired.clear();
  }

  /** The fetch that reaches a host over mutual TLS with its pinned key; undefined for a plain endpoint. */
  fetchFor(ep: Endpoint): typeof fetch | undefined {
    if (ep.api !== "host") return undefined;
    const key = `${ep.id}\u0000${ep.fingerprint}\u0000${(ep.addresses ?? []).join(",")}`;
    let f = this.fetches.get(key);
    if (!f) {
      f = hostFetch(lyricaIdentity(this.store.self(), selfName(this.store.self())), { addresses: ep.addresses ?? [], pin: ep.fingerprint ?? "" }, (_, code) => {
        this.reportDown(ep.id);
        if (code === "unpaired") this.unpaired.add(ep.id);
      }, (origin) => this.reached.set(ep.id, origin));
      this.fetches.set(key, f);
    }
    return f;
  }

  /** A host's status (host/API.md): GPUs, roles, loaded and pinned models, VRAM, queue. Anyone who can use the host may read it. */
  async hostStatus(userId: string, id: string): Promise<unknown> {
    return this.hostCall(this.needHost(userId, id), "GET", "/host/v1/status");
  }

  /**
   * An endpoint's state for the Models page, within a budget: one the router
   * saw down in the last HEALTH_MS isn't asked again, and nothing waits more
   * than `budgetMs`, so a host that's off doesn't hold the page; a host
   * that is updating is asked anyway: every look marks it down, so the
   * cache would hold the page on one step of the update. A cloud
   * endpoint whose provider would be probed is asked at most every
   * CLOUD_PAGE_PROBE_MS — its last answer stands in between — so the shell's
   * 30 s poll of this page doesn't spend a real request on it more often;
   * local endpoints and plans (which answer from their sign-in, no request)
   * keep HEALTH_MS.
   */
  async pageStatus(userId: string, endpointId: string, budgetMs = 3000): Promise<{ state: "up" | "down"; warning?: string; status?: unknown; error?: string; unpaired?: true }> {
    const ep = this.endpoint(userId, endpointId);
    if (!ep) throw new Error(`no endpoint ${endpointId}`);
    const unpaired = () => (this.unpaired.has(ep.id) ? { unpaired: true as const } : {});
    const h = this.health.get(ep.id);
    // A host that is updating or moving its models folder is asked every time, so the page follows its steps and sees it back.
    const away = this.awayStatus.get(ep.id);
    if (h && !h.up && Date.now() - h.at < HEALTH_MS && !(away && updating(away.status))) {
      return away ? { state: "down", status: away.status } : { state: "down", error: `${ep.name} is down`, ...unpaired() };
    }
    // A cloud endpoint that would be probed over the network keeps its last answer, up or down, for CLOUD_PAGE_PROBE_MS.
    if (h && ep.kind === "cloud" && !isPlan(ep.api) && Date.now() - h.at < CLOUD_PAGE_PROBE_MS) {
      return h.up ? { state: "up", ...unpaired() } : { state: "down", error: `${ep.name} is down`, ...unpaired() };
    }
    const warning = ep.kind === "local" ? Promise.race([localWarning(ep), new Promise<undefined>((r) => setTimeout(() => r(undefined), budgetMs).unref())]) : undefined;
    if (ep.api !== "host") {
      const state = await this.answers(userId, ep, budgetMs);
      this.seen(ep, state === "up", userId);
      const w = await warning;
      return w ? { state, warning: w } : { state };
    }
    try {
      const status = await this.hostCall(ep, "GET", "/host/v1/status", undefined, undefined, budgetMs);
      this.unpaired.delete(ep.id);
      // Updating counts as down: it pauses and restarts on its way.
      const state = (status as { state?: string }).state === "running" && !updating(status) ? "up" : "down";
      if (state === "up") this.awayStatus.delete(ep.id); else this.awayStatus.set(ep.id, { status, at: Date.now() });
      this.seen(ep, state === "up", userId);
      const w = await warning;
      return { state, status, ...(w ? { warning: w } : {}) };
    } catch (e) {
      this.seen(ep, false, userId);
      // A host restarts while it updates: the page keeps showing the update, until it has been silent too long for a restart.
      const prior = this.awayStatus.get(ep.id);
      if (prior && updating(prior.status) && Date.now() - prior.at < UPDATE_SILENCE_MS) return { state: "down", status: prior.status };
      this.awayStatus.delete(ep.id);
      return { state: "down", error: (e as Error).message, ...unpaired() };
    }
  }

  /** Pauses, resumes or restarts a host, and answers its whole status after. A shared host needs an administrator. */
  async hostControl(actor: User, id: string, action: "pause" | "resume" | "restart"): Promise<unknown> {
    const ep = this.needHost(actor.id, id);
    if (ep.shared && !this.users.get(actor.id)?.admin) throw new Forbidden("only an administrator can manage a shared model host");
    if (!["pause", "resume", "restart"].includes(action)) throw new Error("a host can be paused, resumed or restarted");
    await this.hostCall(ep, "POST", `/host/v1/${action}`);
    // The host answers only its state; the page needs its GPUs and models too.
    const status = await this.hostCall(ep, "GET", "/host/v1/status");
    if ((status as { state?: string }).state === "running") {
      this.awayStatus.delete(ep.id);
      this.health.delete(ep.id);
    } else {
      this.awayStatus.set(ep.id, { status, at: Date.now() });
      this.reportDown(ep.id);
    }
    return status;
  }

  /**
   * Asks a model host to update itself to a release, Lyrica's own running one
   * (host/README.md, "Updates"). The host's updater checks the tag again; the
   * host pauses while it updates and reports its progress in its status.
   */
  async hostUpdate(actor: User, id: string, release: { tag?: string; commit: string }): Promise<unknown> {
    const ep = this.needHost(actor.id, id);
    if (ep.shared && !this.users.get(actor.id)?.admin) throw new Forbidden("only an administrator can manage a shared model host");
    if (release.tag !== undefined && !/^update\/[A-Za-z0-9._-]{1,64}$/.test(release.tag)) throw new Error("a host updates to an update/… tag");
    if (!/^[0-9a-f]{40}$/.test(release.commit)) throw new Error("a host updates to a full commit");
    // The commit pins what the tag must point at; alone, it is Lyrica's latest merge.
    await this.hostCall(ep, "POST", "/host/v1/update", { ...(release.tag ? { tag: release.tag } : {}), commit: release.commit });
    const status = await this.hostCall(ep, "GET", "/host/v1/status");
    // It pauses and restarts as it updates: chats go elsewhere meanwhile.
    this.awayStatus.set(ep.id, { status, at: Date.now() });
    this.reportDown(ep.id);
    return status;
  }

  /**
   * Asks a model host to move to another models folder, a path on the host
   * machine (host/README.md, "The models folder"). The host's updater checks
   * the folder as root, pauses the host and restarts it on the new folder.
   */
  /** Changes a host's models folders: the main one, and the extra ones when `extra` is given (host/API.md). */
  async hostModelsFolder(actor: User, id: string, path: string, extra?: { name: string; path: string }[]): Promise<unknown> {
    const ep = this.needHost(actor.id, id);
    if (ep.shared && !this.users.get(actor.id)?.admin) throw new Forbidden("only an administrator can manage a shared model host");
    if (!path.startsWith("/") || extra?.some((e) => !e.path.startsWith("/"))) throw new Error("a models folder is an absolute path on the host machine");
    await this.hostCall(ep, "POST", "/host/v1/models-folder", extra ? { path, extra } : { path });
    const status = await this.hostCall(ep, "GET", "/host/v1/status");
    // It pauses and restarts as its folders change: chats go elsewhere meanwhile.
    this.awayStatus.set(ep.id, { status, at: Date.now() });
    this.reportDown(ep.id);
    return status;
  }

  /**
   * Asks a model host for these engines besides llama.cpp (host/README.md, "Engines"). It serves on while its updater
   * downloads a new one, so it isn't away yet.
   */
  async hostEngines(actor: User, id: string, engines: string[]): Promise<unknown> {
    const ep = this.needHost(actor.id, id);
    if (ep.shared && !this.users.get(actor.id)?.admin) throw new Forbidden("only an administrator can manage a shared model host");
    await this.hostCall(ep, "POST", "/host/v1/engines", { engines });
    return this.hostCall(ep, "GET", "/host/v1/status");
  }

  private needHost(userId: string, id: string): Endpoint {
    const ep = this.endpoint(userId, id);
    if (!ep || ep.api !== "host") throw new NoModel(`no model host ${id}`);
    return ep;
  }

  /** One call to a host's API, with its error as a plain reason. */
  /** A call to a host's management API: a JSON body, or bytes (an upload's piece) sent as they are. */
  private async hostCall(ep: Endpoint, method: string, path: string, body?: unknown, headers?: Record<string, string>, timeoutMs = 30_000): Promise<unknown> {
    const raw = body instanceof Uint8Array;
    const res = await this.fetchFor(ep)!(`${hostOrigin(ep.addresses![0]!)}${path}`, {
      method, signal: AbortSignal.timeout(timeoutMs),
      headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: raw ? (body as unknown as NonNullable<RequestInit["body"]>) : JSON.stringify(body) }),
    }).catch((e: Error) => {
      // A host that can't be reached, or doesn't answer in time, is a plain reason, not an internal error.
      throw new HostRefused("unreachable", `${ep.name} can't be reached${e.name === "TimeoutError" ? " (it didn't answer in time)" : ""}.`);
    });
    const err = await hostError(res);
    if (err) throw new HostRefused(err.code, err.message);
    if (!res.ok) throw new HostRefused("error", `${ep.name} answered ${res.status}`);
    return res.json();
  }

  /** Up when the host answers its status and is running; paused, pausing and restarting count as down. */
  private async hostUp(ep: Endpoint, timeoutMs = 5000): Promise<"up" | "down"> {
    try {
      const res = await this.fetchFor(ep)!(`${hostOrigin(ep.addresses![0]!)}/host/v1/status`, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) return "down";
      return ((await res.json()) as { state?: string }).state === "running" ? "up" : "down";
    } catch {
      return "down";
    }
  }

  /** A host's text models, from its library (host/API.md "Models"). */
  private async hostTextModels(ep: Endpoint, timeoutMs?: number): Promise<DiscoveredModel[]> {
    const list = listIn<{
      id: string; displayName?: string; kind?: string; server?: string; engine?: string; sha256?: string | null; contextLength?: number | null; parallel?: number | null; size?: number; downloaded?: boolean; identity?: ModelIdentity | null; sampling?: Record<string, unknown> | null;
      loras?: { file?: unknown; strength?: unknown }[];
      capabilities?: { dspark?: boolean; ablate?: boolean; tools?: boolean; vision?: boolean; embedding?: boolean; reasoning?: string[] | null; opensThinking?: boolean; efforts?: Record<string, unknown>; transcribe?: boolean; speak?: { voices?: unknown; instruct?: unknown } | null };
    }>(await this.hostCall(ep, "GET", "/host/v1/models", undefined, undefined, timeoutMs), "models");
    if (!list) throw new Error(`${ep.name} didn't return a model list`);
    return list.filter((m) => typeof m?.id === "string" && m.kind !== "image").map((m) => {
      const levels = (m.capabilities?.reasoning ?? []).filter((l) => l !== "off");
      // A thinking switch in the chat template is on or off: one level.
      const reasoning = levels.filter((l): l is "low" | "medium" | "high" => ["low", "medium", "high"].includes(l));
      return {
        modelId: m.id,
        ...(typeof m.displayName === "string" && m.displayName ? { displayName: m.displayName } : {}),
        ...(m.server === "llamacpp" ? { server: "llama.cpp" } : m.server === "vllm" ? { server: "vllm" } : {}),
        ...(m.engine === "maya" || m.engine === "strata" ? { engine: m.engine } : {}),
        ...(m.contextLength ? { servedContext: m.contextLength } : {}),
        ...(m.parallel ? { servedParallel: m.parallel } : {}),
        ...(m.capabilities?.tools !== undefined ? { tools: !!m.capabilities.tools } : {}),
        ...(m.capabilities?.vision !== undefined ? { vision: !!m.capabilities.vision } : {}),
        ...(m.capabilities?.embedding || m.kind === "embedding" ? { embedding: true } : {}),
        ...(m.kind === "rerank" ? { rerank: true } : {}),
        ...(m.kind === "translate" ? { translates: true } : {}),
        ...(m.capabilities?.transcribe || m.kind === "transcribe" ? { transcribe: true } : {}),
        ...(m.capabilities?.speak ? { speak: { voices: hostVoices(m.capabilities.speak.voices), ...(m.capabilities.speak.instruct === true ? { instruct: true as const } : {}) } } : {}),
        ...(levels.length ? { reasoning: reasoning.length ? reasoning : ["medium"] as "medium"[] } : {}),
        // Effort levels with no off (GLM-5.3's template thinks at max without one): off thinks at medium, with a note.
        ...(levels.length && !m.capabilities?.reasoning?.includes("off") ? { alwaysThinks: true } : {}),
        // The template's own words for the levels, so the thinking picker names what the model is given.
        ...(m.capabilities?.efforts ? { levelNames: Object.fromEntries((["low", "medium", "high"] as const).flatMap((l) => typeof m.capabilities!.efforts![l] === "string" ? [[l, m.capabilities!.efforts![l] as string]] : [])) } : {}),
        ...(m.capabilities?.dspark === true ? { dspark: true } : {}),
        ...(m.capabilities?.ablate === true ? { ablate: true } : {}),
        ...(m.capabilities?.opensThinking ? { opensThinking: true } : {}),
        ...(m.sha256 ? { digest: m.sha256 } : {}),
        ...(m.identity ? { identity: m.identity } : {}),
        ...(m.downloaded !== undefined ? { downloaded: !!m.downloaded } : {}),
        ...(m.size ? { size: m.size } : {}),
        ...(m.sampling ? { defaults: modelDefaults((k) => m.sampling![k]) } : {}),
        // The LoRAs it loads (host/API.md "Models"), which a thread may set other strengths for.
        ...(Array.isArray(m.loras) && m.loras.length ? { chatLoras: m.loras.flatMap((l) => typeof l?.file === "string" && typeof l.strength === "number" ? [{ file: l.file, strength: l.strength }] : []) } : {}),
      } as DiscoveredModel;
    });
  }

  /** Everything a host offers: its text models and its confirmed recipes. */
  private async hostModels(ep: Endpoint): Promise<DiscoveredModel[]> {
    const list = await this.hostTextModels(ep);
    // Image and video models are recipes: only confirmed ones become offerings, so a proposal never resolves.
    // A recipe that does nothing Lyrica can ask for isn't one, so it never shows as a chat model.
    const recipes = (listIn<{ id: string; name: string; state: string; does?: string[]; useFor?: Offering["useFor"]; mask?: boolean; references?: number; takesLoras?: unknown; video?: { longestSeconds?: unknown; audio?: unknown } }>(await this.hostCall(ep, "GET", "/host/v1/recipes?state=confirmed").catch(() => []), "recipes") ?? [])
      .filter((r) => r?.state === "confirmed" && r.does?.some((a) => RECIPE_ACTIONS.includes(a))).map((r) => ({
        modelId: `recipe/${r.id}`, recipe: r.name, useFor: r.useFor ?? "both", ...(r.does?.includes("create") ? { image: true } : {}), ...(r.does?.includes("edit") ? { edit: true, ...(typeof r.mask === "boolean" ? { mask: r.mask } : {}) } : {}), ...(r.does?.includes("upscale") ? { upscale: true, ...(r.does.includes("upscale_video") ? { upscalesClips: true } : {}) } : {}),
        ...((r.does?.includes("create") || r.does?.includes("edit")) && typeof r.references === "number" ? { references: r.references } : {}),
        ...(r.does?.includes("video") ? { video: true } : {}), ...(r.does?.includes("animate") ? { animate: true } : {}),
        ...(r.does?.includes("motion") ? { motion: true } : {}), ...(r.does?.includes("edit_video") ? { videoEdit: true } : {}), ...(r.does?.includes("extend") ? { extend: true } : {}),
        ...(typeof r.video?.longestSeconds === "number" && r.video.longestSeconds > 0 ? { longestSeconds: r.video.longestSeconds } : {}),
        ...(r.video?.audio === true ? { sound: true } : {}),
        ...(Array.isArray(r.takesLoras) && r.takesLoras.length ? { loras: r.takesLoras.filter((f): f is string => typeof f === "string") } : {}),
      } as DiscoveredModel));
    return [...list, ...recipes];
  }

  // Plan limits: PlanLimits (plan-limits.ts) keeps them.
  reportPlanLimit(endpointId: string, until?: number): boolean { return this.limits.reportPlanLimit(endpointId, until); }
  fallBackFromLimit(endpointId: string): boolean { return this.limits.fallBackFromLimit(endpointId); }
  planFallingBack(endpointId: string): boolean { return this.limits.planFallingBack(endpointId); }
  planLimitedUntil(endpointId: string): number | undefined { return this.limits.planLimitedUntil(endpointId); }

  /**
   * The user cleared a plan's limit by hand, since it wasn't true: the router
   * uses it again at once, and a later refusal starts from an hour again.
   * False when it isn't a plan the actor can see, or isn't limited now.
   */
  clearPlanLimit(actor: User, endpointId: string): boolean {
    const ep = this.endpoint(actor.id, endpointId);
    if (!ep || !isPlan(ep.api)) return false;
    if (ep.shared && !this.users.get(actor.id)?.admin) throw new Forbidden("only an administrator can clear a shared plan's limit");
    return this.limits.clear(endpointId);
  }

  /** A call to the endpoint failed to connect or was refused as away: the router skips it for HEALTH_MS. */
  reportDown(endpointId: string): void {
    this.health.set(endpointId, { up: false, at: Date.now() });
  }

  /** Other offerings of the same model, by name, on endpoints of the same kind: suggested fallbacks and replacements. */
  sameModel(userId: string, offeringId: string): { offeringId: string }[] {
    const c = this.store.catalog(userId);
    const o = c.offerings.get(offeringId);
    if (!o) return [];
    const kind = c.endpoints.get(o.endpointId)!.kind;
    const name = baseName(o.modelId);
    return [...c.offerings.values()]
      .filter((x) => x.id !== o.id && x.endpointId !== o.endpointId && x.status !== "gone" && c.endpoints.get(x.endpointId)!.kind === kind && !c.endpoints.get(x.endpointId)!.stale && baseName(x.modelId) === name)
      .map((x) => ({ offeringId: x.id }));
  }

  // --- Clean up, redirects and tombstones ---

  /**
   * Stale endpoints and gone models this user can see, with
   * where their own lists use them and how many other
   * users' lists do.
   */
  cleanup(userId: string): CleanupItem[] {
    const c = this.store.catalog(userId);
    const uses = this.store.uses(userId);
    for (const [id, list] of collectRefs(this.store.self())) uses.set(id, [...(uses.get(id) ?? []), ...list]);
    const others = (ids: string[]) => {
      const shared = ids.filter((id) => c.endpoints.get(c.offerings.get(id)?.endpointId ?? "")?.shared);
      if (!shared.length) return 0;
      return (this.store.self().prepare(`SELECT count(DISTINCT user) AS n FROM shared_refs WHERE user != ? AND ref IN (${shared.map(() => "?").join(",")})`)
        .get(userId, ...shared) as { n: number }).n;
    };
    const items: CleanupItem[] = [];
    for (const endpoint of c.endpoints.values()) {
      if (!endpoint.stale) continue;
      const ids = [...c.offerings.values()].filter((o) => o.endpointId === endpoint.id).map((o) => o.id);
      items.push({ endpoint, label: endpoint.shared ? SHARED + endpoint.name : endpoint.name, usedIn: ids.flatMap((id) => uses.get(id) ?? []), otherUsers: others(ids) });
    }
    for (const offering of c.offerings.values()) {
      const endpoint = c.endpoints.get(offering.endpointId)!;
      if (offering.status !== "gone" || endpoint.stale) continue;
      const same = this.sameModel(userId, offering.id)[0];
      items.push({
        offering, label: labelOf(endpoint, offering), usedIn: uses.get(offering.id) ?? [], otherUsers: others([offering.id]),
        ...(same ? { suggestion: { offeringId: same.offeringId, label: this.label(userId, same.offeringId)! } } : {}),
      });
    }
    return items;
  }

  /**
   * Replaces a model everywhere: it is deleted, and a redirect sends every
   * list that named it to the replacement. The replacement must be
   * of the same kind, and for a shared model, shared too.
   */
  replace(actor: User, fromId: string, toId: string): void {
    const from = this.offering(actor.id, fromId);
    const to = this.offering(actor.id, toId);
    if (!from) throw new NoModel(`no model ${fromId}`);
    if (!to) throw new NoModel(`no model ${toId}`);
    if (fromId === toId) throw new Error("a model can't replace itself");
    if (from.endpoint.kind !== to.endpoint.kind) throw new CloudModelForbidden(`a ${from.endpoint.kind} model can only be replaced by another ${from.endpoint.kind} model`);
    if (from.endpoint.shared && !to.endpoint.shared) throw new Error("a shared model can only be replaced by another shared model");
    this.store.retire(actor, from.endpoint.shared, () => [[fromId, toId]], (db) => { db.prepare("DELETE FROM offerings WHERE id = ?").run(fromId); });
  }

  /** Removes a model, a switched-off one included. A tombstone makes every list that named it drop it. */
  removeOffering(actor: User, offeringId: string): void {
    const o = this.offeringOrOff(actor.id, offeringId);
    if (!o) throw new NoModel(`no model ${offeringId}`);
    this.store.retire(actor, o.endpoint.shared, () => [[offeringId, null]], (db) => { db.prepare("DELETE FROM offerings WHERE id = ?").run(offeringId); });
    if (o.endpoint.api === "host") this.hostRemovals.set(o.endpoint.id, (this.hostRemovals.get(o.endpoint.id) ?? 0) + 1);
  }

  /** Gives an endpoint and its models fresh IDs, for a server to be treated as new. Redirects keep every list working. */
  resetIds(actor: User, endpointId: string): string {
    const fresh = randomUUID();
    const map = new Map<string, string>();
    this.store.retire(actor, this.store.isShared(endpointId), (db) => {
      if (!db.prepare("SELECT 1 FROM endpoints WHERE id = ?").get(endpointId)) throw new Error(`no endpoint ${endpointId}`);
      for (const r of db.prepare("SELECT id FROM offerings WHERE endpoint = ?").all(endpointId) as { id: string }[]) map.set(r.id, randomUUID());
      return [...map];
    }, (db) => {
      db.pragma("defer_foreign_keys = ON");
      db.prepare("UPDATE endpoints SET id = ?, down_since = NULL WHERE id = ?").run(fresh, endpointId);
      const move = db.prepare("UPDATE offerings SET id = ?, endpoint = ? WHERE id = ?");
      for (const [old, id] of map) move.run(id, fresh, old);
      db.prepare("UPDATE settings SET key = ? WHERE key = ?").run(`${PLAIN_PROMPT}${fresh}`, `${PLAIN_PROMPT}${endpointId}`);
    });
    return fresh;
  }

  /**
   * Merges an endpoint into another that turned out to be the same server.
   * A model both list redirects to the one on `into`; the rest move over
   * with their IDs. `from` is then removed.
   */
  merge(actor: User, fromId: string, intoId: string): void {
    const from = this.endpoint(actor.id, fromId);
    const into = this.endpoint(actor.id, intoId);
    if (!from || !into) throw new Error(`no endpoint ${from ? intoId : fromId}`);
    if (fromId === intoId) throw new Error("an endpoint can't be merged into itself");
    if (from.shared !== into.shared) throw new Error("a shared endpoint can only be merged with another shared endpoint");
    if (from.kind !== into.kind) throw new CloudModelForbidden("a cloud endpoint and a local endpoint can't be merged");
    if ((isPlan(from.api) || isPlan(into.api)) && from.api !== into.api) throw new Error("a plan merges only with another plan of the same kind");
    if ((from.api === "claude-console" || into.api === "claude-console") && from.api !== into.api) throw new Error("A Claude Console endpoint merges only with another Claude Console endpoint.");
    const moved: string[] = [];
    this.store.retire(actor, from.shared, (db) => {
      const target = new Map((db.prepare("SELECT id, model FROM offerings WHERE endpoint = ?").all(intoId) as { id: string; model: string }[]).map((r) => [r.model, r.id]));
      const pairs: [string, string][] = [];
      for (const r of db.prepare("SELECT id, model FROM offerings WHERE endpoint = ?").all(fromId) as { id: string; model: string }[]) {
        const same = target.get(r.model);
        if (same) pairs.push([r.id, same]); else moved.push(r.id);
      }
      return pairs;
    }, (db) => {
      const move = db.prepare("UPDATE offerings SET endpoint = ? WHERE id = ?");
      for (const id of moved) move.run(intoId, id);
      db.prepare("DELETE FROM endpoints WHERE id = ?").run(fromId);
    });
  }

  /**
   * Housekeeping, run nightly: removes gone models nothing refers to. For a
   * shared model that means no user's lists name it,
   * which needs every user to have been indexed; a user's own gone models go
   * while they are unlocked. A shared model gone for SHARED_GONE_DAYS goes
   * even while lists name it, leaving a tombstone that locked users' lists
   * catch up with at their next unlock. Call records older than 31 days are trimmed too (docs/models.md, Recent calls).
   */
  prune(now = Date.now()): void {
    const self = this.store.self();
    const gone = (db: UserDb) => (db.prepare("SELECT * FROM offerings WHERE missing_since IS NOT NULL").all() as OfferingRow[]).filter((r) => toOffering(r, now).status === "gone");
    const expired = gone(self).filter((r) => now - Date.parse(r.missing_since!) >= (GONE_DAYS + SHARED_GONE_DAYS) * DAY).map((r) => r.id);
    if (expired.length) this.store.retireShared(() => expired.map((id) => [id, null]), (db) => { for (const id of expired) db.prepare("DELETE FROM offerings WHERE id = ?").run(id); });
    const allIndexed = this.users.all().every((u) => self.prepare("SELECT 1 FROM shared_refs_indexed WHERE user = ?").get(u.id));
    if (allIndexed) {
      const named = collectRefs(self);
      for (const r of gone(self)) if (!named.has(r.id) && !self.prepare("SELECT 1 FROM shared_refs WHERE ref = ?").get(r.id)) self.prepare("DELETE FROM offerings WHERE id = ?").run(r.id);
    }
    // After the shared models are pruned, so their settings, and users' layers over them, go the same night.
    self.prepare("DELETE FROM offering_settings WHERE offering NOT IN (SELECT id FROM offerings)").run();
    const sharedIds = new Set((self.prepare("SELECT id FROM offerings").all() as { id: string }[]).map((r) => r.id));
    for (const u of this.users.all()) {
      if (!this.keyring.hasUserKey(u.id)) continue;
      this.store.withUser(u.id, (db) => {
        for (const r of db.prepare("SELECT offering FROM offering_settings WHERE offering NOT IN (SELECT id FROM offerings)").all() as { offering: string }[]) {
          if (!sharedIds.has(r.offering)) db.prepare("DELETE FROM offering_settings WHERE offering = ?").run(r.offering);
        }
        const used = collectRefs(db);
        for (const r of gone(db)) if (!used.has(r.id)) db.prepare("DELETE FROM offerings WHERE id = ?").run(r.id);
        db.transaction(() => {
          // Ids grow with time, so the newest id older than the window marks everything before it.
          const nth = (n: number) => (db.prepare("SELECT id FROM model_calls ORDER BY id DESC LIMIT 1 OFFSET ?").get(n) as { id: number } | undefined)?.id;
          const old = (db.prepare("SELECT max(id) AS id FROM model_calls WHERE at < ?").get(new Date(now - CALLS_DAYS * DAY).toISOString()) as { id: number | null }).id ?? undefined;
          const kept = nth(CALLS_KEPT), most = nth(CALLS_MAX);
          const aged = old === undefined || kept === undefined ? undefined : Math.min(old, kept);
          const cutoff = aged === undefined ? most : most === undefined ? aged : Math.max(aged, most);
          if (cutoff === undefined) return;
          db.prepare(`INSERT INTO call_totals (pool, thread, label, kind, tokens, input_tokens, output_tokens, gpu_ms, calls)
            SELECT pool, thread, label, kind,
              sum(coalesce(read_tokens, prompt_tokens, 0) + coalesce(output_tokens, 0)), sum(coalesce(read_tokens, prompt_tokens, 0)), sum(coalesce(output_tokens, 0)),
              sum(CASE WHEN kind = 'local' THEN coalesce(ttft_ms, 0) + coalesce(gen_ms, 0) ELSE 0 END), count(*)
            FROM model_calls WHERE id <= ? AND task = 'chat' AND (prompt_tokens IS NOT NULL OR read_tokens IS NOT NULL OR output_tokens IS NOT NULL)
            GROUP BY pool, thread, label, kind
            ON CONFLICT (pool, thread, label, kind) DO UPDATE SET
              tokens = tokens + excluded.tokens, input_tokens = input_tokens + excluded.input_tokens, output_tokens = output_tokens + excluded.output_tokens,
              gpu_ms = gpu_ms + excluded.gpu_ms, calls = calls + excluded.calls`).run(cutoff);
          db.prepare("DELETE FROM model_calls WHERE id <= ?").run(cutoff);
        })();
      });
    }
  }

  /** The one-time notice about lists rewritten since the user last looked, if any. */
  notice(userId: string): string[] {
    return this.store.withUser(userId, (db) => {
      const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(NOTICE) as { value: string } | undefined;
      return row ? JSON.parse(row.value) : [];
    });
  }

  dismissNotice(userId: string): void {
    this.store.withUser(userId, (db) => db.prepare("DELETE FROM settings WHERE key = ?").run(NOTICE));
  }

  // --- Presets, the two columns, and thread choices ---

  /** Every preset, built-ins first then by name. */
  presets(userId: string): Preset[] {
    return this.store.withUser(userId, (db) => (db.prepare("SELECT id, name, scope, builtin, entries, updated_at FROM model_presets ORDER BY builtin IS NOT NULL, lower(name)")
      .all() as PresetRow[]).map((r) => this.toPreset(r)));
  }

  preset(userId: string, id: string): Preset | undefined {
    return this.store.withUser(userId, (db) => this.presetRow(db, id));
  }

  /** One column's state: the preset it follows (or null when Custom), the preset a Custom table came from, and its entries. */
  column(userId: string, column: Column): ColumnState {
    return this.store.withUser(userId, (db) => {
      const c = this.readColumn(db, column);
      return { column, preset: c.preset, fromPreset: c.fromPreset, entries: c.entries };
    });
  }

  /** Adds a preset from a column's table: private holds local models only. Returns it. */
  addPreset(userId: string, input: { name: string; scope: PresetScope }, from: Column): Preset {
    const name = checkPresetName(input.name);
    if (input.scope !== "private" && input.scope !== "general") throw new Error("a preset is private or general");
    let id = "";
    this.store.withUser(userId, (db) => {
      db.transaction(() => {
        if (db.prepare("SELECT 1 FROM model_presets WHERE lower(name) = lower(?)").get(name)) throw new Error(`a preset called ${name} already exists`);
        const checked = this.checkedTable(userId, this.readColumn(db, from).entries, input.scope === "private" ? "local" : undefined);
        id = randomUUID();
        db.prepare("INSERT INTO model_presets (id, name, scope, builtin, entries, updated_at) VALUES (?, ?, ?, NULL, ?, ?)")
          .run(id, name, input.scope, JSON.stringify(checked), new Date().toISOString());
      })();
      this.store.index(userId, db);
    });
    return this.preset(userId, id)!;
  }

  /** Renames a user preset. The built-ins keep their names. */
  editPreset(userId: string, id: string, change: { name: string }): Preset {
    const name = checkPresetName(change.name);
    this.store.withUser(userId, (db) => {
      const r = db.prepare("SELECT id, builtin FROM model_presets WHERE id = ?").get(id) as { id: string; builtin: string | null } | undefined;
      if (!r) throw new NoModel(`no preset ${id}`);
      if (r.builtin) throw new Error("the built-in presets keep their names");
      db.transaction(() => {
        if (db.prepare("SELECT 1 FROM model_presets WHERE lower(name) = lower(?) AND id != ?").get(name, id)) throw new Error(`a preset called ${name} already exists`);
        db.prepare("UPDATE model_presets SET name = ?, updated_at = ? WHERE id = ?").run(name, new Date().toISOString(), id);
      })();
      this.store.index(userId, db);
    });
    return this.preset(userId, id)!;
  }

  /** Save to: writes a column's table into a preset and makes the column follow it. The built-ins' lists can be saved over. */
  savePreset(userId: string, id: string, column: Column): void {
    this.store.withUser(userId, (db) => {
      db.transaction(() => {
        const r = db.prepare("SELECT id, scope FROM model_presets WHERE id = ?").get(id) as { id: string; scope: PresetScope } | undefined;
        if (!r) throw new NoModel(`no preset ${id}`);
        if (column === "private" && r.scope !== "private") throw new CloudModelForbidden("the Private column can use only private presets");
        const checked = this.checkedTable(userId, this.readColumn(db, column).entries, r.scope === "private" ? "local" : undefined);
        db.prepare("UPDATE model_presets SET entries = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(checked), new Date().toISOString(), id);
        db.prepare("UPDATE model_columns SET preset = ?, from_preset = NULL, entries = '{}' WHERE column = ?").run(id, column);
      })();
      this.store.index(userId, db);
    });
  }

  /**
   * Deletes a user preset. Each column that followed it keeps its lists as
   * Custom, and each thread that chose it follows its column again.
   */
  removePreset(userId: string, id: string): void {
    this.store.withUser(userId, (db) => {
      db.transaction(() => {
        const r = db.prepare("SELECT id, builtin, entries FROM model_presets WHERE id = ?").get(id) as { id: string; builtin: string | null; entries: string } | undefined;
        if (!r) throw new NoModel(`no preset ${id}`);
        if (r.builtin) throw new Error("the built-in presets stay");
        db.prepare("UPDATE model_columns SET preset = NULL, from_preset = NULL, entries = ? WHERE preset = ?").run(r.entries, id);
        db.prepare("UPDATE thread_choices SET preset = NULL WHERE preset = ?").run(id);
        db.prepare("DELETE FROM model_presets WHERE id = ?").run(id);
      })();
      this.store.index(userId, db);
    });
  }

  /** Makes a column follow a preset. The Private column can follow only a private preset. */
  useColumnPreset(userId: string, column: Column, id: string): void {
    this.store.withUser(userId, (db) => {
      db.transaction(() => {
        const r = db.prepare("SELECT id, scope FROM model_presets WHERE id = ?").get(id) as { id: string; scope: PresetScope } | undefined;
        if (!r) throw new NoModel(`no preset ${id}`);
        if (column === "private" && r.scope !== "private") throw new CloudModelForbidden("the Private column can use only private presets");
        db.prepare("UPDATE model_columns SET preset = ?, from_preset = NULL, entries = '{}' WHERE column = ?").run(id, column);
      })();
      this.store.index(userId, db);
    });
  }

  /**
   * Edits one task in a column's table, first copying the followed preset's
   * table into the column (which becomes Custom, remembering that preset), so
   * a preset never changes by accident. A single model is a one-model list;
   * `same` names a task of the same capability that doesn't itself follow
   * another; with no value the entry is cleared.
   */
  setColumnTask(userId: string, column: Column, task: Task, value?: Entry | ModelRef): void {
    const kind = column === "private" ? "local" : undefined;
    this.store.withUser(userId, (db) => {
      db.transaction(() => {
        const c = this.readColumn(db, column);
        const current: Profiles = Object.keys(c.entries).length ? c.entries : { ...NEW_PRESET };
        const stored = this.entryFor(userId, current, task, value, kind);
        const next: Profiles = { ...current };
        // Fast images with no list of its own runs down Quality images'; the first edit to that list gives Fast images
        // a copy of it as it was, so the fast models it held keep making fast images (unfit passes the quality-only ones by).
        const quality = current["image.create"];
        if (task === "image.create" && !current["image.fast"] && quality && isList(quality) && quality.length) next["image.fast"] = quality;
        if (!stored) delete next[task]; else next[task] = stored;
        db.prepare("UPDATE model_columns SET preset = NULL, from_preset = ?, entries = ? WHERE column = ?")
          .run((c.preset ?? c.fromPreset)?.id ?? null, JSON.stringify(next), column);
      })();
      this.store.index(userId, db);
    });
  }

  /** Checks a whole table against a scope: private takes local models only; `{ same }` entries pass as they were checked when written. */
  private checkedTable(userId: string, table: Profiles, kind: "local" | undefined): Profiles {
    const out: Profiles = {};
    for (const [task, e] of Object.entries(table)) {
      if (isList(e)) {
        const list = this.router.checkList(userId, e, { kind, task: task as Task, stored: e, carried: true });
        if (list.length) out[task as Task] = list;
      } else {
        out[task as Task] = e;
      }
    }
    return out;
  }

  /**
   * Checks and normalizes one edit to a table: a list (or one model) for
   * `task`, `{ same }` one level deep, or undefined to clear. `kind` local
   * takes local models only.
   */
  private entryFor(userId: string, current: Profiles, task: Task, value: Entry | ModelRef | undefined, kind: "local" | undefined): Entry | undefined {
    const entry: Entry | undefined = value && !Array.isArray(value) && !("same" in value) ? [value] : value as Entry | undefined;
    let stored: Entry | undefined = entry;
    if (entry && !isList(entry)) {
      const target = checkTask(entry.same);
      if (target === task) throw new Error(`${task} can't follow itself`);
      if (creates(task)) throw new Error(`${task} keeps a list of its own`);
      if (capability(target) !== capability(task)) throw new Error(`${task} can only follow a task that uses the same kind of model`);
      const t = current[target];
      if (t && !isList(t)) throw new Error(`${target} already follows ${t.same}, and Same as goes one level deep`);
      stored = { same: target };
    } else if (entry) {
      const had = current[task];
      stored = this.router.checkList(userId, entry, { kind, task, ...(isList(had) ? { stored: had } : {}) });
    }
    if (stored && isList(stored) && !stored.length) stored = undefined;
    const followers = Object.entries(current).filter(([, e]) => e && !isList(e) && e.same === task).map(([t]) => t as Task);
    if (stored && !isList(stored) && followers.length) throw new Error(`${followers.join(" and ")} already follow ${task}, and Same as goes one level deep`);
    return stored;
  }

  /** A preset's or a column's stored entries. */
  private readTable(entries: string | undefined): Profiles {
    return entries ? JSON.parse(entries) as Profiles : {};
  }

  private toPreset(r: PresetRow): Preset {
    return { id: r.id, name: r.name, scope: r.scope, builtin: r.builtin, entries: this.readTable(r.entries), updatedAt: r.updated_at };
  }

  private presetRow(db: UserDb, id: string): Preset | undefined {
    const r = db.prepare("SELECT id, name, scope, builtin, entries, updated_at FROM model_presets WHERE id = ?").get(id) as PresetRow | undefined;
    return r && this.toPreset(r);
  }

  /** A column's followed preset (or null), the preset a Custom column came from (or null), and its effective table. */
  private readColumn(db: UserDb, column: Column): { preset: Preset | null; fromPreset: Preset | null; entries: Profiles } {
    const r = db.prepare("SELECT preset, from_preset, entries FROM model_columns WHERE column = ?").get(column) as { preset: string | null; from_preset: string | null; entries: string } | undefined;
    const preset = r?.preset ? this.presetRow(db, r.preset) ?? null : null;
    const fromPreset = r?.from_preset ? this.presetRow(db, r.from_preset) ?? null : null;
    return { preset, fromPreset, entries: preset ? preset.entries : this.readTable(r?.entries) };
  }

  /** What to call the column a context resolves from: its preset's name, or Custom. */
  private columnName(ctx: CallContext): string {
    return this.store.withUser(ctx.userId, (db) => this.readColumn(db, isRestricted(ctx) ? "private" : "general").preset?.name ?? "Custom");
  }

  /** When the user last reset Status's model-call stats, if ever: Model calls counts only calls from then on. */
  statsSince(userId: string): string | undefined {
    return this.store.setting(userId, "stats_since");
  }

  /** Resets Status's model-call stats from now. The call records stay: thread usage, speeds and history still read them. */
  resetStats(userId: string, at = new Date()): string {
    const since = at.toISOString();
    this.store.setSetting(userId, "stats_since", since);
    return since;
  }

  setThreadAblation(userId: string, threadId: string, on: boolean | null): void {
    const key = `${ABLATE_KEY}${threadId}`;
    if (on === null) this.store.withUser(userId, (db) => db.prepare("DELETE FROM settings WHERE key = ?").run(key));
    else this.store.setSetting(userId, key, on ? "on" : "off");
  }

  /** The thinking level threads use unless they choose. Medium by default. */
  defaultThinking(userId: string): ThinkingLevel {
    const v = this.store.setting(userId, "thinking") as ThinkingLevel | undefined;
    return v && THINKING_LEVELS.includes(v) ? v : DEFAULT_THINKING;
  }

  setDefaultThinking(userId: string, level: ThinkingLevel): void {
    this.store.setSetting(userId, "thinking", checkThinking(level));
  }

  /** Read aloud while agent writes: whether Read aloud is offered on a reply still being written. Off by default. */
  defaultReadAloudLive(userId: string): boolean {
    return this.store.setting(userId, "read_aloud_live") === "on";
  }

  setDefaultReadAloudLive(userId: string, on: boolean): void {
    if (typeof on !== "boolean") throw new Error("readAloudLive is true or false");
    this.store.setSetting(userId, "read_aloud_live", on ? "on" : "off");
  }

  /** Fallback: whether a later model in a list may answer when the first can't, unless a thread says otherwise. On by default. */
  defaultFallback(userId: string): boolean {
    return this.store.setting(userId, "fallback") !== "off";
  }

  setDefaultFallback(userId: string, on: boolean): void {
    if (typeof on !== "boolean") throw new Error("fallback is true or false");
    this.store.setSetting(userId, "fallback", on ? "on" : "off");
  }

  /** Free models only: lists skip a model whose price is known and isn't free. Off by default. */
  freeOnly(userId: string): boolean {
    return this.store.setting(userId, "free_only") === "on";
  }

  setFreeOnly(userId: string, on: boolean): void {
    if (typeof on !== "boolean") throw new Error("freeOnly is true or false");
    this.store.setSetting(userId, "free_only", on ? "on" : "off");
  }

  /** Read model lists daily: `rereadDaily` reads each of the user's endpoints again once a day. On by default. */
  readDaily(userId: string): boolean {
    return this.store.setting(userId, "read_daily") !== "off";
  }

  setReadDaily(userId: string, on: boolean): void {
    if (typeof on !== "boolean") throw new Error("readDaily is true or false");
    this.store.setSetting(userId, "read_daily", on ? "on" : "off");
  }

  /** A thread's own Fallback switch; null follows the user's default. */
  setThreadFallback(userId: string, threadId: string, on: boolean | null): void {
    if (on !== null && typeof on !== "boolean") throw new Error("fallback is true, false or null");
    this.store.threadChoice(userId, threadId, "fallback", on === null ? null : on ? 1 : 0);
  }

  /** The most context a thread plans for, below its model's window; null for the whole window. Child threads inherit it. */
  setContextLimit(userId: string, threadId: string, tokens: number | null): void {
    if (tokens !== null && (!Number.isInteger(tokens) || tokens < 1024)) throw new Error("a context limit is a whole number of tokens, 1024 or more");
    this.store.threadChoice(userId, threadId, "context", tokens);
  }

  threadFallback(userId: string, threadId: string): boolean | null {
    const v = this.store.withUser(userId, (db) => (db.prepare("SELECT fallback FROM thread_choices WHERE thread = ?").get(threadId) as { fallback: number | null } | undefined)?.fallback);
    return v === 1 ? true : v === 0 ? false : null;
  }

  /** Sets (or clears) one thread's ordered list for a task. A private or local-only thread takes local models only. */
  setThreadModel(userId: string, pool: Pool, threadId: string, task: Task, list?: ModelRef[] | ModelRef): void {
    const refs = list === undefined ? undefined : Array.isArray(list) ? list : [list];
    const stored = refs?.length ? this.checkThreadList(this.callContext(userId, pool, threadId), task, refs) : undefined;
    this.store.withUser(userId, (db) => {
      if (!stored) db.prepare("DELETE FROM thread_models WHERE pool = ? AND thread = ? AND task = ?").run(pool, threadId, task);
      else db.prepare("INSERT OR REPLACE INTO thread_models (pool, thread, task, entry) VALUES (?, ?, ?, ?)").run(pool, threadId, task, JSON.stringify(stored));
      this.store.index(userId, db);
    });
  }

  /**
   * Checks a thread's list for a task against the thread's context, without
   * saving it: local models only in a private or local-only thread. `stored`: the list it replaces (`checkList`).
   */
  checkThreadList(ctx: CallContext, task: Task, list: ModelRef[], stored?: ModelRef[]): ModelRef[] {
    return this.router.checkList(ctx.userId, list, { kind: isRestricted(ctx) ? "local" : undefined, task, ...(stored ? { stored } : {}) });
  }

  /** A list chosen earlier, without its switched-off models: what a thread that takes it over can use. Checked as `checkThreadList` does. */
  usable(ctx: CallContext, task: Task, list: ModelRef[]): ModelRef[] {
    return this.router.checkList(ctx.userId, list, { kind: isRestricted(ctx) ? "local" : undefined, task, stored: list, carried: true });
  }

  /** Switches a thread to a preset, or back to its column. Private and local-only threads may choose only a private preset. */
  setThreadPreset(userId: string, pool: Pool, threadId: string, preset: string | null): void {
    this.store.withUser(userId, (db) => {
      if (preset !== null) {
        const r = db.prepare("SELECT scope FROM model_presets WHERE id = ?").get(preset) as { scope: PresetScope } | undefined;
        if (!r) throw new NoModel(`no preset ${preset}`);
        const localOnly = pool === "private" || !!db.prepare("SELECT 1 FROM local_only_threads WHERE thread = ?").get(threadId);
        if (localOnly && r.scope !== "private") throw new CloudModelForbidden("a private or local-only thread can use only private presets");
      }
      db.prepare("INSERT OR IGNORE INTO thread_choices (thread) VALUES (?)").run(threadId);
      db.prepare("UPDATE thread_choices SET preset = ? WHERE thread = ?").run(preset, threadId);
    });
  }

  /** The preset a thread chose, if it chose one rather than following its column. */
  threadPreset(userId: string, threadId: string): string | null {
    const v = this.store.withUser(userId, (db) => (db.prepare("SELECT preset FROM thread_choices WHERE thread = ?").get(threadId) as { preset: string | null } | undefined)?.preset);
    return v ?? null;
  }

  /**
   * Sets (or with null, clears) a thread's own LoRA strengths for one host offering, its conversation model.
   * Kept in the user's settings (`thread.loras.<thread>`); requests to another offering don't carry them.
   */
  setThreadLoras(userId: string, threadId: string, loras: ThreadLoras | null): void {
    const v = loras === null || !loras.list.length ? null : checkLoras(loras);
    this.store.withUser(userId, (db) => v
      ? db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(`${LORAS_KEY}${threadId}`, JSON.stringify(v))
      : db.prepare("DELETE FROM settings WHERE key = ?").run(`${LORAS_KEY}${threadId}`));
  }

  /** Sets (or with null, clears) a thread's thinking level. */
  setThinking(userId: string, threadId: string, level: ThinkingLevel | null): void {
    this.store.threadChoice(userId, threadId, "thinking", level === null ? null : checkThinking(level));
  }

  /** Switches a general thread to local-only, or back. Private threads are always local-only. */
  setLocalOnly(userId: string, pool: Pool, threadId: string, on: boolean): void {
    if (pool === "private" && !on) throw new CloudModelForbidden("a private thread is always local-only");
    if (pool === "private") return;
    this.store.withUser(userId, (db) => {
      if (on) db.prepare("INSERT OR IGNORE INTO local_only_threads (thread) VALUES (?)").run(threadId);
      else db.prepare("DELETE FROM local_only_threads WHERE thread = ?").run(threadId);
    });
  }

  /** Whether a general thread is switched to local-only now. */
  isLocalOnly(userId: string, threadId: string): boolean {
    return this.store.withUser(userId, (db) => !!db.prepare("SELECT 1 FROM local_only_threads WHERE thread = ?").get(threadId));
  }

  /** The user's general threads switched to local-only, a deleted one while memory holds its words: their words never go to a cloud model, in the background either. */
  localOnlyThreads(userId: string): string[] {
    return this.store.withUser(userId, (db) => (db.prepare("SELECT thread FROM local_only_threads ORDER BY thread").all() as { thread: string }[]).map((r) => r.thread));
  }

  /**
   * A forgotten thread's model choices and call records go with it. `wordsStay`: memory still holds words of it
   * (`restsOn`), so its local-only switch stays, by ID alone, and they still never go to a cloud model.
   */
  forgetThread(userId: string, pool: Pool, threadId: string, opts: { wordsStay?: boolean } = {}): void {
    this.store.withUser(userId, (db) => db.transaction(() => {
      db.prepare("DELETE FROM thread_models WHERE pool = ? AND thread = ?").run(pool, threadId);
      db.prepare("DELETE FROM model_calls WHERE pool = ? AND thread = ?").run(pool, threadId);
      db.prepare("DELETE FROM call_totals WHERE pool = ? AND thread = ?").run(pool, threadId);
      db.prepare("DELETE FROM thread_choices WHERE thread = ?").run(threadId);
      if (!opts.wordsStay) db.prepare("DELETE FROM local_only_threads WHERE thread = ?").run(threadId);
      db.prepare("DELETE FROM settings WHERE key IN (?, ?)").run(`${LORAS_KEY}${threadId}`, `${ABLATE_KEY}${threadId}`);
      this.store.index(userId, db);
    })());
  }

  /** The thread's CallContext: its local-only switch, preset, thinking level and model overrides. */
  callContext(userId: string, pool: Pool, threadId: string): CallContext {
    return this.store.withUser(userId, (db) => {
      const rows = db.prepare("SELECT task, entry FROM thread_models WHERE pool = ? AND thread = ?").all(pool, threadId) as { task: Task; entry: string }[];
      const localOnly = pool === "private" || !!db.prepare("SELECT 1 FROM local_only_threads WHERE thread = ?").get(threadId);
      const choice = db.prepare("SELECT preset, thinking, fallback, context FROM thread_choices WHERE thread = ?").get(threadId) as { preset: string | null; thinking: string | null; fallback: number | null; context: number | null } | undefined;
      const setting = (key: string) => (db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined)?.value;
      const loras = setting(`${LORAS_KEY}${threadId}`);
      const ablate = setting(`${ABLATE_KEY}${threadId}`);
      const chosen = choice?.thinking ?? setting("thinking");
      const thinking = (chosen ?? DEFAULT_THINKING) as ThinkingLevel;
      const fallback = choice?.fallback !== null && choice?.fallback !== undefined ? choice.fallback === 1 : setting("fallback") !== "off";
      return {
        userId, pool, threadId, localOnly, ...(choice?.preset ? { preset: choice.preset } : {}), thinking: THINKING_LEVELS.includes(thinking) ? thinking : DEFAULT_THINKING, ...(chosen ? {} : { thinkingUnset: true }), fallback,
        ...(choice?.context ? { contextLimit: choice.context } : {}),
        ...(ablate ? { ablate: ablate === "on" } : {}),
        ...(loras ? { loras: JSON.parse(loras) as ThreadLoras } : {}),
        overrides: Object.fromEntries(rows.map((r) => [r.task, JSON.parse(r.entry) as ModelRef[]])),
      };
    });
  }

  /**
   * The CallContext for a child thread, such as a subagent's. It keeps the
   * parent's local-only switch, preset and model choices, and its chat list
   * is the parent's `subagent.<tier>` list, or a named model the parent's
   * context allows. Throws CloudModelForbidden or NoModel before changing anything.
   */
  childContext(parent: CallContext, childThreadId: string, pick: { tier: "cheap" | "strong" } | { model: ModelRef }): CallContext {
    let chat: ModelRef[];
    if ("tier" in pick) {
      this.resolve(`subagent.${pick.tier}`, parent);
      chat = this.router.listFor(`subagent.${pick.tier}`, parent)!.list;
    } else {
      this.router.check(parent.userId, pick.model, isRestricted(parent));
      chat = [pick.model];
    }
    this.inheritContext(parent, childThreadId, { chat: false });
    this.setThreadModel(parent.userId, parent.pool, childThreadId, "chat", this.usable(parent, "chat", chat));
    return this.callContext(parent.userId, parent.pool, childThreadId);
  }

  /**
   * Gives a child thread (a branch, a subagent) its parent's local-only
   * switch, preset, thinking level, Fallback, context limit, LoRA strengths, Ablation switch and model
   * lists, the chat list too unless `chat: false`.
   */
  inheritContext(parent: CallContext, childThreadId: string, opts: { chat?: boolean } = {}): CallContext {
    const { userId, pool } = parent;
    if (parent.localOnly) this.setLocalOnly(userId, pool, childThreadId, true);
    // Copied verbatim, not through setThreadPreset, so a local-only parent's (ignored) general preset passes on without throwing.
    if (parent.preset) this.store.threadChoice(userId, childThreadId, "preset", parent.preset);
    if (parent.thinking && !parent.thinkingUnset) this.setThinking(userId, childThreadId, parent.thinking);
    // A child starts with its parent's Fallback, whatever the default becomes; a subagent can't change it.
    if (parent.fallback !== undefined) this.setThreadFallback(userId, childThreadId, parent.fallback);
    if (parent.contextLimit) this.setContextLimit(userId, childThreadId, parent.contextLimit);
    if (parent.loras) this.setThreadLoras(userId, childThreadId, parent.loras);
    if (parent.ablate !== undefined) this.setThreadAblation(userId, childThreadId, parent.ablate);
    for (const [task, r] of Object.entries(parent.overrides ?? {})) {
      if (task === "chat" && opts.chat === false) continue;
      const list = this.usable(parent, task as Task, r);
      if (list.length) this.setThreadModel(userId, pool, childThreadId, task as Task, list);
    }
    return this.callContext(userId, pool, childThreadId);
  }

  // --- The router ---

  // --- The router: ModelRouter (router.ts) ---

  conversationRoute(ctx: CallContext): string { return this.router.conversationRoute(ctx); }
  resolveModel(task: Task, ctx: CallContext, need: Need = {}): { offeringId: string } { return this.router.resolveModel(task, ctx, need); }
  resolve(task: Task, ctx: CallContext, need: Need = {}, opts: ResolveOptions = {}): Resolution { return this.router.resolve(task, ctx, need, opts); }
  resolveLive(task: Task, ctx: CallContext, need: Need = {}, opts: { probeMs?: number; probeLast?: boolean } = {}): Promise<Resolution> { return this.router.resolveLive(task, ctx, need, opts); }
  callWithFallback<T>(task: Task, ctx: CallContext, need: Need, call: (r: Resolution) => Promise<T>, opts: { probeMs?: number } = {}): Promise<T> { return this.router.callWithFallback(task, ctx, need, call, opts); }
  passOver(endpointId: string, offeringId: string, err: unknown): boolean { return this.router.passOver(endpointId, offeringId, err); }
  nextImageModel(ctx: CallContext, action: "create" | "edit" | "upscale", need: Need, afterEndpoint: string): Resolution | undefined { return this.router.nextImageModel(ctx, action, need, afterEndpoint); }
  planImages(userId: string): Promise<void> { return this.router.planImages(userId); }
  namedImageModels(ctx: CallContext, action: "create" | "edit" | "translate" | "upscale", name: string): { ids: string[]; names: string[]; unable?: string } { return this.router.namedImageModels(ctx, action, name); }
  modelsOnHost(ctx: CallContext, tasks: readonly Task[], host: string, named?: readonly string[]): { ids: string[]; hosts: string[]; known: string[] } { return this.router.modelsOnHost(ctx, tasks, host, named); }
  imageModels(ctx: CallContext): { name: string; actions: ("create" | "edit" | "translate" | "upscale")[]; references?: number; hosts: string[] }[] { return this.router.imageModels(ctx); }
  unlistedImageModels(ctx: CallContext): string[] { return this.router.unlistedImageModels(ctx); }
  loraModels(ctx: CallContext, task: "image.fast" | "image.create" | "image.edit" | "video", asks: readonly LoraAsk[]): { ids: string[]; names: string[] } { return this.router.loraModels(ctx, task, asks); }
  image(ctx: CallContext, request: ImageRequest, opts: { signal?: AbortSignal; beforeSend?: (resolution: Resolution) => Promise<void>; onProgress?: (p: JobProgress) => void; first?: string[] } = {}): Promise<{ images: GeneratedImage[]; resolution: Resolution; sampling?: Sampling; loras?: AppliedLora[]; unused?: string[]; stopped?: string; stopCode?: string }> { return this.router.image(ctx, request, opts); }
  readImage(ctx: CallContext, request: { image: ImageInput; as: PictureKind }, opts: { signal?: AbortSignal; beforeSend?: (resolution: Resolution) => Promise<void>; first?: string[] } = {}): Promise<{ scan: string; lines: ReadLine[]; resolution: Resolution }> { return this.router.readImage(ctx, request, opts); }
  letterImage(ctx: CallContext, request: { offeringId: string; scan: string; language: string; lines: LetterLine[] }, opts: { signal?: AbortSignal; beforeSend?: (resolution: Resolution) => Promise<void> } = {}): Promise<{ image: GeneratedImage; lettered: Lettered[]; resolution: Resolution }> { return this.router.letterImage(ctx, request, opts); }
  hasVideoModel(ctx: CallContext): boolean { return this.router.hasVideoModel(ctx); }
  firstVideoModel(ctx: CallContext): { name: string; longestSeconds?: number; extend: boolean; sound: boolean } | undefined { return this.router.firstVideoModel(ctx); }
  video(ctx: CallContext, request: VideoRequest, opts: { signal?: AbortSignal; beforeSend?: (resolution: Resolution) => Promise<void>; onProgress?: (p: JobProgress) => void; first?: string[] } = {}): Promise<{ video: GeneratedVideo; resolution: Resolution }> { return this.router.video(ctx, request, opts); }
  upscaleVideo(ctx: CallContext, request: VideoUpscaleRequest, opts: { signal?: AbortSignal; beforeSend?: (resolution: Resolution) => Promise<void>; onProgress?: (p: JobProgress) => void; first?: string[] } = {}): Promise<{ video: GeneratedVideo; resolution: Resolution }> { return this.router.upscaleVideo(ctx, request, opts); }
  textModels(ctx: CallContext): (Named & { local: boolean; vision: boolean; paid: boolean; claudePlan?: true })[] { return this.router.textModels(ctx); }
  allowed(ctx: CallContext): { endpoint: Endpoint; offerings: Offering[] }[] { return this.router.allowed(ctx); }
  dictationContext(ctx: CallContext): CallContext { return this.router.dictationContext(ctx); }

  /**
   * Whether an endpoint answers, within `ms`. Never throws. A plan is
   * up while it is signed in: its token is for the Responses API, so there is
   * nothing to probe; a failed call marks it down like any other.
   */
  private async answers(userId: string, ep: Endpoint, ms?: number): Promise<"up" | "down"> {
    if (isPlan(ep.api)) return ep.signedOut ? "down" : "up";
    try {
      if (ep.api === "claude-console") return await probeClaudeConsole(this.claudeConsoleKey(userId, ep.id), ms);
      return await (ep.api === "host" ? this.hostUp(ep, ms) : probeUrl(ep.baseUrl, ep.apiKey, ms));
    } catch { return "down"; }
  }

  // --- Speech ---

  /**
   * Transcribes a WAV clip with the context's Dictation model: the only way
   * a user's audio reaches a model. It resolves like any task: a private or
   * local-only context uses local models only, and picking a cloud model (in
   * a column or a thread) is the user's consent. An endpoint that can't answer is marked down and the next model
   * in the list is tried, within the list's kind (`callWithFallback`); when
   * none can, Offline.
   * The audio is held in memory only. The caller records the call.
   */
  async transcribe(ctx: CallContext, wav: Uint8Array, opts: { language?: string; signal?: AbortSignal } = {}): Promise<{ text: string; resolution: Resolution; audioSeconds?: number }> {
    if (opts.language !== undefined && !LANGUAGE.test(opts.language)) throw new Error("language is a tag such as en or zh");
    if (wav.length > MAX_CLIP_BYTES) throw new Error(`a clip is at most ${MAX_CLIP_SECONDS / 60} minutes`);
    const seconds = wavSeconds(wav);
    if (seconds === undefined) throw new Error("the clip isn't PCM WAV audio");
    return this.callWithFallback("speech.transcribe", this.dictationContext(ctx), {}, async (r) => {
      const text = await transcribeAt(this.speechTarget(r), wav, opts);
      return { text, resolution: r, audioSeconds: seconds };
    });
  }

  /**
   * Speaks one piece of text (a sentence of a message) with the context's
   * Read aloud model, as raw PCM (SPEECH_FORMAT). The voice is `voice`,
   * else this user's setting for `language`, else the model's first voice
   * for that language, else its first voice; the speed likewise. Falls back
   * like `transcribe`, up to the first bytes of audio. Cancelling the stream
   * (or `signal`) cancels the request. The caller records the call.
   */
  async speak(ctx: CallContext, text: string, opts: { voice?: string; speed?: number; language?: string; instruct?: string; signal?: AbortSignal } = {}): Promise<{ audio: ReadableStream<Uint8Array>; resolution: Resolution; voice?: string }> {
    if (!text.trim()) throw new Error("there is nothing to read");
    if (text.length > MAX_SPEAK_CHARS) throw new Error(`a piece of text to speak is at most ${MAX_SPEAK_CHARS} characters`);
    if (opts.speed !== undefined && !(opts.speed >= 0.25 && opts.speed <= 4)) throw new Error("speed is a number from 0.25 to 4");
    return this.callWithFallback("speech.speak", ctx, {}, async (r) => {
      const settings = this.offeringSettings(ctx.userId, r.offering.id).values;
      const voices = r.offering.speak?.voices ?? [];
      const lang = opts.language?.toLowerCase();
      const voice = opts.voice ?? (lang ? settings.voices?.[lang] ?? voices.find((v) => v.language === lang)?.id : undefined) ?? voices[0]?.id;
      const speed = opts.speed ?? settings.speed;
      // A tone goes only to a model that takes one: a fallback without it reads as it always does.
      const instruct = opts.instruct && r.offering.speak?.instruct ? { instruct: opts.instruct } : {};
      const audio = await speakAt(this.speechTarget(r), text, { ...(voice ? { voice } : {}), ...(speed !== undefined ? { speed } : {}), ...instruct, ...(opts.signal ? { signal: opts.signal } : {}) });
      return { audio, resolution: r, ...(voice ? { voice } : {}) };
    });
  }

  /**
   * Whether the context's Read aloud model takes a tone with each piece
   * (`speak.instruct`, Qwen3-TTS CustomVoice), even while its machine is down:
   * only then is the agent asked to write tone notes (docs/memory.md, "Tone notes are not memory").
   */
  speaksWithTone(ctx: CallContext): boolean {
    try {
      return !!this.resolve("speech.speak", ctx, {}, { evenIfDown: true }).offering.speak?.instruct;
    } catch {
      return false;
    }
  }

  /**
   * Whether a context has a model for a speech task now, without calling it:
   * the model's label and kind, or the plain reason it has none.
   */
  speechModel(task: SpeechTask, ctx: CallContext): { label: string; kind: "cloud" | "local" } | { reason: "none" | "down"; problem: string } {
    if (task === "speech.transcribe") ctx = this.dictationContext(ctx);
    try {
      const r = this.resolve(task, ctx);
      return { label: r.label, kind: r.endpoint.kind };
    } catch (e) {
      if (e instanceof Offline) return { reason: "down", problem: `${TASK_NAMES[task]} can't be reached now` };
      if (e instanceof CloudModelForbidden) return { reason: "none", problem: e.message };
      if (!(e instanceof NoModel)) throw e;
      if (!this.router.listFor(task, ctx)?.list.length) return { reason: "none", problem: `No ${TASK_NAMES[task]} model is set${isRestricted(ctx) ? " in the Private column" : ""}` };
      return { reason: "none", problem: e.message };
    }
  }

  /**
   * Embeds texts with the context's Embeddings model, falling back like
   * `transcribe`. `query` wraps each text as a retrieval query (`queryText`);
   * stored memories are embedded plain. `model` is the offering's model ID:
   * vectors compare only within one model. The caller records nothing: an
   * embedding is bookkeeping, not a call the agent made. `only`: that offering and no other, with no fallback (the
   * embedder's, whose index holds one model's vectors and whose batch may hold a local-only thread's words).
   */
  async embed(ctx: CallContext, texts: string[], opts: { query?: boolean; signal?: AbortSignal; timeoutMs?: number; only?: string; beforeSend?: () => void } = {}): Promise<{ model: string; vectors: Float32Array[]; resolution: Resolution }> {
    const input = opts.query ? texts.map(queryText) : texts;
    return this.callWithFallback("embedding", ctx, opts.only ? { first: [opts.only], only: true } : {}, async (r) => {
      opts.beforeSend?.();
      const vectors = await embedAt(this.speechTarget(r), input, { ...(opts.signal ? { signal: opts.signal } : {}), ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}) });
      return { model: r.offering.modelId, vectors, resolution: r };
    });
  }

  /**
   * The model a pool's vectors are made with: the first of the pool's own Embeddings list (Private's column for the
   * private pool), even while its machine is marked down. The embedder indexes with it alone, and a query searching the
   * pool must be embedded by it, since vectors compare only within one model.
   */
  indexModel(userId: string, pool: Pool): { model: string; offeringId: string; local: boolean; displayName?: string } | undefined {
    return this.embeddingModel({ userId, pool, localOnly: pool === "private" }, { evenIfDown: true });
  }

  /**
   * A query's vector for searching each of `pools`, each from that pool's index model (`indexModel`), each model asked
   * once. The call is made in `ctx`, so a private or local-only context never sends its query to a cloud model: a pool
   * whose model is a cloud one, or doesn't answer, has no vector and is searched by words alone (`wordsOnlyPools`).
   */
  async queryVectors(ctx: CallContext, text: string, pools: readonly Pool[], opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<Partial<Record<Pool, { model: string; values: Float32Array }>>> {
    const byOffering = new Map<string, { model: string; pools: Pool[] }>();
    for (const pool of new Set(pools)) {
      const index = this.indexModel(ctx.userId, pool);
      if (!index) continue;
      const seen = byOffering.get(index.offeringId);
      if (seen) seen.pools.push(pool); else byOffering.set(index.offeringId, { model: index.model, pools: [pool] });
    }
    const out: Partial<Record<Pool, { model: string; values: Float32Array }>> = {};
    await Promise.all([...byOffering].map(async ([offeringId, { model, pools: these }]) => {
      try {
        const { model: got, vectors } = await this.embed(ctx, [text], { query: true, only: offeringId, ...opts });
        // The offering's model ID changed meanwhile: its vector wouldn't match the index.
        if (got !== model || !vectors[0]) return;
        for (const pool of these) out[pool] = { model, values: vectors[0] };
      } catch {
        // Forbidden here, away or slow: that pool is searched by words alone, and the caller says so.
      }
    }));
    return out;
  }

  /**
   * Scores each text for whether it is about the query, 0 to 1 in order, with the context's Reranking model,
   * falling back like `embed`. Throws NoModel when the list is empty: reranking is optional, and the caller goes
   * on without it. Like an embedding, it is bookkeeping: the caller records nothing.
   */
  async rerank(ctx: CallContext, query: string, texts: string[], opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<{ model: string; scores: number[] }> {
    return this.callWithFallback("rerank", ctx, {}, async (r) => {
      const scores = await rerankAt(this.speechTarget(r), query, texts, { ...(opts.signal ? { signal: opts.signal } : {}), ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}) });
      return { model: r.offering.modelId, scores };
    });
  }

  /**
   * The model the context's Embeddings list resolves to now, without calling it (its model ID and whether its endpoint
   * is local), or undefined when it has none usable. `evenIfDown` passes over what failed lately, so a machine or
   * model that failed a call moments ago still counts: the embedder's index stays with the model the list names.
   */
  embeddingModel(ctx: CallContext, opts: { evenIfDown?: boolean } = {}): { model: string; offeringId: string; local: boolean; displayName?: string } | undefined {
    try {
      const r = this.resolve("embedding", ctx, {}, opts.evenIfDown ? { evenIfDown: true } : {});
      return { model: r.offering.modelId, offeringId: r.offering.id, local: r.endpoint.kind === "local", ...(r.offering.displayName ? { displayName: r.offering.displayName } : {}) };
    } catch (err) {
      if (err instanceof NoModel || err instanceof CloudModelForbidden) return undefined;
      throw err;
    }
  }

  /** Whether the context has a list for `task` of its own (a thread's, preset's or column's), whether or not its machines answer now. */
  hasList(task: Task, ctx: CallContext): boolean {
    return !!this.router.listFor(task, ctx)?.list.length;
  }

  /** The model the context's Reranking list resolves to now, without calling it, or undefined when it has none usable. */
  rerankModel(ctx: CallContext): string | undefined {
    try {
      return modelName(this.resolve("rerank", ctx).offering);
    } catch (err) {
      if (err instanceof NoModel || err instanceof CloudModelForbidden) return undefined;
      throw err;
    }
  }

  private speechTarget(r: Resolution): SpeechTarget {
    const ep = r.endpoint;
    return { fetch: this.fetchFor(ep) ?? fetch, baseUrl: ep.baseUrl, ...(ep.apiKey ? { apiKey: ep.apiKey } : {}), modelId: r.offering.modelId, name: ep.name, host: ep.api === "host" };
  }

  /** The level a model thinks at when it can't turn thinking off: medium, or the nearest it has. Undefined when it can't think. */
  mandatoryThinking(o: Pick<Offering, "reasoning">): Exclude<ThinkingLevel, "off"> | undefined {
    return nearestLevel(o.reasoning ?? [], "medium");
  }

  /**
   * Records that a model refused a request with thinking off (some providers
   * require it), so it thinks at mandatoryThinking from then on. Kept for the
   * daemon's run: after a restart the first such request learns it again.
   */
  mustThink(offeringId: string): void {
    this.alwaysThinks.add(offeringId);
  }

  /**
   * Records that a model with no thinking levels thought anyway (a plain
   * llama-server running a model whose template thinks by default), and
   * clears the "can't think" note on the thread's latest call to it. Kept
   * for the daemon's run, like mustThink.
   */
  sawThinking(userId: string, offeringId: string, at: { pool: Pool; threadId: string; task: Task }): void {
    this.thinksUnasked.add(offeringId);
    this.store.withUser(userId, (db) => {
      db.prepare("UPDATE model_calls SET note = NULL WHERE id = (SELECT max(id) FROM model_calls WHERE pool = ? AND thread = ? AND task = ?) AND offering = ?")
        .run(at.pool, at.threadId, at.task, offeringId);
    });
  }

  /** Whether a model with no thinking levels was seen thinking anyway. */
  thinksOnItsOwn(offeringId: string): boolean {
    return this.thinksUnasked.has(offeringId);
  }

  /**
   * The thinking level a model runs at for a requested one, and a note when it
   * thinks at another level. A model that can't think answers without thinking,
   * saying so unless `unset` (nobody chose a level), its template opens a
   * thought itself (`opensThinking`) or it was seen thinking on its own
   * (sawThinking); one that can't turn
   * thinking off thinks at medium, or the nearest level it has.
   */
  thinkingFor(r: Pick<Resolution, "offering" | "label"> & { endpoint?: Pick<Endpoint, "api"> }, asked: ThinkingLevel = DEFAULT_THINKING, unset = false): { level: ThinkingLevel; note?: string } {
    const levels = r.offering.reasoning ?? [];
    // A template that opens <think> itself with no switch (GLM-5.3-Flash's) thinks on every reply, as startsMidThought has it.
    if (!levels.length) return asked === "off" || unset || r.offering.opensThinking || this.thinksUnasked.has(r.offering.id) ? { level: "off" } : { level: "off", note: `${r.label} can't think, so it answered without thinking` };
    if (asked === "off") {
      if (!r.offering.alwaysThinks && !this.alwaysThinks.has(r.offering.id)) return { level: "off" };
      const level = this.mandatoryThinking(r.offering)!;
      return { level, note: `${r.label} can't turn thinking off, so it thought at ${level}` };
    }
    if ((levels as string[]).includes(asked)) return { level: asked };
    // A host's or LM Studio's thinking switch (one level) is simply on.
    if (levels.length === 1 && (r.endpoint?.api === "host" || r.offering.lmStudio || r.offering.llamaServer)) return { level: levels[0]! };
    const level = nearestLevel(levels, asked)!;
    return { level, note: `${r.label} doesn't think at ${asked}, so it thought at ${level}` };
  }

  // --- Call records: UsageLedger (ledger.ts) keeps them ---

  recordCall(userId: string, call: { pool: Pool; threadId: string; task: Task; resolution: Resolution; note?: string; audioSeconds?: number; images?: number; clip?: boolean }, opts: { retry?: boolean } = {}): number { return this.ledger.recordCall(userId, call, opts); }
  recordPace(userId: string, threadId: string, pace: Omit<Pace, "tokPerSec" | "promptTokPerSec">, task: Task = "chat", pool?: Pool): void { return this.ledger.recordPace(userId, threadId, pace, task, pool); }
  recordSampling(userId: string, callId: number, s: CallSampling): void { return this.ledger.recordSampling(userId, callId, s); }
  recentCalls(userId: string, opts: { limit?: number; threadId?: string; threadIds?: string[]; pool?: Pool; speech?: false } = {}): CallRecord[] { return this.ledger.recentCalls(userId, opts); }
  endpointUses(userId: string, pools: Pool[], now = Date.now()): EndpointUse[] { return this.ledger.endpointUses(userId, pools, now); }
  callHistory(userId: string, opts: { limit: number; offset: number; q: string; pools: Pool[]; threadIds?: string[] }) { return this.ledger.callHistory(userId, opts); }
  addCallTotals(userId: string, pool: Pool, threadId: string, label: string, kind: "local" | "cloud", input: number, output: number): void { return this.ledger.addCallTotals(userId, pool, threadId, label, kind, input, output); }
  usage(userId: string, pool: Pool, threadIds: string[]): UsageRow[] { return this.ledger.usage(userId, pool, threadIds); }
  speedsByOffering(userId: string): Map<string, { tokPerSec?: number; promptTokPerSec?: number }> { return this.ledger.speedsByOffering(userId); }

  // --- Storage ---

  /**
   * A call to the endpoint succeeded: it isn't down, so it can't go stale.
   * Stale counts only failures with no success since.
   */
  reportUp(userId: string, endpointId: string): void {
    this.health.set(endpointId, { up: true, at: Date.now() });
    const sql = "UPDATE endpoints SET down_since = NULL WHERE id = ? AND down_since IS NOT NULL";
    if (this.store.isShared(endpointId)) this.store.self().prepare(sql).run(endpointId);
    else this.store.withUser(userId, (db) => db.prepare(sql).run(endpointId));
  }

  /**
   * A saved workflow's models as offering IDs, so renaming an endpoint breaks
   * nothing and the IDs are indexed and rewritten like any list. A name that
   * isn't one of the user's models is refused.
   */
  workflowSpec<T>(userId: string, spec: T): T {
    const name = (v: unknown) => {
      const ref = typeof v === "string" ? this.find(userId, v) : undefined;
      if (!ref) throw new NoModel(`no model ${String(v)}; name it as <endpoint>/<model>`);
      return ref.offeringId;
    };
    const s = JSON.parse(JSON.stringify(spec ?? {})) as { chain?: { model?: string }[]; council?: { models?: string[] } };
    for (const step of s.chain ?? []) if (step.model) step.model = name(step.model);
    if (s.council?.models) s.council.models = s.council.models.map(name);
    return s as T;
  }

  /** Tells the user something about their models, on the Models page until they dismiss it; the same line once. */
  tell(userId: string, line: string): void {
    this.store.withUser(userId, (db) => { if (!this.notice(userId)?.includes(line)) addNotice(db, [line]); });
  }

  /** Records this user's shared references again, after something outside the router (a saved workflow, a project's settings) changed them. */
  reindex(userId: string): void {
    this.store.withUser(userId, (db) => this.store.index(userId, db));
  }

  /** Records whether an endpoint answered, for stale and for the router's health cache. */
  private seen(ep: Endpoint, up: boolean, userId: string): void {
    this.health.set(ep.id, { up, at: Date.now() });
    const sql = up ? "UPDATE endpoints SET down_since = NULL WHERE id = ?" : "UPDATE endpoints SET down_since = ? WHERE id = ? AND down_since IS NULL";
    const args = up ? [ep.id] : [new Date().toISOString(), ep.id];
    if (ep.shared) this.store.self().prepare(sql).run(...args);
    else this.store.withUser(userId, (db) => db.prepare(sql).run(...args));
  }

}


const clean = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
/** A host status whose updater is at work (host/API.md, "POST /host/v1/update"), short of only downloading an engine, while the host serves. */
/** How long an updating host may go without answering: its updater waits up to five minutes for the new release, then as long for the one it puts back. */
const UPDATE_SILENCE_MS = 15 * 60_000;
function updating(status: unknown): boolean {
  const update = (status as { update?: { state?: string; engines?: unknown } }).update;
  return ["draining", "building", "rolling-back", ...(update?.engines ? [] : ["requested", "fetching"])].includes(update?.state ?? "");
}
