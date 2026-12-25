// Endpoints and presets, plan sign-ins (ChatGPT, Codex, Grok, Claude, OpenRouter), the model libraries, downloads and model hosts.

import { randomUUID } from "node:crypto";
import {
  Locked, type Endpoint, isPlan, type PlanKind, CAPABILITIES, checkTask, type Column, codexSignedIn, codexSignIn, codexSignOut, type CodexBox,
  type CodexSignIn,
} from "@lyrica/core";
import type * as Api from "../api.ts";
import { MODELS_PAGE_CALLS } from "../api.ts";
import { HttpError, route, type Route } from "../http.ts";
import { clearLimit, fallBack } from "../plan-waits.ts";
import {
  claudePlanHome, claudePlanInstalled, claudeSignOut, OPENROUTER_URL, startOpenRouterSignIn, startPlanSignIn,
  type OpenRouterSignIn, type PlanSignIn,
} from "@lyrica/extension";
import type { Lyricad } from "../lyricad.ts";
import { historyQuery } from "../history.ts";
import { unredactUrl } from "../redact.ts";
import { checkPool, display, endpointInfo, owner, presets, shownPools, toOfferingInfo, toRef, toRefs, updates } from "./shared.ts";
import type { RouteContext } from "./context.ts";

/** The most one upload piece may carry, as the host allows (host/API.md, "Uploads"). */
const UPLOAD_PIECE = 64 * 1024 * 1024;

/** How many of a host's newest finished entries its `?preview=1` download list carries (docs/contracts.md). */
const DOWNLOAD_PREVIEW_FINISHED = 20;

/** Sign-ins under way, by ID: each belongs to the user who started it and lasts SIGN_IN_MS. Held in memory only. */
const SIGN_IN_MS = 10 * 60_000;

/** Each user's Codex sign-in under way; it ends when Codex's own device sign-in does. */
const codexSignIns = new Map<string, CodexSignIn>();

async function codexStatus(box: CodexBox, userId: string): Promise<Api.CodexStatus> {
  // While a sign-in is under way, Codex isn't signed in yet; the page asks every few seconds, so don't start Codex to say so.
  const p = codexSignIns.get(userId);
  if (p) return { installed: box.installed, signedIn: false, signIn: { url: p.url, code: p.code } };
  return { installed: box.installed, signedIn: await codexSignedIn(box) };
}

const signIns = new Map<string, { userId: string; plan: PlanKind; signIn: PlanSignIn; name?: string; endpointId?: string; timer: NodeJS.Timeout }>();

function dropSignIn(id: string): void {
  const p = signIns.get(id);
  if (!p) return;
  clearTimeout(p.timer);
  p.signIn.cancel();
  signIns.delete(id);
}

const openRouterSignIns = new Map<string, { userId: string; signIn: OpenRouterSignIn; name: string; shared: boolean; timer: NodeJS.Timeout }>();

function dropOpenRouter(id: string): void {
  const p = openRouterSignIns.get(id);
  if (!p) return;
  clearTimeout(p.timer);
  openRouterSignIns.delete(id);
}

/** Signs the user's Claude Code out in their folder (claude-plan/sign-in.ts). Their home has to be unlocked, unless the plan is signed out already. Every Claude plan of the user's shares that sign-in, so all of them are signed out. */
async function signOutClaude(d: Lyricad, userId: string, ep: Endpoint): Promise<void> {
  let home;
  try { home = claudePlanHome(userId); } catch (err) {
    if (!(err instanceof Locked)) throw err;
    if (ep.signedOut) return;
    throw new HttpError(409, err.message);
  }
  await claudeSignOut(home.dirs, home.executable);
  const { models } = d.services!;
  for (const e of models.endpoints(userId)) if (e.api === "claude") models.setPlanCredential(userId, e.id, null);
}

function offeringInfo(d: Lyricad, userId: string, id: string): Api.OfferingInfo {
  const o = d.services!.models.offering(userId, id);
  if (!o) throw new HttpError(404, `no model ${id}`);
  return toOfferingInfo(o.endpoint, o.offering);
}

/** Only known capabilities, of the right types. With `clearing`, null clears one. */
function capabilities(input: object, clearing = false): Record<string, number | boolean | string | string[] | { voices: Api.Voice[] } | null> {
  const out: Record<string, number | boolean | string | string[] | { voices: Api.Voice[] } | null> = {};
  const levels = ["low", "medium", "high"];
  for (const k of CAPABILITIES) {
    const v = (input as Record<string, unknown>)[k];
    if (v === undefined) continue;
    if (v === null && clearing) out[k] = null;
    else if (k === "useFor" && typeof v === "string" && ["fast", "quality", "both"].includes(v)) out[k] = v;
    else if (k === "contextWindow" && typeof v === "number" && v > 0) out[k] = Math.floor(v);
    else if (k === "reasoning" && Array.isArray(v) && v.every((l) => levels.includes(l))) out[k] = levels.filter((l) => v.includes(l));
    // Each voice is checked in core.
    else if (k === "speak" && v && typeof v === "object" && Array.isArray((v as { voices?: unknown }).voices)) {
      const { voices, instruct } = v as { voices: Api.Voice[]; instruct?: unknown };
      if (instruct !== undefined && instruct !== true) throw new HttpError(400, "speak.instruct is true, or left out");
      out[k] = { voices, ...(instruct ? { instruct: true as const } : {}) };
    }
    else if (k !== "contextWindow" && k !== "reasoning" && k !== "speak" && k !== "useFor" && typeof v === "boolean") out[k] = v;
    else throw new HttpError(400, `${k} must be ${k === "useFor" ? "fast, quality or both" : k === "contextWindow" ? "a number of tokens" : k === "reasoning" ? "a list of low, medium and high" : k === "speak" ? "{ voices: [{ id, language }], instruct?: true }" : "true or false"}`);
  }
  return out;
}

function endpoints(d: Lyricad, userId: string): Api.EndpointInfo[] {
  return d.services!.models.endpoints(userId).map((e) => endpointInfo(d, userId, e.id));
}

function checkColumn(column: string | undefined): Column {
  if (column !== "private" && column !== "general") throw new HttpError(404, "the columns are private and general");
  return column;
}

function strings(list: unknown): string[] {
  if (!Array.isArray(list) || list.some((x) => typeof x !== "string")) throw new HttpError(400, "expected a list of addresses");
  return list as string[];
}

/** The release Lyrica runs, by its update tag: what a model host updates to. A latest merge (tag `main`) has none. */
function runningRelease(d: Lyricad): { tag?: string; commit: string } | undefined {
  const r = updates(d).releases.find((x) => x.running);
  if (!r || !/^[0-9a-f]{40}$/.test(r.commit)) return undefined;
  // A latest merge is labelled "main": the host gets its commit alone.
  return r.tag?.startsWith("update/") ? { tag: r.tag, commit: r.commit } : { commit: r.commit };
}

/** Endpoints and profiles. */
export function endpointRoutes(c: RouteContext): Route[] {
  const { d, s, u } = c;
  return [
    route("GET", `${u}/endpoints`, (r) => endpoints(d, d.userFor(r).id)),
    route("POST", `${u}/endpoints`, async (r) => {
      const user = d.userFor(r);
      const input = await r.json<Api.EndpointInput>();
      if (input.api === "claude-console") {
        if (input.kind !== undefined || input.baseUrl !== undefined) throw new HttpError(400, "A Claude Console endpoint is cloud and uses Anthropic's fixed API URL.");
        const ep = await s().models.addClaudeConsole(user, input, { shared: !!input.shared });
        return endpointInfo(d, user.id, ep.id);
      }
      if (input.api !== undefined && input.api !== "openai-compatible") throw new HttpError(400, "Unknown endpoint API.");
      const ep = s().models.addEndpoint(user, { name: input.name, kind: input.kind, baseUrl: input.baseUrl, apiKey: input.apiKey }, { shared: !!input.shared });
      await s().models.discover(user, ep.id).catch(() => {}); // a server that's down now can be discovered later
      return endpointInfo(d, user.id, ep.id);
    }),
  ];
}

/** Plans: ChatGPT and Codex (sign in, then the address the browser was sent to), Grok (a device code) and Claude (Claude Code's own sign-in, then the code claude.ai shows). */
export function planRoutes(c: RouteContext): Route[] {
  const { d, s, u } = c;
  return [
    route("POST", `${u}/plans/sign-in`, async (r) => {
      const user = d.userFor(r);
      const input = await r.json<Api.PlanSignInStart>();
      const endpointId = input.endpointId === undefined ? undefined : String(input.endpointId);
      const name = input.name === undefined ? undefined : String(input.name).trim();
      const plan = endpointId ? s().models.endpoint(user.id, endpointId)?.api : input.plan;
      if (!isPlan(plan)) throw new HttpError(endpointId ? 404 : 400, endpointId ? "no such plan" : "a plan is ChatGPT, Codex, Grok or Claude");
      if (!endpointId) {
        if (!name) throw new HttpError(400, "a plan needs a name");
        s().models.checkEndpointName(name);
        if (s().models.findEndpoint(user.id, name)) throw new HttpError(400, `endpoint ${name} already exists`);
      }
      for (const [id, p] of signIns) if (p.userId === user.id) dropSignIn(id);
      let signIn: PlanSignIn;
      try {
        signIn = await startPlanSignIn(plan, s().models.installationId(), user.id);
      } catch (err) {
        // Claude's sign-in runs in the user's home workspace, which has to be unlocked.
        if (err instanceof Locked) throw new HttpError(409, err.message);
        // Claude Code not running here, or giving no address: its own one line (claude-plan/sign-in.ts).
        if (plan === "claude") throw new HttpError(400, (err as Error).message);
        throw err;
      }
      const id = randomUUID();
      signIns.set(id, { userId: user.id, plan, signIn, ...(name ? { name } : {}), ...(endpointId ? { endpointId } : {}), timer: setTimeout(() => dropSignIn(id), SIGN_IN_MS).unref() });
      return { id, url: signIn.url, ...(signIn.code ? { code: signIn.code } : {}) } satisfies Api.PlanSignInStarted;
    }),
    route("POST", `${u}/plans/sign-in/:signInId`, async (r) => {
      const user = d.userFor(r);
      const p = signIns.get(r.params.signInId!);
      if (!p || p.userId !== user.id) throw new HttpError(404, "this sign-in has ended; start again");
      const { redirectUrl, code } = await r.json<Api.PlanSignInFinish>();
      const pasted = p.plan === "claude" ? code : redirectUrl;
      let credential;
      try {
        credential = await p.signIn.finish(pasted === undefined ? undefined : String(pasted));
      } catch (err) {
        // Claude Code's refusal is one line of its own, with nothing shaped like a code or token in it (claude-plan/sign-in.ts).
        if (p.plan === "claude") throw new HttpError(400, (err as Error).message);
        throw err;
      } finally {
        dropSignIn(r.params.signInId!);
      }
      if (p.endpointId) {
        s().models.setPlanCredential(user.id, p.endpointId, credential);
        return endpointInfo(d, user.id, p.endpointId);
      }
      const ep = s().models.addPlan(user, { name: p.name!, plan: p.plan, credential });
      await s().models.discover(user, ep.id);
      return endpointInfo(d, user.id, ep.id);
    }),
    route("DELETE", `${u}/plans/sign-in/:signInId`, (r) => {
      const p = signIns.get(r.params.signInId!);
      if (p && p.userId === d.userFor(r).id) dropSignIn(r.params.signInId!);
      return { ok: true };
    }),
  ];
}

/** OpenRouter: approve on its page, paste the code it shows; the key it returns is a plain cloud endpoint's. */
export function openRouterRoutes(c: RouteContext): Route[] {
  const { d, s, u } = c;
  return [
    route("POST", `${u}/openrouter/sign-in`, async (r) => {
      const user = d.userFor(r);
      const input = await r.json<Api.OpenRouterSignInStart>();
      const name = String(input.name ?? "").trim();
      if (!name) throw new HttpError(400, "an endpoint needs a name");
      s().models.checkEndpointName(name);
      if (s().models.findEndpoint(user.id, name)) throw new HttpError(400, `endpoint ${name} already exists`);
      for (const [id, p] of openRouterSignIns) if (p.userId === user.id) dropOpenRouter(id);
      const signIn = startOpenRouterSignIn();
      const id = randomUUID();
      openRouterSignIns.set(id, { userId: user.id, signIn, name, shared: !!input.shared, timer: setTimeout(() => dropOpenRouter(id), SIGN_IN_MS).unref() });
      return { id, url: signIn.url } satisfies Api.PlanSignInStarted;
    }),
    route("POST", `${u}/openrouter/sign-in/:signInId`, async (r) => {
      const user = d.userFor(r);
      const p = openRouterSignIns.get(r.params.signInId!);
      if (!p || p.userId !== user.id) throw new HttpError(404, "this sign-in has ended; start again");
      const { code } = await r.json<Api.OpenRouterSignInFinish>();
      let apiKey;
      try {
        apiKey = await p.signIn.finish(String(code ?? ""));
      } catch (e) {
        throw new HttpError(400, e instanceof Error ? e.message : "the sign-in failed");
      } finally {
        dropOpenRouter(r.params.signInId!);
      }
      const ep = s().models.addEndpoint(user, { name: p.name, kind: "cloud", baseUrl: OPENROUTER_URL, apiKey }, { shared: p.shared });
      await s().models.discover(user, ep.id).catch(() => {});
      return endpointInfo(d, user.id, ep.id);
    }),
    route("DELETE", `${u}/openrouter/sign-in/:signInId`, (r) => {
      const p = openRouterSignIns.get(r.params.signInId!);
      if (p && p.userId === d.userFor(r).id) dropOpenRouter(r.params.signInId!);
      return { ok: true };
    }),
    route("DELETE", `${u}/endpoints/:endpointId`, async (r): Promise<Api.RemovedEndpoint> => {
      const user = d.userFor(r);
      const ep = s().models.endpoint(user.id, r.params.endpointId!);
      // A Claude plan's sign-in is Claude Code's, in the user's folder: removing the plan signs it out there too.
      if (ep?.api === "claude") await signOutClaude(d, user.id, ep);
      s().models.removeEndpoint(user, r.params.endpointId!);
      // Removed in Lyrica whatever the host says; only a host that couldn't be reached is worth a word.
      if (ep?.api === "host" && (await s().models.releaseHost(ep)) === "failed") return { ok: true, stillPaired: true };
      return { ok: true };
    }),
    route("POST", `${u}/endpoints/:endpointId/discover`, async (r) => {
      const user = d.userFor(r);
      await s().models.discover(user, r.params.endpointId!);
      return endpointInfo(d, user.id, r.params.endpointId!);
    }),
    route("POST", `${u}/endpoints/:endpointId/models`, async (r) => {
      const user = d.userFor(r);
      const m = await r.json<Api.ModelInput>();
      const o = s().models.addModel(user, r.params.endpointId!, { ...capabilities(m), modelId: String(m.modelId ?? "") });
      return offeringInfo(d, user.id, o.id);
    }),
    route("GET", `${u}/endpoints/:endpointId/probe`, (r) => s().models.probe(d.userFor(r).id, r.params.endpointId!)),
    route("PATCH", `${u}/endpoints/:endpointId`, async (r) => {
      const user = d.userFor(r);
      const c = await r.json<Api.EndpointChange & { api?: string; kind?: string }>();
      if (c.api !== undefined || c.kind !== undefined) throw new HttpError(400, "An endpoint's kind and API cannot be changed.");
      s().models.editEndpoint(user, r.params.endpointId!, {
        ...(c.name !== undefined ? { name: String(c.name) } : {}),
        ...(c.baseUrl !== undefined ? { baseUrl: unredactUrl(String(c.baseUrl), s().models.endpoint(user.id, r.params.endpointId!)?.baseUrl ?? "") } : {}),
        ...(c.apiKey !== undefined ? { apiKey: c.apiKey === null ? null : String(c.apiKey) } : {}),
        ...(c.paused !== undefined ? { paused: c.paused === true } : {}),
      });
      if (c.plainPrompt !== undefined) s().models.setPlainPrompt(user.id, r.params.endpointId!, c.plainPrompt === true);
      return endpointInfo(d, user.id, r.params.endpointId!);
    }),
    route("GET", `${u}/plans/claude`, async (r): Promise<Api.ClaudePlanStatus> => { d.userFor(r); return { installed: await claudePlanInstalled() }; }),
    route("POST", `${u}/endpoints/:endpointId/sign-out`, async (r) => {
      const user = d.userFor(r);
      const ep = s().models.endpoint(user.id, r.params.endpointId!);
      if (!isPlan(ep?.api) || ep.shared) throw new HttpError(404, "no such plan");
      if (ep.api === "claude") await signOutClaude(d, user.id, ep);
      s().models.setPlanCredential(user.id, ep.id, null);
      return endpointInfo(d, user.id, ep.id);
    }),
    route("POST", `${u}/endpoints/:endpointId/fall-back`, (r) => {
      fallBack(d, d.userFor(r).id, r.params.endpointId!);
      return { ok: true };
    }),
    route("POST", `${u}/endpoints/:endpointId/clear-limit`, (r) => {
      const user = d.userFor(r);
      clearLimit(d, user, r.params.endpointId!);
      return endpointInfo(d, user.id, r.params.endpointId!);
    }),
    route("POST", `${u}/endpoints/:endpointId/reset-ids`, (r) => {
      const user = d.userFor(r);
      return endpointInfo(d, user.id, s().models.resetIds(user, r.params.endpointId!));
    }),
    route("POST", `${u}/endpoints/:endpointId/merge`, async (r) => {
      const user = d.userFor(r);
      const { into } = await r.json<Api.MergeInput>();
      s().models.merge(user, r.params.endpointId!, String(into ?? ""));
      return endpointInfo(d, user.id, String(into));
    }),
    route("POST", `${u}/hosts`, async (r) => {
      const user = d.userFor(r);
      const h = await r.json<Api.HostInput>();
      const ep = await s().models.pairHost(user, { name: String(h.name ?? ""), addresses: strings(h.addresses), code: String(h.code ?? "") }, { shared: !!h.shared });
      await s().models.discover(user, ep.id).catch(() => {}); // a host that's paused now is read later
      return endpointInfo(d, user.id, ep.id);
    }),
    route("POST", `${u}/hosts/:endpointId/pair`, async (r) => {
      const user = d.userFor(r);
      const { code } = await r.json<Api.HostRepair>();
      const ep = s().models.endpoint(user.id, r.params.endpointId!);
      if (!ep || ep.api !== "host") throw new HttpError(404, "no such model host");
      await s().models.pairHost(user, { name: ep.name, addresses: ep.addresses ?? [], code: String(code ?? "") }, { endpointId: ep.id });
      return endpointInfo(d, user.id, ep.id);
    }),
    route("PUT", `${u}/hosts/:endpointId/addresses`, async (r) => {
      const user = d.userFor(r);
      const { addresses } = await r.json<Api.HostAddresses>();
      s().models.setHostAddresses(user, r.params.endpointId!, strings(addresses));
      return endpointInfo(d, user.id, r.params.endpointId!);
    }),
    route("GET", `${u}/hosts/:endpointId/status`, async (r) => (await s().models.hostStatus(d.userFor(r).id, r.params.endpointId!)) as Api.HostStatus),
  ];
}

/** The model libraries, downloads and host management. */
export function libraryRoutes(c: RouteContext): Route[] {
  const { d, s, u } = c;
  return [
    route("GET", `${u}/library/text`, (r): Api.TextLibrary => {
      const q = r.query;
      const kind = q.get("kind");
      const capability = q.get("capability");
      if (kind && kind !== "cloud" && kind !== "local") throw new HttpError(400, "kind is cloud or local");
      if (capability && !["tools", "vision", "embedding", "image"].includes(capability)) throw new HttpError(400, "capability is tools, vision, embedding or image");
      return s().models.textLibrary(d.userFor(r).id, {
        ...(q.get("search") ? { search: q.get("search")! } : {}), ...(kind ? { kind: kind as "cloud" | "local" } : {}),
        ...(q.get("endpoint") ? { endpointId: q.get("endpoint")! } : {}), ...(capability ? { capability: capability as "tools" } : {}),
        offset: Number(q.get("offset") ?? 0) || 0, limit: Number(q.get("limit") ?? 50) || 50,
      });
    }),
    route("PUT", `${u}/offerings/:offeringId/star`, async (r) => {
      const { starred } = await r.json<{ starred: boolean }>();
      s().models.star(d.userFor(r).id, r.params.offeringId!, !!starred);
      return { ok: true };
    }),
    route("PUT", `${u}/offerings/:offeringId/display-name`, async (r) => {
      const { displayName } = await r.json<{ displayName: string | null }>();
      await s().models.setDisplayName(d.userFor(r), r.params.offeringId!, displayName);
      return { ok: true };
    }),
    route("PUT", `${u}/offerings/:offeringId/separate`, async (r) => {
      const { separate } = await r.json<{ separate: boolean }>();
      s().models.notThisModel(d.userFor(r), r.params.offeringId!, !!separate);
      return { ok: true };
    }),
    route("POST", `${u}/offerings/:offeringId/delete-copy`, async (r): Promise<Api.DeleteCopy> => {
      const { confirm, preview } = await r.json<{ confirm?: boolean; preview?: string }>();
      return s().models.deleteCopy(d.userFor(r), r.params.offeringId!, { confirm: !!confirm, preview });
    }),
    route("GET", `${u}/hub-tokens`, (r): Api.HubTokenInfo[] => s().models.hubTokens(d.userFor(r).id)),
    route("PUT", `${u}/hub-tokens/:hub`, async (r): Promise<Api.HubTokenInfo[]> => {
      const user = d.userFor(r);
      const t = await r.json<Api.HubTokenInput>();
      s().models.setHubToken(user, r.params.hub as Api.Hub, String(t.token ?? ""), { shared: !!t.shared });
      return s().models.hubTokens(user.id);
    }),
    route("DELETE", `${u}/hub-tokens/:hub`, (r): Api.HubTokenInfo[] => {
      const user = d.userFor(r);
      s().models.removeHubToken(user, r.params.hub as Api.Hub, { shared: r.query.get("shared") === "1" });
      return s().models.hubTokens(user.id);
    }),
    route("GET", `${u}/hosts/:endpointId/hub/files`, async (r) => {
      const source = r.query.get("source");
      if (source !== "huggingface" && source !== "modelscope" && source !== "civitai") throw new HttpError(400, "source is huggingface, modelscope or civitai");
      return s().models.hubFiles(d.userFor(r), r.params.endpointId!, { source, repo: String(r.query.get("repo") ?? ""), ...(r.query.get("revision") ? { revision: r.query.get("revision")! } : {}) });
    }),
    route("POST", `${u}/hosts/:endpointId/downloads`, async (r) => s().models.startDownload(d.userFor(r), r.params.endpointId!, await r.json<Api.DownloadInput>())),
    route("GET", `${u}/hosts/:endpointId/downloads`, async (r) => {
      const result = await s().models.downloads(d.userFor(r), r.params.endpointId!);
      if (r.query.get("preview") !== "1") return result;
      const downloads = result.downloads as Api.HostDownload[];
      const active = downloads.filter((x) => ["queued", "downloading", "uploading", "verifying"].includes(x.state));
      const finished = downloads.filter((x) => !active.includes(x)).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
      return { downloads: [...active, ...finished.slice(0, DOWNLOAD_PREVIEW_FINISHED)], finishedTotal: finished.length };
    }),
    route("POST", `${u}/hosts/:endpointId/uploads`, async (r) => s().models.startUpload(d.userFor(r), r.params.endpointId!, await r.json<Api.UploadInput>())),
    route("PUT", `${u}/hosts/:endpointId/uploads/:uploadId`, async (r) => {
      const offset = Number(r.query.get("offset"));
      if (!Number.isSafeInteger(offset) || offset < 0) throw new HttpError(400, "offset is a byte count");
      // One piece is held in memory at a time per request, never written to disk here.
      return s().models.uploadPiece(d.userFor(r), r.params.endpointId!, r.params.uploadId!, offset, await r.bytes(UPLOAD_PIECE));
    }),
    route("DELETE", `${u}/hosts/:endpointId/downloads/:downloadId`, async (r) => s().models.cancelDownload(d.userFor(r), r.params.endpointId!, r.params.downloadId!)),
    route("GET", `${u}/hosts/:endpointId/images`, async (r) => s().models.imageLibrary(d.userFor(r).id, r.params.endpointId!)),
    route("GET", `${u}/hosts/:endpointId/text-starters`, async (r) => s().models.textStarters(d.userFor(r).id, r.params.endpointId!)),
    route("POST", `${u}/hosts/:endpointId/text-starters/:starterId/download`, async (r) => s().models.downloadTextStarter(d.userFor(r), r.params.endpointId!, r.params.starterId!, await r.json<unknown>())),
    route("GET", `${u}/hosts/:endpointId/starters`, async (r) => ({ starters: await s().models.starters(d.userFor(r).id, r.params.endpointId!) })),
    route("POST", `${u}/hosts/:endpointId/starters/:starterId/install`, async (r) => s().models.installStarter(d.userFor(r), r.params.endpointId!, r.params.starterId!, await r.json<unknown>())),
    route("POST", `${u}/hosts/:endpointId/recipes/:recipeId`, async (r) => {
      const a = await r.json<Api.RecipeAction>();
      if (!["confirm", "ignore", "download-parts", "delete", "change", "copy", "copy-to"].includes(a.do)) throw new HttpError(400, "a recipe can be confirmed, ignored, changed, copied, copied to another host, deleted, or have its parts downloaded");
      return s().models.recipe(d.userFor(r), r.params.endpointId!, r.params.recipeId!, a as never);
    }),
    route("POST", `${u}/hosts/:endpointId/manage`, async (r) => {
      const m = await r.json<Api.HostManage>();
      if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(m.method)) throw new HttpError(400, "method is GET, POST, PUT, PATCH or DELETE");
      return s().models.manageHost(d.userFor(r), r.params.endpointId!, m.method, String(m.path ?? ""), m.body);
    }),
    route("GET", `${u}/offerings/:offeringId/serving`, async (r): Promise<Api.ServingSettings> => s().models.servingSettings(d.userFor(r).id, r.params.offeringId!)),
    route("PUT", `${u}/offerings/:offeringId/serving`, async (r) => {
      const b = await r.json<{ settings?: unknown; anyway?: unknown } | null>();
      if (!b || typeof b.settings !== "object" || !b.settings || Array.isArray(b.settings)) throw new HttpError(400, "send { settings }");
      return s().models.setServingSettings(d.userFor(r), r.params.offeringId!, b.settings as Record<string, unknown>, { anyway: b.anyway === true });
    }),
    route("POST", `${u}/offerings/:offeringId/lookup`, async (r): Promise<Api.ServingSettings> => {
      const b = await r.json<{ repo?: unknown } | null>();
      if (b?.repo !== undefined && (typeof b.repo !== "string" || !b.repo.trim() || b.repo.length > 300)) throw new HttpError(400, "repo is owner/name");
      return s().models.lookupRecommended(d.userFor(r), r.params.offeringId!, b?.repo as string | undefined);
    }),
    route("POST", `${u}/offerings/:offeringId/reload`, async (r) => s().models.reloadModel(d.userFor(r), r.params.offeringId!)),
    route("GET", `${u}/hosts/:endpointId/dashboard`, (r) => ({ url: s().models.hostDashboard(d.userFor(r), r.params.endpointId!) })),
    route("GET", `${u}/models/page`, async (r): Promise<Api.ModelsPage> => {
      const user = d.userFor(r);
      const m = s().models;
      const pools = shownPools(display(d, user.id));
      const release = runningRelease(d);
      // A ChatGPT plan signed in before it had an image model finds it here, as at an image call.
      await m.planImages(user.id);
      const eps = m.endpoints(user.id);
      // One look per endpoint, within 3 s, so a host that's off doesn't hold the page.
      const looks = await Promise.all(eps.map(async (e) => ({ e, look: await m.pageStatus(user.id, e.id).catch((err: Error) => ({ state: "down" as const, error: err.message, status: undefined, warning: undefined, unpaired: undefined })) })));
      const starred = m.starredIds(user.id);
      const live = looks.map(({ e, look }) => {
        const info = endpointInfo(d, user.id, e.id);
        return { ...info, models: info.models.map((o) => (starred.has(o.id) ? { ...o, starred: true } : o)), state: look.state, ...(look.warning ? { warning: look.warning } : {}) };
      });
      const hosts = looks.filter(({ e }) => e.api === "host").map(({ e, look }) => look.status
        ? { endpointId: e.id, status: look.status as Api.HostStatus }
        : { endpointId: e.id, error: look.error ?? `${e.name} is down`, ...(look.unpaired ? { unpaired: true as const } : {}) });
      return { endpoints: live, hosts, presets: presets(d, user.id), calls: m.callHistory(user.id, { limit: MODELS_PAGE_CALLS, offset: 0, q: "", pools }).entries, endpointUses: m.endpointUses(user.id, pools), notice: m.notice(user.id), cleanup: m.cleanup(user.id).length, ...(release ? { release } : {}) };
    }),
    route("POST", `${u}/hosts/:endpointId/update`, async (r) => {
      const release = runningRelease(d);
      if (!release) throw new HttpError(409, "This server isn't running a release from its updater. Update it first, in Administration → Updates.");
      return (await s().models.hostUpdate(d.userFor(r), r.params.endpointId!, release)) as Api.HostStatus;
    }),
    route("POST", `${u}/hosts/:endpointId/models-folder`, async (r) => {
      const body = await r.json<{ path?: unknown; extra?: unknown } | null>();
      const path = body?.path, extra = body?.extra;
      if (typeof path !== "string" || !path.trim()) throw new HttpError(400, "path is the models folder on the host machine");
      const folder = (e: unknown) => typeof (e as { name?: unknown })?.name === "string" && typeof (e as { path?: unknown })?.path === "string";
      if (extra !== undefined && (!Array.isArray(extra) || extra.length > 8 || !extra.every(folder))) throw new HttpError(400, "extra is a list of at most 8 { name, path }");
      const list = (extra as { name: string; path: string }[] | undefined)?.map((e) => ({ name: e.name.trim(), path: e.path.trim() }));
      return (await s().models.hostModelsFolder(d.userFor(r), r.params.endpointId!, path.trim(), list)) as Api.HostStatus;
    }),
    route("POST", `${u}/hosts/:endpointId/engines`, async (r) => {
      const engines = (await r.json<{ engines?: unknown } | null>())?.engines;
      if (!Array.isArray(engines) || engines.length > 32 || !engines.every((e) => typeof e === "string" && /^[a-z0-9-]{1,32}$/.test(e))) throw new HttpError(400, "engines is a list of engine IDs");
      return (await s().models.hostEngines(d.userFor(r), r.params.endpointId!, engines as string[])) as Api.HostStatus;
    }),
    route("POST", `${u}/hosts/:endpointId/:action`, async (r) => {
      const action = r.params.action;
      if (action !== "pause" && action !== "resume" && action !== "restart") throw new HttpError(404, "a host can be paused, resumed or restarted");
      return (await s().models.hostControl(d.userFor(r), r.params.endpointId!, action)) as Api.HostStatus;
    }),
    route("PATCH", `${u}/endpoints/:endpointId/models`, async (r) => {
      const user = d.userFor(r);
      const c = await r.json<Api.ModelsEnabledChange>();
      if (typeof c.disabled !== "boolean") throw new HttpError(400, "disabled is true or false");
      const own = new Set(s().models.offerings(user.id, r.params.endpointId!).map((o) => o.id));
      const ids = c.offeringIds === undefined ? [...own] : c.offeringIds;
      if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string" || !own.has(id))) throw new HttpError(400, "offeringIds names models of this endpoint");
      s().models.setDisabled(user, ids, c.disabled);
      return endpointInfo(d, user.id, r.params.endpointId!);
    }),
    route("PATCH", `${u}/offerings/:offeringId`, async (r) => {
      const user = d.userFor(r);
      const c = await r.json<Api.CapabilitiesChange>();
      s().models.setCapabilities(user, r.params.offeringId!, capabilities(c, true));
      return offeringInfo(d, user.id, r.params.offeringId!);
    }),
    route("GET", `${u}/offerings/:offeringId/settings`, async (r): Promise<Api.OfferingSettings> => {
      const user = d.userFor(r);
      // The context LM Studio has it loaded with now, not when the endpoint was last read.
      await s().models.refreshServed(user.id, r.params.offeringId!).catch(() => {});
      return s().models.offeringSettings(user.id, r.params.offeringId!);
    }),
    route("PUT", `${u}/offerings/:offeringId/settings`, async (r): Promise<Api.OfferingSettings> => {
      const user = d.userFor(r);
      const c = await r.json<Api.OfferingSettingsChange | null>();
      if (!c || typeof c !== "object" || Array.isArray(c)) throw new HttpError(400, "send { scope, values }");
      if (c.scope !== undefined && c.scope !== "shared" && c.scope !== "mine") throw new HttpError(400, "scope is shared or mine");
      if (!c.values || typeof c.values !== "object" || Array.isArray(c.values)) throw new HttpError(400, "values is an object of settings");
      s().models.setOfferingSettings(user, r.params.offeringId!, c.values, c.scope ?? "mine");
      return s().models.offeringSettings(user.id, r.params.offeringId!);
    }),
    route("DELETE", `${u}/offerings/:offeringId`, (r) => {
      s().models.removeOffering(d.userFor(r), r.params.offeringId!);
      return { ok: true };
    }),
    route("POST", `${u}/offerings/:offeringId/replace`, async (r) => {
      const { with: to } = await r.json<Api.ReplaceInput>();
      s().models.replace(d.userFor(r), r.params.offeringId!, String(to ?? ""));
      return { ok: true };
    }),
    route("GET", `${u}/offerings/:offeringId/same`, (r) => {
      const user = d.userFor(r);
      return s().models.sameModel(user.id, r.params.offeringId!).map((ref) => offeringInfo(d, user.id, ref.offeringId));
    }),
    route("GET", `${u}/models/cleanup`, (r): Api.CleanupItem[] => {
      const user = d.userFor(r);
      return s().models.cleanup(user.id).map((c) => ({
        ...(c.endpoint ? { endpoint: { id: c.endpoint.id, name: c.endpoint.name, shared: c.endpoint.shared, ...(c.endpoint.downSince ? { downSince: c.endpoint.downSince } : {}) } } : {}),
        ...(c.offering ? { offering: offeringInfo(d, user.id, c.offering.id) } : {}),
        label: c.label, usedIn: c.usedIn, otherUsers: c.otherUsers, ...(c.suggestion ? { suggestion: c.suggestion } : {}),
      }));
    }),
    route("GET", `${u}/models/notice`, (r): Api.ModelsNotice => ({ lines: s().models.notice(d.userFor(r).id) })),
    route("DELETE", `${u}/models/notice`, (r) => { s().models.dismissNotice(d.userFor(r).id); return { ok: true }; }),
    route("GET", `${u}/models/downloads/history`, async (r): Promise<Api.DownloadHistory> => {
      const user = d.userFor(r), opts = historyQuery(r.query);
      const hosts = s().models.endpoints(user.id).filter((ep) => ep.api === "host" && (!ep.shared || user.admin));
      const lists = await Promise.all(hosts.map(async (ep) => {
        // A host that can't be reached holds back only its own entries: the page reads each host's list too, and says which didn't answer.
        const result = await s().models.downloads(user, ep.id).catch(() => ({ downloads: [] }));
        return (result.downloads as Api.HostDownload[]).filter((x) => !["queued", "downloading", "uploading", "verifying"].includes(x.state))
          .filter((x) => [ep.name, x.path, x.source, x.repo, x.state, x.startedAt, x.error].join(" ").toLowerCase().includes(opts.q.toLowerCase()))
          .map((download) => ({ endpointId: ep.id, download }));
      }));
      const entries = lists.flat().sort((a, b) => b.download.startedAt.localeCompare(a.download.startedAt) || b.download.id.localeCompare(a.download.id) || a.endpointId.localeCompare(b.endpointId));
      return { total: entries.length, entries: entries.slice(opts.offset, opts.offset + opts.limit) };
    }),
    route("GET", `${u}/models/calls/history`, (r): Api.HistoryPage<Api.CallInfo> => {
      const user = d.userFor(r), opts = historyQuery(r.query);
      let pools = shownPools(display(d, user.id));
      const project = r.query.get("project");
      const pool = checkPool(r.query.get("pool") ?? "general");
      if (project) {
        if (!pools.includes(pool)) throw new HttpError(404, "no such project");
        pools = [pool];
      }
      const threadIds = project ? owner(d, user, (o) => o[pool].projectThreads(project)) : undefined;
      return s().models.callHistory(user.id, { ...opts, pools, ...(threadIds ? { threadIds } : {}) });
    }),
    route("GET", `${u}/models/calls`, (r): Api.CallInfo[] => {
      const user = d.userFor(r);
      const project = r.query.get("project");
      if (!project) return s().models.recentCalls(user.id);
      // A project's calls: its chat's and its threads', in the pool it is in.
      const pool = checkPool(r.query.get("pool") ?? "general");
      const ids = owner(d, user, (o) => o[pool].projectThreads(project));
      return s().models.recentCalls(user.id, { pool, threadIds: ids });
    }),
    route("GET", `${u}/presets`, (r) => presets(d, d.userFor(r).id)),
    route("PATCH", `${u}/presets`, async (r) => {
      const user = d.userFor(r);
      const c = await r.json<Api.PresetsChange>();
      if (c.thinking !== undefined) s().models.setDefaultThinking(user.id, c.thinking);
      if (c.fallback !== undefined) s().models.setDefaultFallback(user.id, c.fallback);
      if (c.readAloudLive !== undefined) s().models.setDefaultReadAloudLive(user.id, c.readAloudLive);
      if (c.freeOnly !== undefined) s().models.setFreeOnly(user.id, c.freeOnly);
      if (c.readDaily !== undefined) s().models.setReadDaily(user.id, c.readDaily);
      return presets(d, user.id);
    }),
    route("POST", `${u}/presets`, async (r): Promise<Api.Presets> => {
      const user = d.userFor(r);
      const c = await r.json<{ name: string; column: Column }>();
      const column = checkColumn(c.column);
      s().models.addPreset(user.id, { name: String(c.name ?? ""), scope: column === "private" ? "private" : "general" }, column);
      return presets(d, user.id);
    }),
    route("PATCH", `${u}/presets/:id`, async (r): Promise<Api.Presets> => {
      const user = d.userFor(r);
      const c = await r.json<{ name: string }>();
      s().models.editPreset(user.id, r.params.id!, { name: String(c.name ?? "") });
      return presets(d, user.id);
    }),
    route("DELETE", `${u}/presets/:id`, (r): Api.Presets => {
      const user = d.userFor(r);
      s().models.removePreset(user.id, r.params.id!);
      return presets(d, user.id);
    }),
    route("PUT", `${u}/columns/:column`, async (r): Promise<Api.Presets> => {
      const user = d.userFor(r);
      const column = checkColumn(r.params.column!);
      const c = await r.json<{ preset: string }>();
      s().models.useColumnPreset(user.id, column, String(c.preset ?? ""));
      return presets(d, user.id);
    }),
    route("PUT", `${u}/columns/:column/:task`, async (r): Promise<Api.Presets> => {
      const user = d.userFor(r);
      const column = checkColumn(r.params.column!);
      const c = await r.json<Api.ColumnTaskChange>();
      const entry = "same" in c ? { same: checkTask(String(c.same)) } : "models" in c ? (c.models ? toRefs(c.models) : undefined) : c.model ? [toRef(c.model)] : undefined;
      s().models.setColumnTask(user.id, column, checkTask(r.params.task!), entry);
      return presets(d, user.id);
    }),
    route("POST", `${u}/columns/:column/save`, async (r): Promise<Api.Presets> => {
      const user = d.userFor(r);
      const column = checkColumn(r.params.column!);
      const c = await r.json<{ preset?: string; name?: string }>();
      if (c.preset !== undefined) s().models.savePreset(user.id, String(c.preset), column);
      else {
        const p = s().models.addPreset(user.id, { name: String(c.name ?? ""), scope: column === "private" ? "private" : "general" }, column);
        s().models.useColumnPreset(user.id, column, p.id);
      }
      return presets(d, user.id);
    }),

  ];
}

/** Codex, which makes ChatGPT Images (docs/models.md, "Image canvases"). */
export function codexRoutes(c: RouteContext): Route[] {
  const { d, s, u } = c;
  return [
    route("GET", `${u}/codex`, async (r): Promise<Api.CodexStatus> => codexStatus(s().workspace.codexBox(d.userFor(r).id), d.userFor(r).id)),
    route("POST", `${u}/codex/sign-in`, async (r): Promise<Api.CodexStatus> => {
      const user = d.userFor(r), box = s().workspace.codexBox(user.id);
      if (!box.installed) throw new HttpError(409, "Codex isn't installed on this server");
      codexSignIns.get(user.id)?.cancel();
      const signIn = await codexSignIn(box);
      codexSignIns.set(user.id, signIn);
      void signIn.done.finally(() => { if (codexSignIns.get(user.id) === signIn) codexSignIns.delete(user.id); });
      return codexStatus(box, user.id);
    }),
    route("DELETE", `${u}/codex`, async (r): Promise<Api.CodexStatus> => {
      const user = d.userFor(r), box = s().workspace.codexBox(user.id);
      codexSignIns.get(user.id)?.cancel();
      codexSignIns.delete(user.id);
      await codexSignOut(box);
      return codexStatus(box, user.id);
    }),

  ];
}
