import { ARTIFACT_LIMIT, ArtifactError, artifactExtension, artifactKind, buildReactPage, checkLoras, type ThreadLoras, DEFAULT_THINKING, PushStore, titleFromName, type Artifact, type ArtifactKind, type OutputSort, type PushSettings, type SkillLibrary } from "@lyrica/core";
import { pushTarget } from "./push.ts";
import { imageRetryOptions } from "./image-retry.ts";
import { autoNames } from "./auto-name.ts";
import { randomUUID } from "node:crypto";
import {
  ANSWER, CLOUD_IMAGE_PROVIDERS, Locked, recentWorkAllowed, WELCOME_LIMITS, describe, AuthError, isPlan, type PlanKind, WrongPassword, isEmoji, WORKDIR, CAPABILITIES, FilesRefused, checkTask, isRestricted, THINKING_LEVELS, publicKeyOf, authorizedKeysLine, proxmoxAddress, CloudModelForbidden, FROM_PARENT, NoModel, WAKEUP, ROUTINE, WATCHING, PRONOUN_PRESETS, projectSlug,
  citationsIn, exportMemories, exportSkills, importSkills, checkImport, firstLine, GIT_KINDS, kindOf, mcpCommand, mcpCommandLine, mcpEnv, mcpLimit, mcpPlace, sentenceCiting, splitId, HomeFileMissing, MAX_IMAGE_BYTES, MEMORY_SORTS, type MemorySort, MEMORY_CAPS, ABOUT_USER,
  type Author, type Column, type Endpoint, type ModelRef, type Offering, type Hit, type Item, type GitAccountConfig, type MachineConfig, type McpServerConfig, type OwnerView, type Pool, type PoolStore, type SleepItem, type SleepRunRecord, type Thread, type ThreadPref, type User,
  botChecks, setBotChecks, mullvadConfig, setMullvadConfig, searxngThroughMullvad, setSearxngThroughMullvad, searxngAddress, searxngStatus, searxngView, setSearxngAddress, kiwixAddress, kiwixArticle, kiwixPicture, kiwixStatus, setKiwixAddress, forgetKiwixBooks, modelName,
  codexSignedIn, codexSignIn, codexSignOut, type CodexBox, type CodexSignIn, serverZone, zoneOf, imageTask,
  ChangesUnavailable, type ByteRange, commitFiles, fileSides, fileSidesMany, FILE_BATCH_MAX, type FileRead, repositoryChanges, type ExecutionTarget,
  KEEP_PASSWORD_MINUTES, ROOT_TOOL, SECRET_LIMITS,
} from "@lyrica/core";
import type * as Api from "./api.ts";
import { MODELS_PAGE_CALLS, THREAD_TASKS } from "./api.ts";
import { Sessions } from "./auth.ts";
import { HttpError, route, statusOf, Updating, type Request, type Route } from "./http.ts";
import { clearLimit, fallBack, threadPlanWait, type ThreadPlanWait } from "./plan-waits.ts";
import { claudePlanHome, claudePlanInstalled, claudePlanInstalledNow, claudeSignOut, DEFAULT_BUDGETS, OPENING, OPENROUTER_URL, pinnedBlock, pinnedOf, reserveFor, startOpenRouterSignIn, startPlanSignIn, type OpenRouterSignIn, type PlanSignIn } from "@lyrica/extension";
import type { ChildThreads, ProjectThreadInfo } from "./children.ts";
import { Busy } from "./hosted.ts";
import { BUILD, card, type Lyricad, type Services } from "./lyricad.ts";
import { readUnitsStale, readUpdates, writeRequest } from "./updates.ts";
import { rootPart, toMessages, toReactions } from "./messages.ts";
import { messageText, readAloud, readClip, speechState, storedSource, transcribeClip, titlesIn, type SpeechSource } from "./speech.ts";
import { notifications } from "./notifications.ts";
import { SEARCH_PAGE, searchMessages } from "./search.ts";
import { forgetThreadFiles, sweepLine } from "./sweep.ts";
import { exportCounting, exportInfo, importingOf, importLyricaFile, importMemoryFile, lyricaFile, memoryLyricaFile, threadMarkdown } from "./transfer.ts";
import { importSettings, saveProfile, SETTINGS_FILE_LIMIT, settingsFile, settingsInfo } from "./backup.ts";
import { applyRemoval, entriesFrom, removalPlan, threadsReached, uploadsIn, type RemovalContext } from "./removal.ts";
import { historyQuery } from "./history.ts";
import { factsWindow, modelFacts } from "./model-facts.ts";
import { memoryUse, useCounts } from "./memory-use.ts";
import { originOnly, redactUrl, unredactUrl } from "./redact.ts";
import { framedError, fromLyrica, isPdf, SEAL_PRELUDE, VIEW_LIMIT, viewHeaders, viewKind, withConsole } from "./file-view.ts";
import { relinkFiles, type Relinked } from "./relink.ts";

/** The most one upload piece may carry, as the host allows (host/API.md, "Uploads"). */
const UPLOAD_PIECE = 64 * 1024 * 1024;

const DISPLAY_DEFAULTS: Api.Display = { theme: "device", showGeneral: true, showPrivate: true, showHidden: false, sort: "date", folded: [], projects: "all", checklists: true };
const THREAD_SORTS: Api.ThreadSort[] = ["date", "activity", "started", "title"];
const DISPLAY_DEFAULTS_ALL: Api.Display = { ...DISPLAY_DEFAULTS, showPrivate: true, showGeneral: true, showHidden: true };
const MESSAGE_PAGE = 50;
/** How many of a host's newest finished entries its `?preview=1` download list carries (docs/contracts.md). */
const DOWNLOAD_PREVIEW_FINISHED = 20;
/** The composer's unsent text, in bytes. */
const DRAFT_LIMIT = 64 * 1024;

/** Threads being deleted, per lyricad, by user and pool, and how far each delete has got. */
const deletes = new WeakMap<Lyricad, Map<string, Map<string, Api.ThreadDeleting>>>();
function deletingOf(d: Lyricad): Map<string, Map<string, Api.ThreadDeleting>> {
  let m = deletes.get(d);
  if (!m) deletes.set(d, (m = new Map()));
  return m;
}

/** Every API route. Locked, only /api/state, /api/unlock and /api/setup answer; setting up, only state and setup (lyricad.ts enforces it). */
/** Cards whose Run is starting now, so a second press doesn't run the script twice. */
const runningCards = new Set<string>();

export function apiRoutes(d: Lyricad): Route[] {
  const deleting = deletingOf(d);
  const s = (): Services => d.services!;
  /** The Files panel's operations for the request's thread, each inside the thread's sandbox. */
  const files = (r: Request) => {
    const user = d.userFor(r);
    const thread = owner(d, user, (o) => threadOf(o, r));
    // A project chat's panel also has a read-only root for each of its threads' folders.
    return s().workspace.files({ userId: user.id, pool: poolOf(r), threadId: thread.id, ...(thread.project ? { coordinates: true } : {}) });
  };
  /**
   * Each entry with the thread that last wrote it (`madeBy`), a subagent's work shown as its parent's; a whole
   * listing of `dir` also drops the records of what it no longer holds. A locked home leaves the entries as they are.
   */
  const withOrigins = <E extends Api.FileEntry>(r: Request, entries: E[], dir?: string): E[] => {
    const user = d.userFor(r);
    const pool = poolOf(r);
    return owner(d, user, (o) => {
      const thread = threadOf(o, r);
      let found: Map<string, string>;
      try { found = s().workspace.fileOrigins({ userId: user.id, pool, threadId: thread.id }, entries, dir); } catch { return entries; }
      const shown = (id: string) => {
        for (let t = o[pool].getThread(id), i = 0; t && i < 100; t = t.parent ? o[pool].getThread(t.parent) : undefined, i++) if (!t.subagent) return t.id;
        return undefined;
      };
      return entries.map((e) => { const by = found.get(e.path); const madeBy = by && shown(by); return madeBy ? { ...e, madeBy } : e; });
    });
  };
  /** The thread's checkouts and where git runs for them; 409 while its folders can't be reached. */
  const changesOf = (r: Request) => {
    const user = d.userFor(r);
    const thread = owner(d, user, (o) => threadOf(o, r));
    const t = { userId: user.id, pool: poolOf(r), threadId: thread.id };
    let target: ExecutionTarget;
    try { target = s().workspace.targetFor(t); } catch (err) { throw new HttpError(409, `this thread's folders can't be reached now: ${(err as Error).message}`); }
    return { target, thread: t, checkouts: s().workspace.checkouts(t) };
  };
  const checkoutIn = (checkouts: { path: string }[], repo: string | null): string => {
    if (!repo || !checkouts.some((c) => c.path === repo)) throw new HttpError(404, "no such checkout in this thread");
    return repo;
  };
  const unavailable = async <T>(fn: () => Promise<T>): Promise<T> => {
    try { return await fn(); } catch (err) { throw err instanceof ChangesUnavailable ? new HttpError(409, err.message) : err; }
  };
  const refused = async <T>(fn: () => Promise<T>): Promise<T> => {
    try { return await fn(); } catch (err) { throw err instanceof FilesRefused ? new HttpError(403, err.message) : err; }
  };
  const u = "/api/u/:userId";
  const t = `${u}/threads/:pool/:threadId`;
  const imageUser = (r: Request) => {
    const ids = d.sessions.users(r.cookie);
    if (ids && !ids.has(r.params.userId!)) throw new HttpError(404, "not found");
    return d.userFor(r);
  };
  const imageFile = <T>(fn: () => T): T => {
    try { return fn(); } catch (err) { if (err instanceof HomeFileMissing) throw new HttpError(404, "file not found"); throw err; }
  };

  return [
    // Principles 1 and 2: images for display, confined to this user's encrypted folders.
    route("GET", `${t}/file`, (r) => {
      const user = imageUser(r);
      const pool = poolOf(r), threadId = r.params.threadId!;
      const view = s().memory.openThreadView(user.id, pool);
      try { if (!view.own.getThread(threadId)) throw new HttpError(404, "no such thread"); } finally { view.close(); }
      const range = byteRange(r);
      let file;
      try { file = imageFile(() => s().workspace.imageFiles({ userId: user.id, pool, threadId }).content(r.query.get("path") ?? "", range)); }
      catch (err) { if (err instanceof RangeError) throw new HttpError(416, "the range is outside the file"); throw err; }
      const end = range ? Math.min(range.end ?? file.size - 1, file.size - 1) : file.size - 1;
      r.res.writeHead(range ? 206 : 200, { "content-type": file.type, "content-length": String(range ? end - range.start + 1 : file.size), "cache-control": "no-store",
        "accept-ranges": "bytes", ...(range ? { "content-range": `bytes ${range.start}-${end}/${file.size}` } : {}),
        "content-security-policy": "default-src 'none'; sandbox", "x-content-type-options": "nosniff" });
      file.stream.on("error", () => r.res.destroy()); file.stream.pipe(r.res);
      return undefined;
    }),
    // A picture of the offline copy of Wikipedia, for a message to show: kiwix-serve's alone, so none leaves the server.
    route("GET", `${u}/web/picture`, async (r) => {
      imageUser(r);
      const address = kiwixAddress(d.keyring.self());
      const picture = address ? await kiwixPicture(address, r.query.get("url") ?? "") : undefined;
      if (!picture) throw new HttpError(404, "not a picture of the offline copy");
      r.res.writeHead(200, { "content-type": picture.mimeType, "content-length": String(picture.bytes.length), "cache-control": "no-store",
        "content-security-policy": "default-src 'none'; sandbox", "x-content-type-options": "nosniff" });
      r.res.end(picture.bytes);
      return undefined;
    }),
    // An article of the offline copy, for a source to open in the app: kiwix-serve's alone, never fetched online.
    route("GET", `${u}/web/page`, async (r): Promise<Api.OfflinePage> => {
      imageUser(r);
      const address = kiwixAddress(d.keyring.self());
      const article = address ? await kiwixArticle(address, r.query.get("url") ?? "") : undefined;
      if (!article) throw new HttpError(404, "not a page of the offline copy");
      return article;
    }),
    // --- Skills (DESIGN.md, "Skills") ---
    ...skillRoutes(d, u),
    // --- Artifacts (DESIGN.md, "Artifacts") ---
    ...artifactRoutes(d, u),
    // --- State, unlock, login ---
    route("GET", "/api/state", (r) => d.state(r.cookie)),
    route("POST", "/api/unlock", async (r) => {
      const { passphrase } = await r.json<Api.UnlockRequest>();
      await limited(d, [`unlock:${r.ip}`], () => d.unlock(String(passphrase ?? "")), "wrong passphrase");
      return d.state(r.cookie);
    }),
    route("POST", "/api/setup", async (r): Promise<Api.LoginResponse> => {
      const body = await r.json<Api.SetupRequest>();
      // A wrong code counts on the same limiter as a wrong passphrase.
      const user = await limited(d, [`unlock:${r.ip}`], () => d.setup(body), "wrong setup code", 403);
      await d.keyAvailable(user.id);
      const { id } = d.sessions.login(r.cookie, user.id, () => false);
      r.res.setHeader("set-cookie", Sessions.setCookie(id));
      return { user: card(user), replaced: false };
    }),
    route("POST", "/api/login", async (r): Promise<Api.LoginResponse> => {
      const { login, password } = await r.json<Api.LoginRequest>();
      const keys = [`login:${String(login ?? "").trim().toLowerCase()}`, `ip:${r.ip}`];
      const user = await limited(d, keys, () => s().users.authenticate(String(login ?? ""), String(password ?? "")), "wrong login or password");
      await d.keyAvailable(user.id);
      // Every login gets a fresh session, so a copied cookie never comes to hold someone new.
      // One browser, one person: only the users linked to this one come along.
      const linked = new Set(s().users.linked(user.id));
      const { id, left } = d.sessions.login(r.cookie, user.id, (u) => linked.has(u));
      await d.loggedOut(left);
      r.res.setHeader("set-cookie", Sessions.setCookie(id));
      return { user: card(user), replaced: left.length > 0 };
    }),
    route("POST", "/api/logout", async (r) => {
      const { userId } = await r.json<Api.LogoutRequest>();
      const held = d.sessions.users(r.cookie);
      if (!held) throw new HttpError(401, "not logged in");
      const leaving = userId ? (held.has(userId) ? [userId] : []) : [...held];
      if (userId) d.sessions.removeUser(r.cookie!, userId);
      else d.sessions.end(r.cookie!);
      if (!d.sessions.users(r.cookie)) r.res.setHeader("set-cookie", Sessions.clearCookie());
      await d.loggedOut(leaving);
      // Whose key stays in memory because another browser still holds them.
      const stillUnlocked = leaving.filter((id) => d.keyring.hasUserKey(id) && d.sessions.holders(id) > 0);
      return { ok: true, stillUnlocked } satisfies Api.LogoutResponse;
    }),
    route("POST", `${u}/lock`, async (r) => {
      const user = d.userFor(r);
      await d.lockUser(user.id);
      return { ok: true };
    }),

    // --- The signed-in user ---
    route("GET", `${u}/me`, (r) => me(d, d.userFor(r))),
    route("PATCH", `${u}/me/profile`, async (r) => {
      const user = d.userFor(r);
      saveProfile(d, user, pick(await r.json<Api.ProfileChange>(), ["displayName", "pronouns", "accent", "monogram", "timeZone"]));
      return me(d, user);
    }),
    route("PATCH", `${u}/me/display`, async (r) => {
      const user = d.userFor(r);
      const change = await r.json<Api.DisplayChange>();
      const next = { ...display(d, user.id), ...pick(change, ["theme", "showGeneral", "showPrivate", "showHidden", "sort", "folded", "projects", "checklists"]) };
      if (!["device", "light", "dark"].includes(next.theme)) throw new Error("the theme is device, light or dark");
      if (!THREAD_SORTS.includes(next.sort)) throw new Error(`the sort is one of ${THREAD_SORTS.join(", ")}`);
      if (!["all", "only", "none"].includes(next.projects)) throw new Error("projects is all, only or none");
      if (typeof next.checklists !== "boolean") throw new Error("checklists is true or false");
      if (!Array.isArray(next.folded) || next.folded.length > 500 || next.folded.some((id) => typeof id !== "string" || id.length > 100)) throw new Error("folded is a list of group ids");
      const before = display(d, user.id).checklists;
      s().users.userDb(user.id).prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('display', ?)").run(JSON.stringify(next));
      // The agent's sessions offer `threads steps` by this switch: each reopens at its next turn.
      if (next.checklists !== before) s().host.reloadUser(user.id);
      return me(d, user);
    }),
    route("POST", `${u}/me/password`, async (r) => {
      const user = d.userFor(r);
      const { oldPassword, newPassword } = await r.json<Api.PasswordChange>();
      const keys = [`login:${user.login.toLowerCase()}`, `ip:${r.ip}`];
      await limited(d, keys, () => s().users.changePassword(user, String(oldPassword ?? ""), String(newPassword ?? "")), "the current password is wrong");
      return { ok: true };
    }),
    route("PUT", `${u}/me/stay-unlocked`, async (r) => {
      const user = d.userFor(r);
      const { stayUnlocked } = await r.json<Api.StayUnlockedChange>();
      s().users.setStayUnlocked(user.id, stayUnlocked !== false);
      return me(d, user);
    }),
    route("GET", `${u}/links`, (r) => links(d, d.userFor(r))),
    route("POST", `${u}/links`, async (r) => {
      const user = d.userFor(r);
      const { password, login, otherPassword } = await r.json<Api.LinkRequest>();
      const keys = [`login:${user.login.toLowerCase()}`, `login:${String(login ?? "").trim().toLowerCase()}`, `ip:${r.ip}`];
      // Argon2 runs for an unknown login too, so this can't tell which names exist.
      await limited(d, keys, () => s().users.link(user, String(password ?? ""), String(login ?? ""), String(otherPassword ?? "")), "a login or password is wrong");
      return links(d, user);
    }),
    route("DELETE", `${u}/links/:otherId`, async (r) => {
      const user = d.userFor(r);
      const other = s().users.get(r.params.otherId!);
      if (!other) throw new HttpError(404, "no such user");
      s().users.unlink(user, other);
      d.sessions.separate(user.id, other.id);
      await d.loggedOut([other.id]);
      return links(d, user);
    }),
    route("GET", `${u}/proposals`, (r): Api.ProposalDraft[] => s().proposals.drafts(d.userFor(r).id)),
    route("PATCH", `${u}/proposals/:id`, async (r) => {
      const user = d.userFor(r);
      const change = await r.json<Api.ProposalDraftChange>();
      return s().proposals.edit(user.id, Number(r.params.id), {
        ...(change.text !== undefined ? { text: String(change.text) } : {}), ...(change.reason !== undefined ? { reason: String(change.reason) } : {}),
      });
    }),
    route("DELETE", `${u}/proposals/:id`, (r) => { s().proposals.drop(d.userFor(r).id, Number(r.params.id)); return { ok: true }; }),
    route("POST", `${u}/proposals/:id/send`, (r) => { s().proposals.send(d.userFor(r).id, Number(r.params.id)); return { ok: true }; }),
    route("PUT", `${u}/me/credentials`, async (r) => {
      const user = d.userFor(r);
      const { save } = await r.json<Api.CredentialsChange>();
      if (save) await d.keyring.saveUserKey(user.id);
      else await d.keyring.forgetSavedKey(user.id);
      return me(d, user);
    }),

    // --- Endpoints and profiles ---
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
    // --- Plans: ChatGPT and Codex (sign in, then the address the browser was sent to), Grok (a device code) and Claude (Claude Code's own sign-in, then the code claude.ai shows) ---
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
    // --- OpenRouter: approve on its page, paste the code it shows; the key it returns is a plain cloud endpoint's ---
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
      if (ep?.api === "claude") await signOutClaude(user.id);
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
    route("GET", `${u}/plans/claude`, async (): Promise<Api.ClaudePlanStatus> => ({ installed: await claudePlanInstalled() })),
    route("POST", `${u}/endpoints/:endpointId/sign-out`, async (r) => {
      const user = d.userFor(r);
      const ep = s().models.endpoint(user.id, r.params.endpointId!);
      if (!isPlan(ep?.api) || ep.shared) throw new HttpError(404, "no such plan");
      if (ep.api === "claude") await signOutClaude(user.id);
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
    // --- The model libraries, downloads and host management ---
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
        const result = await s().models.downloads(user, ep.id);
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

    // --- Subagent roles and saved workflows, in the user's user.db ---
    route("GET", `${u}/roles`, (r) => roles(d, d.userFor(r).id)),
    route("PUT", `${u}/roles/:name`, async (r) => {
      const user = d.userFor(r);
      const role = await r.json<Api.Role>();
      s().delegation.store.setRole(user.id, {
        name: r.params.name!, description: String(role.description ?? ""), prompt: String(role.prompt ?? ""), tier: role.tier,
        tools: toolList(role.tools), readOnly: !!role.readOnly, thinking: role.thinking ?? DEFAULT_THINKING,
      });
      return roles(d, user.id);
    }),
    route("DELETE", `${u}/roles/:name`, (r) => {
      const user = d.userFor(r);
      s().delegation.store.removeRole(user.id, r.params.name!);
      return roles(d, user.id);
    }),
    route("GET", `${u}/workflows`, (r) => s().delegation.workflows(d.userFor(r).id)),
    route("PUT", `${u}/workflows/:name`, async (r) => {
      const user = d.userFor(r);
      const w = await r.json<Api.Workflow>();
      if (!w.spec || typeof w.spec !== "object") throw new Error("a workflow needs a spec: a chain, loop or council");
      // Models are saved by offering ID, so a rename breaks nothing, and indexed so Clean up and pruning see them.
      s().delegation.store.setWorkflow(user.id, { name: r.params.name!, description: String(w.description ?? ""), spec: s().models.workflowSpec(user.id, w.spec) });
      s().models.reindex(user.id);
      return s().delegation.workflows(user.id);
    }),
    route("DELETE", `${u}/workflows/:name`, (r) => {
      const user = d.userFor(r);
      s().delegation.store.removeWorkflow(user.id, r.params.name!);
      return s().delegation.workflows(user.id);
    }),

    // --- Workspace defaults, allowed paths, SSH ---
    route("GET", `${u}/thread-defaults`, (r) => {
      const user = d.userFor(r);
      return threadSettings(d, user, checkPool(r.query.get("pool") ?? "general"), "");
    }),
    route("GET", `${u}/network`, (r) => networkDefaults(d, d.userFor(r).id)),
    route("PATCH", `${u}/network/:pool`, async (r) => {
      const user = d.userFor(r);
      const change = pick(await r.json<Api.NetworkChange>(), ["internet", "services", "hosts", "uploads", "pageReader", "mullvad"]);
      s().workspace.settings(user.id).setDefaultNetwork(poolOf(r), change);
      return networkDefaults(d, user.id);
    }),
    route("GET", `${u}/mode`, (r): Api.ModeDefault => {
      const ws = s().workspace.settings(d.userFor(r).id);
      return { mode: ws.defaultMode(), bypass: ws.bypassAllowed() };
    }),
    route("PUT", `${u}/mode`, async (r): Promise<Api.ModeDefault> => {
      const ws = s().workspace.settings(d.userFor(r).id);
      const change = await r.json<Partial<Api.ModeDefault>>();
      if (change?.bypass !== undefined) ws.setBypassAllowed(change.bypass === true);
      if (change?.mode !== undefined) ws.setDefaultMode(change.mode);
      return { mode: ws.defaultMode(), bypass: ws.bypassAllowed() };
    }),
    route("GET", `${u}/command-rules`, (r): Api.CommandRule[] => s().workspace.settings(d.userFor(r).id).userCommandRules()),
    route("PUT", `${u}/command-rules`, async (r): Promise<Api.CommandRule[]> => {
      const ws = s().workspace.settings(d.userFor(r).id);
      try { return ws.setUserCommandRules(await r.json<unknown>()); } catch (err) { throw new HttpError(400, (err as Error).message); }
    }),
    route("GET", `${u}/paths`, (r) => s().workspace.allowedPaths.list(d.userFor(r).id)),
    route("GET", `${u}/machines`, (r) => s().workspace.settings(d.userFor(r).id).machines().map(machineInfo)),
    route("POST", `${u}/machines/probe`, async (r): Promise<Api.MachineProbe> => {
      const user = d.userFor(r);
      const input = await r.json<Api.MachineProbeInput>();
      return s().workspace.probeMachine(user.id, user.login, { kind: checkKind(input.kind), name: String(input.name ?? ""), address: String(input.address ?? ""), draft: input.draft, asUser: input.asUser === true, nixos: input.nixos === true, user: input.user === undefined ? undefined : String(input.user), replace: input.replace === true });
    }),
    route("POST", `${u}/machines`, async (r) => {
      const user = d.userFor(r);
      const input = await r.json<Api.MachineInput>();
      return machineInfo(await s().workspace.addMachine(user.id, {
        kind: checkKind(input.kind), name: String(input.name ?? ""), address: String(input.address ?? ""), root: input.root || null, pool: checkPool(input.pool),
        limit: input.limit, draft: String(input.draft ?? ""), token: input.token === undefined ? undefined : String(input.token),
        hostKey: String(input.hostKey ?? ""), offNetworkConfirmed: input.offNetworkConfirmed === true, asUser: input.asUser === true, nixos: input.nixos === true,
        user: input.user === undefined ? undefined : String(input.user),
      }));
    }),
    route("PATCH", `${u}/machines/:name`, async (r) => {
      const change = pick(await r.json<Api.MachineChange>(), ["address", "root", "pool", "limit"]);
      if (change.pool !== undefined) checkPool(change.pool);
      return machineInfo(await s().workspace.updateMachine(d.userFor(r).id, r.params.name!, change));
    }),
    route("POST", `${u}/machines/:name/key`, async (r) => {
      const { hostKey, token, draft } = await r.json<Api.MachineKey>();
      return machineInfo(await s().workspace.setHostKey(d.userFor(r).id, r.params.name!, String(hostKey ?? ""), token === undefined ? undefined : String(token), draft === undefined ? undefined : String(draft)));
    }),
    route("POST", `${u}/machines/:name/confirm-off-network`, (r) => machineInfo(s().workspace.confirmOffNetwork(d.userFor(r).id, r.params.name!))),
    route("DELETE", `${u}/machines/:name`, (r) => {
      s().workspace.removeMachine(d.userFor(r).id, r.params.name!);
      return { ok: true };
    }),

    // --- Codex, which makes ChatGPT Images (docs/models.md, "Image canvases") ---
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

    // --- Git accounts (docs/workspace.md, "Git accounts and repositories") ---
    route("GET", `${u}/git-accounts`, async (r) => Promise.all(s().workspace.settings(d.userFor(r).id).gitAccounts().map((a) => gitAccountInfo(d, a)))),
    route("POST", `${u}/git-accounts`, async (r) => {
      const userId = d.userFor(r).id;
      const input = await r.json<Api.GitAccountInput>();
      return gitAccountInfo(d, await s().workspace.addGitAccount(userId, {
        name: String(input.name ?? ""), kind: checkGitKind(input.kind), host: String(input.host ?? ""), account: String(input.account ?? ""),
        token: String(input.token ?? ""), pool: checkPool(input.pool), offNetworkConfirmed: input.offNetworkConfirmed === true,
      }));
    }),
    route("PATCH", `${u}/git-accounts/:name`, async (r) => {
      const change = pick(await r.json<Api.GitAccountChange>(), ["name", "host", "account", "pool", "offNetworkConfirmed"]);
      if (change.pool !== undefined) checkPool(change.pool);
      for (const k of ["name", "host", "account"] as const) if (change[k] !== undefined) change[k] = String(change[k]);
      return gitAccountInfo(d, await s().workspace.updateGitAccount(d.userFor(r).id, r.params.name!, { ...change, offNetworkConfirmed: change.offNetworkConfirmed === true }));
    }),
    route("POST", `${u}/git-accounts/:name/token`, async (r) =>
      gitAccountInfo(d, await s().workspace.setGitToken(d.userFor(r).id, r.params.name!, String((await r.json<Api.GitToken>()).token ?? "")))),
    route("POST", `${u}/git-accounts/:name/confirm-off-network`, (r) => gitAccountInfo(d, s().workspace.confirmGitOffNetwork(d.userFor(r).id, r.params.name!))),
    route("DELETE", `${u}/git-accounts/:name`, (r) => {
      s().workspace.removeGitAccount(d.userFor(r).id, r.params.name!);
      return { ok: true };
    }),
    route("GET", `${u}/git-accounts/:name/repositories`, async (r): Promise<Api.GitRepository[]> =>
      s().workspace.listRepositories(d.userFor(r).id, r.params.name!, r.query.get("q") ?? "")),

    // --- MCP servers (docs/workspace.md, "MCP servers") ---
    route("GET", `${u}/mcp-servers`, (r) => s().workspace.settings(d.userFor(r).id).mcpServers().map(mcpServerInfo)),
    route("POST", `${u}/mcp-servers`, async (r) => {
      const userId = d.userFor(r).id;
      return mcpServerInfo(await s().workspace.addMcpServer(userId, mcpInput(await r.json<Api.McpServerInput>())));
    }),
    route("PATCH", `${u}/mcp-servers/:name`, async (r) => {
      const user = d.userFor(r);
      const change = pick(await r.json<Api.McpServerChange>(), ["name", "url", "command", "pool", "dailyLimit", "minuteLimit", "bypass", "offNetworkConfirmed"]);
      if (change.pool !== undefined) checkPool(change.pool);
      for (const k of ["name", "url", "command"] as const) if (change[k] !== undefined) change[k] = String(change[k]);
      if (change.url !== undefined) change.url = unredactUrl(change.url, s().workspace.settings(user.id).mcpServer(r.params.name!)?.url ?? "");
      const { command, dailyLimit, minuteLimit, bypass, ...rest } = change;
      const m = await s().workspace.updateMcpServer(user.id, r.params.name!, {
        ...rest, offNetworkConfirmed: change.offNetworkConfirmed === true,
        ...(bypass !== undefined ? { bypass: bypass === true } : {}),
        ...(command !== undefined ? { command: command.trim() ? mcpCommand(command) : [] } : {}),
        ...(dailyLimit !== undefined ? { dailyLimit: mcpLimit(dailyLimit, "Calls per day") } : {}),
        ...(minuteLimit !== undefined ? { minuteLimit: mcpLimit(minuteLimit, "Calls per minute") } : {}),
      });
      reloadMcp(d, user.id);
      return mcpServerInfo(m);
    }),
    route("POST", `${u}/mcp-servers/:name/token`, async (r) => {
      const user = d.userFor(r);
      const m = await s().workspace.setMcpToken(user.id, r.params.name!, String((await r.json<Api.McpToken>()).token ?? ""));
      reloadMcp(d, user.id);
      return mcpServerInfo(m);
    }),
    route("POST", `${u}/mcp-servers/:name/env`, async (r) => {
      const user = d.userFor(r);
      const m = await s().workspace.setMcpEnv(user.id, r.params.name!, mcpEnv(String((await r.json<Api.McpEnv>()).env ?? "")));
      reloadMcp(d, user.id);
      return mcpServerInfo(m);
    }),
    route("POST", `${u}/mcp-servers/:name/confirm-off-network`, (r) => mcpServerInfo(s().workspace.confirmMcpOffNetwork(d.userFor(r).id, r.params.name!))),
    route("DELETE", `${u}/mcp-servers/:name`, (r) => {
      const user = d.userFor(r);
      s().workspace.removeMcpServer(user.id, r.params.name!);
      reloadMcp(d, user.id);
      return { ok: true };
    }),

    // --- The user's own groups of threads ---
    route("GET", `${u}/thread-groups`, (r): Api.ThreadGroup[] => s().prefs.groups(d.userFor(r).id)),
    route("POST", `${u}/thread-groups`, async (r): Promise<Api.ThreadGroup> => s().prefs.addGroup(d.userFor(r).id, String((await r.json<Api.NewThreadGroup>()).name ?? ""))),
    route("PATCH", `${u}/thread-groups/:groupId`, async (r): Promise<Api.ThreadGroup> => s().prefs.renameGroup(d.userFor(r).id, r.params.groupId!, String((await r.json<Api.NewThreadGroup>()).name ?? ""))),
    route("DELETE", `${u}/thread-groups/:groupId`, (r) => { s().prefs.removeGroup(d.userFor(r).id, r.params.groupId!); return { ok: true }; }),

    route("GET", `${u}/push`, r => pushInfo(d, d.userFor(r))),
    route("PUT", `${u}/push`, async r => {
      const user = d.userFor(r);
      const body = await r.json<PushSettings>();
      if (!body || typeof body.url !== "string" || typeof body.link !== "boolean" || typeof body.origin !== "string" || (body.token !== undefined && (typeof body.token !== "string" || /[\r\n]/.test(body.token)))) throw new HttpError(400, "Invalid push settings.");
      let origin: URL;
      try {
        origin = new URL(body.origin);
        if (!["http:", "https:"].includes(origin.protocol) || origin.origin !== body.origin) throw new Error();
        await pushTarget(body.url, user.admin, undefined, s().web.frontDoor().hosts);
      } catch { throw new HttpError(400, "Push requires an allowed HTTP or HTTPS destination and a valid origin."); }
      new PushStore(s().users.userDb(user.id)).save({ url: body.url, token: body.token, link: body.link, origin: origin.origin });
      void d.push.check(user, true).catch(() => d.log("push check failed"));
      return pushInfo(d, user);
    }),
    route("DELETE", `${u}/push`, r => {
      new PushStore(s().users.userDb(d.userFor(r).id)).off();
      r.res.writeHead(204); r.res.end();
    }),
    route("POST", `${u}/push/test`, async r => {
      const user = d.userFor(r);
      const settings: PushSettings | undefined = new PushStore(s().users.userDb(user.id)).settings();
      if (!settings) throw new HttpError(400, "Save a push URL first.");
      const result = await d.push.send(user, settings, "Test from Lyrica.");
      if (result.status >= 200 && result.status < 300) { r.res.writeHead(204); r.res.end(); }
      else { r.res.writeHead(502, { "Content-Type": "application/json" }); r.res.end(JSON.stringify(result)); }
    }),
    // --- Share with, and Notifications (daemon/src/notifications.ts) ---
    route("GET", `${u}/people`, (r): Api.Person[] => {
      const user = d.userFor(r);
      const linked = new Set(s().users.linked(user.id));
      return s().users.all().filter((x) => x.id !== user.id).map((x) => ({ id: x.id, displayName: x.profile.displayName, linked: linked.has(x.id) }));
    }),
    route("POST", `${t}/share`, async (r) => {
      const user = d.userFor(r);
      const { to } = await r.json<Api.ShareRequest>();
      const recipient = typeof to === "string" ? s().users.get(to) : undefined;
      if (!recipient || recipient.id === user.id) throw new HttpError(400, "pick another user on this server");
      const pool = poolOf(r);
      owner(d, user, (o) => {
        const thread = threadOf(o, r);
        if (thread.project) throw new HttpError(400, "a project isn't shared; share one of its threads");
        if (thread.subagent) throw new HttpError(400, "a subagent's thread isn't shared on its own");
        // The conversation alone (PoolStore.exportEntries), with the pool rules it came with.
        s().shares.send({
          from: user.id, to: recipient.id, ...(thread.title ? { title: thread.title } : {}), pool, unlogged: thread.unlogged,
          localOnly: s().models.callContext(user.id, pool, thread.id).localOnly, entries: o[pool].exportEntries(thread.id),
        });
      });
      return { ok: true };
    }),
    // --- Export and import (daemon/src/transfer.ts): built in memory and streamed; nothing is written or logged here ---
    route("GET", `${t}/export`, (r): Promise<Api.ThreadExportInfo> => exportInfo(d, d.userFor(r), poolOf(r), r.params.threadId!)),
    route("GET", `${t}/export/counting`, (r): Api.ThreadExportCounting => exportCounting(d.userFor(r), poolOf(r), r.params.threadId!)),
    route("POST", `${t}/export/markdown`, (r): Api.ThreadMarkdown => threadMarkdown(d, d.userFor(r), poolOf(r), r.params.threadId!)),
    // A GET, so the browser saves it as it arrives: a file with a thread's clips in it is too large to hold in a page.
    route("GET", `${t}/export/lyrica`, async (r) => {
      const user = d.userFor(r);
      const on = (name: keyof Api.ThreadExportOptions) => r.query.get(name) !== "0";
      const file = await lyricaFile(d, user, poolOf(r), r.params.threadId!, { memories: on("memories"), files: on("files"), children: on("children") });
      r.res.writeHead(200, {
        "content-type": "application/gzip", "cache-control": "no-store", "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
        "content-security-policy": "default-src 'none'", "x-content-type-options": "nosniff",
      });
      file.stream.on("error", () => r.res.destroy());
      // Cancel or a closed tab stops the reads in the sandbox too.
      r.res.on("close", () => { if (!r.res.writableFinished) file.stream.destroy(); });
      file.stream.pipe(r.res);
      return undefined;
    }),
    route("GET", `${u}/threads/import`, (r): Api.ThreadImporting => {
      const now = importingOf(d).get(d.userFor(r).id);
      if (!now) throw new HttpError(404, "no import is running");
      return now;
    }),
    route("POST", `${u}/threads/import`, async (r): Promise<Api.ThreadImported> => {
      const user = d.userFor(r);
      d.refuseWhileDraining();
      const pool = r.query.get("pool") ? checkPool(r.query.get("pool")) : undefined;
      const done = await importLyricaFile(d, user, r.req, { ...(pool ? { pool } : {}), memories: r.query.get("memories") !== "0" });
      return owner(d, user, (o) => ({
        thread: summary(d, user, done.pool, o[done.pool], o[done.pool].getThread(done.result.root.id)!, []), threads: done.result.threads.length, memories: done.result.memories?.imported.length ?? 0,
      }));
    }),
    ...(["user", "server"] as const).flatMap((scope) => {
      const at = scope === "user" ? `${u}/settings` : `${u}/admin/settings`;
      const who = (r: Request) => (scope === "user" ? d.userFor(r) : d.adminFor(r));
      return [
        route("GET", `${at}/export`, (r): Api.SettingsExportInfo => settingsInfo(d, who(r), scope)),
        // A POST, so the passphrase travels in the body and never in an address.
        route("POST", `${at}/export`, async (r) => {
          const file = await settingsFile(d, who(r), scope, await r.json<Api.SettingsExport>());
          r.res.writeHead(200, {
            "content-type": "application/gzip", "content-length": String(file.bytes.length), "cache-control": "no-store", "content-disposition": `attachment; filename="${file.name}"`,
            "content-security-policy": "default-src 'none'", "x-content-type-options": "nosniff",
          });
          r.res.end(file.bytes);
          return undefined;
        }),
        route("POST", `${at}/import`, async (r): Promise<Api.SettingsImported> => {
          const user = who(r);
          d.refuseWhileDraining();
          let input: Api.SettingsImport;
          // The file is in the body, base64, so the body is larger than other JSON.
          try { input = JSON.parse((await r.bytes(SETTINGS_FILE_LIMIT * 2)).toString("utf8")) as Api.SettingsImport; } catch (err) { if (err instanceof HttpError) throw err; throw new HttpError(400, "the body isn't valid JSON"); }
          return importSettings(d, user, scope, input);
        }),
      ];
    }),
    route("POST", `${u}/shares/:shareId/accept`, async (r) => {
      const user = d.userFor(r);
      const pool = checkPool((await r.json<Api.AcceptShare>()).pool);
      const share = s().shares.get(r.params.shareId!, user.id);
      if (!share) throw new HttpError(404, "that share is no longer waiting");
      if (share.pool === "private" && pool !== "private") throw new HttpError(409, "a private thread is added only to Private");
      return owner(d, user, (o) => {
        const thread = o[pool].createThread({ interface: "web", ...(share.title ? { title: share.title } : {}), unlogged: share.unlogged });
        o[pool].importEntries(thread.id, share.entries);
        if (share.localOnly && pool === "general") s().models.setLocalOnly(user.id, pool, thread.id, true);
        s().workspace.settings(user.id).startThread(thread.id, pool);
        s().shares.remove(share.id, user.id);
        return summary(d, user, pool, o[pool], thread, []);
      });
    }),
    route("DELETE", `${u}/shares/:shareId`, (r) => {
      if (!s().shares.remove(r.params.shareId!, d.userFor(r).id)) throw new HttpError(404, "that share is no longer waiting");
      return { ok: true };
    }),
    route("GET", `${u}/notifications`, (r): Api.NotificationPage => {
      const q = r.query;
      const num = (k: string) => (q.get(k) === null ? undefined : Number(q.get(k)));
      const user = d.userFor(r);
      return notifications(d, user, display(d, user.id), { type: q.get("type") ?? undefined, scope: q.get("scope") ?? undefined, sort: q.get("sort") ?? undefined, offset: num("offset"), limit: num("limit") });
    }),
    route("POST", `${t}/seen`, (r) => {
      const user = d.userFor(r);
      owner(d, user, (o) => { const thread = threadOf(o, r); s().children.seen(user.id, poolOf(r), thread.id); });
      return { ok: true };
    }),

    // --- Threads ---
    route("GET", `${u}/threads`, (r) => {
      const user = d.userFor(r);
      const all = r.query.get("all") === "1";
      const iface = r.query.get("interface") ?? "web";
      const show = display(d, user.id);
      const prefs = s().prefs.all(user.id);
      const projects = all ? "all" : show.projects;
      return owner(d, user, (o) => (["general", "private"] as const)
        .filter((p) => all || (p === "general" ? show.showGeneral : show.showPrivate))
        .flatMap((p) => tree(d, user, p, o[p], o[p].listThreads({ includeHidden: all || show.showHidden }).filter((x) => x.interface === iface), prefs))
        .filter((x) => projects === "all" || (projects === "only") === !!x.project)
        .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt)));
    }),
    // Message search (docs/daemon.md "Search"): what the thread list shows, through the owner view.
    route("GET", `${u}/search`, (r): Api.SearchResults => {
      const user = d.userFor(r);
      const q = r.query.get("q")?.trim() ?? "";
      const only = r.query.get("pool") ? checkPool(r.query.get("pool")) : undefined;
      const show = display(d, user.id);
      const pools = shownPools(show).filter((p) => !only || p === only);
      const limit = Math.min(SEARCH_PAGE, Math.max(1, Number(r.query.get("limit") ?? SEARCH_PAGE) || SEARCH_PAGE));
      const before = r.query.get("before") || undefined;
      if ([...q].length < 2 || !pools.length) return { hits: [] };
      return owner(d, user, (o) => ({ hits: searchMessages(o, pools, q, { limit, before, showHidden: show.showHidden, projects: show.projects }) }));
    }),
    route("POST", `${u}/threads`, async (r) => {
      const user = d.userFor(r);
      const input = await r.json<Api.NewThread>();
      const pool = checkPool(input.pool);
      return owner(d, user, (o) => {
        const thread = o[pool].createThread({
          interface: input.interface === "cli" ? "cli" : "web", title: input.title?.trim() || undefined,
          ...(input.project ? { project: true } : {}),
        });
        s().workspace.settings(user.id).startThread(thread.id, pool);
        // A new project starts pinned, with the default command rules.
        if (thread.project) { s().projects.pin(user.id, pool, thread.id, true); s().workspace.settings(user.id).seedCommandRules(pool, thread.id); }
        return summary(d, user, pool, o[pool], thread, []);
      });
    }),
    route("GET", `${u}/threads/:pool/recent`, (r): Api.ThreadSummary[] => {
      const user = d.userFor(r), pool = poolOf(r);
      const view = s().memory.openThreadView(user.id, pool);
      try {
        const projectId = r.query.get("project");
        if (projectId && !view.own.getThread(projectId)?.project) throw new HttpError(404, "no such project");
        const local = !!projectId && s().models.callContext(user.id, pool, projectId).localOnly;
        const top = Number(r.query.get("top") ?? 10);
        if (!Number.isInteger(top) || top < 1 || top > 10) throw new HttpError(400, "top is 1 to 10");
        // Newest first by the summary's own updatedAt, then only as many as are shown: each check and summary reads the databases.
        const look = lookups(d, user), prefs = s().prefs.all(user.id);
        const newest = view.own.listThreads().map((th) => ({ th, at: view.own.lastEntry(th.id)?.createdAt ?? th.createdAt })).sort((a, b) => b.at.localeCompare(a.at));
        const out: Api.ThreadSummary[] = [];
        for (const { th } of newest) {
          if (out.length >= top) break;
          if (recentWorkAllowed(th, s().models.callContext(user.id, pool, th.id).localOnly, local)) out.push(summary(d, user, pool, view.own, th, [], look, prefs));
        }
        return out;
      } finally { view.close(); }
    }),
    route("POST", `${t}/fold`, async (r) => {
      const user = d.userFor(r), pool = poolOf(r);
      const { threadId } = await r.json<Api.FoldThread>();
      d.refuseWhileDraining();
      if (typeof threadId !== "string") throw new HttpError(400, "fold needs a thread id");
      return foldWork(d, user, pool, r.params.threadId!, threadId);
    }),
    route("POST", `${t}/continue-as-project`, async (r) => {
      const user = d.userFor(r), pool = poolOf(r);
      d.refuseWhileDraining();
      const view = s().memory.openThreadView(user.id, pool);
      let project: Thread;
      try {
        const source = view.own.getThread(r.params.threadId!);
        if (!source) throw new HttpError(404, "no such thread");
        if (!recentWorkAllowed(source, false, true)) throw new HttpError(400, "continue needs a logged top-level non-project thread");
        const local = s().models.callContext(user.id, pool, source.id).localOnly;
        if (!local && view.own.listThreads({ includeHidden: true, parent: source.id, children: true }).some(th => s().models.callContext(user.id, pool, th.id).localOnly)) throw new HttpError(400, "local-only work needs a local-only project chat");
        project = view.own.createThread({ interface: source.interface, title: source.title, project: true });
        s().models.inheritContext(s().models.callContext(user.id, pool, source.id), project.id);
        const ws = s().workspace.settings(user.id);
        const { parent: _parent, ...settings } = ws.effective(source.id);
        ws.setThread(project.id, pool, settings);
        s().projects.pin(user.id, pool, project.id, true);
        ws.seedCommandRules(pool, project.id);
        moveWork(d, user, pool, view.own, project.id, source.id, 1, true);
      } finally { view.close(); }
      await s().host.get(user.id, pool, project.id).send(`Continue from [t:${r.params.threadId!}].`, { recentThreadIds: [r.params.threadId!], recentWorkSource: r.params.threadId!, generated: true });
      const result = s().memory.openThreadView(user.id, pool);
      try { return summary(d, user, pool, result.own, result.own.getThread(project.id)!, []); } finally { result.close(); }
    }),
    route("POST", `${t}/folds/:callId/apply`, async (r) => {
      const user = d.userFor(r), pool = poolOf(r), projectId = r.params.threadId!;
      const { index } = await r.json<Api.ApplyFold>();
      d.refuseWhileDraining();
      const view = s().memory.openThreadView(user.id, pool);
      try {
        if (!view.own.getThread(projectId)?.project) throw new HttpError(400, "folds are a project chat's");
        const entries = view.own.entryPage(projectId, { limit: 100_000 }).entries;
        const call = entries.flatMap(e => {
          const data = e.data as { message?: { role?: string; content?: unknown } };
          return data.message?.role === "assistant" && Array.isArray(data.message.content) ? data.message.content : [];
        }).find(p => p.type === "toolCall" && p.id === r.params.callId && p.name === "threads" && p.arguments?.action === "fold");
        const ids: unknown = call?.arguments?.ids;
        if (!Array.isArray(ids) || !ids.length || ids.length > WELCOME_LIMITS.threads || ids.some(id => typeof id !== "string") || new Set(ids).size !== ids.length) throw new HttpError(404, "no such fold suggestion");
        const wanted = index === undefined ? ids.map((_, i) => i) : [index];
        if (wanted.some(i => !Number.isInteger(i) || i < 0 || i >= ids.length)) throw new HttpError(400, "no such fold index");
        const started = s().projects.started(user.id, pool, projectId);
        const pending = wanted.filter(i => !started.has(`${r.params.callId}#${i}`));
        for (const i of pending) checkFold(d, user, pool, view.own, projectId, ids[i]);
        return pending.map(i => {
          const folded = foldWork(d, user, pool, projectId, ids[i], anchorOfCall(entries, r.params.callId!));
          s().projects.markStarted(user.id, pool, projectId, r.params.callId!, i, folded.id);
          return folded;
        });
      } finally { view.close(); }
    }),
    route("GET", t, (r) => {
      const user = d.userFor(r);
      return owner(d, user, (o) => summary(d, user, poolOf(r), o[poolOf(r)], threadOf(o, r), []));
    }),
    route("PATCH", t, async (r) => {
      const user = d.userFor(r);
      const change = await r.json<Api.ThreadChange>();
      const pool = poolOf(r);
      const before = owner(d, user, (o) => {
        const store = o[pool];
        const thread = threadOf(o, r);
        if (change.project !== undefined && change.project !== true) throw new HttpError(400, "a project can't be made a thread again");
        if (change.project && !thread.project) {
          try { store.setProject(thread.id); } catch (err) { throw new HttpError(409, (err as Error).message); }
          s().projects.pin(user.id, pool, thread.id, true);
          s().workspace.settings(user.id).seedCommandRules(pool, thread.id);
        }
        const project = !!store.getThread(thread.id)!.project;
        const settings = change.paused !== undefined || change.threadsModel !== undefined || change.threadsThinking !== undefined || change.threadsLoras !== undefined || change.threadsFallback !== undefined || change.watchThreads !== undefined || change.checkInOnThreads !== undefined || change.askFirstInstructions !== undefined || change.threadsStarts !== undefined || change.commandRules !== undefined || change.checks !== undefined || change.setup !== undefined;
        if ((change.instructions !== undefined || change.discardDraft !== undefined || change.outsideMemory !== undefined || settings) && !project) {
          throw new HttpError(400, "only a project has instructions and project settings");
        }
        if (change.title !== undefined) store.setTitle(thread.id, String(change.title));
        if (change.hidden !== undefined) store.setHidden(thread.id, !!change.hidden);
        // The user's own view of the thread, in user.db.
        if (change.group !== undefined) s().prefs.setGroup(user.id, pool, thread.id, change.group === null ? null : String(change.group));
        if (change.unread !== undefined) s().prefs.setUnread(user.id, pool, thread.id, !!change.unread);
        if (change.outsideMemory !== undefined) {
          if (typeof change.outsideMemory !== "boolean") throw new HttpError(400, "outsideMemory is true or false");
          store.setOutsideMemory(thread.id, change.outsideMemory);
        }
        if (change.instructions !== undefined) {
          try { store.setProjectInstructions(thread.id, String(change.instructions), `user:${user.id}`); } catch (err) { throw new HttpError(400, (err as Error).message); }
        }
        if (change.instructions !== undefined || change.discardDraft === true) s().projects.set(user.id, pool, thread.id, { draftInstructions: null });
        if (change.commandRules !== undefined) s().workspace.settings(user.id).setCommandRules(pool, thread.id, change.commandRules);
        if (change.checks !== undefined) {
          try { s().workspace.settings(user.id).setChecks(pool, thread.id, change.checks); } catch (err) { throw new HttpError(400, (err as Error).message); }
        }
        if (change.setup !== undefined) {
          try { s().workspace.settings(user.id).setSetup(pool, thread.id, change.setup); } catch (err) { throw new HttpError(400, (err as Error).message); }
        }
        // The checks a thread's own settings get (threadSettingsChange): the shape, the level, and models a thread of this pool may use.
        if (change.threadsModel !== undefined && change.threadsModel !== null) {
          const list = Array.isArray(change.threadsModel);
          const refs = s().models.checkThreadList(s().models.callContext(user.id, pool, thread.id), "chat", list ? toRefs(change.threadsModel) : [toRef(change.threadsModel)]);
          change.threadsModel = list ? refs : refs[0]!;
        }
        if (change.threadsThinking !== undefined && change.threadsThinking !== null && !THINKING_LEVELS.includes(change.threadsThinking)) throw new HttpError(400, "threadsThinking is off, low, medium or high");
        if (change.threadsFallback !== undefined && change.threadsFallback !== null && typeof change.threadsFallback !== "boolean") throw new HttpError(400, "threadsFallback is true, false or null");
        // Strengths for the model its new threads start on, with this change's model applied.
        let threadsLoras: ThreadLoras | null | undefined;
        if (change.threadsLoras !== undefined) {
          try {
            threadsLoras = chosenLoras(newThreadsOffering(d, user, pool, thread.id, change.threadsModel === undefined ? s().projects.settings(user.id, pool, thread.id).model : change.threadsModel ?? undefined), change.threadsLoras);
          } catch (err) { throw new HttpError(400, (err as Error).message); }
        } else if (change.threadsModel !== undefined) threadsLoras = null; // as a thread's model change drops its strengths
        if (change.threadsStarts !== undefined && change.threadsStarts !== null && (!Number.isInteger(change.threadsStarts) || change.threadsStarts < 1)) throw new HttpError(400, "threadsStarts is a whole number from 1, or null");
        if (settings) {
          s().projects.set(user.id, pool, thread.id, {
            ...(change.paused !== undefined ? { paused: !!change.paused } : {}),
            ...(change.threadsModel !== undefined ? { model: change.threadsModel } : {}),
            ...(change.threadsThinking !== undefined ? { thinking: change.threadsThinking } : {}),
            ...(threadsLoras !== undefined ? { loras: threadsLoras } : {}),
            ...(change.threadsFallback !== undefined ? { fallback: change.threadsFallback } : {}),
            ...(change.watchThreads !== undefined ? { watch: !!change.watchThreads } : {}),
            ...(change.checkInOnThreads !== undefined ? { checkIn: !!change.checkInOnThreads } : {}),
            ...(change.askFirstInstructions !== undefined ? { askFirst: !!change.askFirstInstructions } : {}),
            ...(change.threadsStarts !== undefined ? { starts: change.threadsStarts } : {}),
          });
        }
        return { thread: thread.id, project, made: !!change.project && !thread.project, title: store.getThread(thread.id)!.title };
      });
      // Paused or hidden, a project's working threads stop and nothing new starts.
      if (before.project && (change.paused === true || change.hidden === true)) await s().children.stopProject(user.id, pool, before.thread);
      // Resumed or shown again: its queued threads may start.
      if (before.project && (change.paused === false || change.hidden === false)) s().children.resume(user.id);
      // A thread made a project opens its next turn with the project's tools and guidance.
      if (before.made) s().host.reload(user.id, pool, before.thread);
      // A rename reaches the thread's open views as a title event, as stored (trimmed), so their headers follow without a reload.
      if (change.title !== undefined && before.title !== undefined) s().host.peek(user.id, pool, before.thread)?.publish({ type: "title", title: before.title });
      return owner(d, user, (o) => summary(d, user, pool, o[pool], o[pool].getThread(before.thread)!, []));
    }),
    route("DELETE", t, async (r) => {
      const user = d.userFor(r);
      const pool = poolOf(r);
      const threadId = owner(d, user, (o) => threadOf(o, r).id);
      const { children, keepMemories } = await r.json<Api.ForgetThread>();
      await deleteThread(d, user, pool, threadId, { children: children === true || r.query.get("children") === "1", keepMemories: keepMemories === true });
      return { ok: true };
    }),
    route("POST", `${u}/clean-up`, async (r): Promise<Api.CleanUpResult> => {
      const user = d.userFor(r);
      const c = await d.sweepUser(user.id);
      d.log(`clean up: ${sweepLine(c)}`);
      return { folders: c.folders, worktrees: c.worktrees, snapshots: c.snapshots, records: c.records };
    }),
    route("GET", `${t}/deleting`, (r): Api.ThreadDeleting => {
      const user = d.userFor(r);
      const now = deleting.get(`${user.id}/${poolOf(r)}`)?.get(r.params.threadId!);
      if (!now) throw new HttpError(404, "this thread isn't being deleted");
      return now;
    }),
    route("GET", `${t}/tombstone`, (r): Api.ThreadTombstone => {
      const user = d.userFor(r);
      const pool = poolOf(r);
      const threadId = r.params.threadId!;
      return owner(d, user, (o): Api.ThreadTombstone => {
        const gone = o[pool].getThreadTombstone(threadId);
        if (!gone || o[pool].getThread(threadId)) throw new HttpError(404, "no such tombstone");
        const show = display(d, user.id);
        const memories: Api.MemoryUse[] = o[pool].linesFrom([threadId]).map((id) => ({ id }));
        const links: Record<string, Api.MemoryLink> = {};
        for (const m of memories) { const link = linkFor(o, pool, m.id, show); if (link) links[m.id] = link; }
        const users: Api.UserMap = Object.fromEntries(d.services!.users.all().map((u) => [u.id, { displayName: u.profile.displayName, pronouns: u.profile.pronouns }]));
        return { id: `t:${threadId}`, deletedAt: gone.deletedAt, memories, links, users };
      });
    }),
    route("GET", `${t}/subagents`, (r): Api.Subagents => {
      const user = d.userFor(r);
      const thread = owner(d, user, (o) => threadOf(o, r));
      const ref = { user, pool: poolOf(r), threadId: thread.id };
      const runs = s().delegation.store.runs(user.id, ref.pool, { parent: thread.id });
      const { byId } = s().models.displayNames(user.id);
      // Each subagent's thread is titled "<role>: <title>" when it starts; the drawer shows the title after the role.
      const titles = owner(d, user, (o) => new Map(runs.map((x) => [x.thread, o[ref.pool].getThread(x.thread)?.title ?? ""])));
      return {
        runs: runs.map(({ pool: _p, parent: _t, pick: _k, narrowing: _n, ...run }) => {
          const title = titles.get(run.thread) ?? "";
          const named = run.offeringId && byId.get(run.offeringId);
          return { ...run, ...(named ? { model: named.label, displayName: named.displayName } : {}), title: title.startsWith(`${run.role}: `) ? title.slice(run.role.length + 2) : title };
        }),
        usage: s().delegation.usage(ref),
      };
    }),
    route("GET", `${t}/draft`, (r): Api.DraftInfo => owner(d, d.userFor(r), (o) => o[poolOf(r)].draft(threadOf(o, r).id) ?? { text: "" })),
    route("PUT", `${t}/draft`, async (r): Promise<Api.DraftInfo> => {
      const user = d.userFor(r);
      const { text } = await r.json<Api.DraftChange>();
      if (typeof text !== "string") throw new HttpError(400, "a draft is text");
      if (Buffer.byteLength(text) > DRAFT_LIMIT) throw new HttpError(413, `a draft has at most ${DRAFT_LIMIT / 1024} KiB`);
      return owner(d, user, (o) => {
        const pool = o[poolOf(r)];
        const thread = threadOf(o, r);
        pool.setDraft(thread.id, text);
        return pool.draft(thread.id) ?? { text: "" };
      });
    }),
    route("GET", `${t}/settings`, (r) => {
      const user = d.userFor(r);
      owner(d, user, (o) => threadOf(o, r));
      return threadSettings(d, user, poolOf(r), r.params.threadId!);
    }),
    route("PATCH", `${t}/settings`, async (r) => {
      const user = d.userFor(r);
      const change = await r.json<Api.ThreadSettingsChange>();
      const pool = poolOf(r);
      const thread = owner(d, user, (o) => threadOf(o, r));
      changeSettings(d, user, pool, thread, change);
      s().host.reload(user.id, pool, thread.id);
      // Its subagents and child threads are narrowed at once (`effective`): their open views fetch their settings again.
      if (change.localOnly !== undefined || WORKSPACE_KEYS.some((k) => change[k] !== undefined)) for (const id of descendants(d, user, pool, thread.id)) s().host.reload(user.id, pool, id);
      return threadSettings(d, user, pool, thread.id);
    }),
    route("GET", `${t}/messages`, (r) => {
      const user = d.userFor(r);
      const before = r.query.get("before");
      const limit = Math.min(200, Math.max(1, Number(r.query.get("limit") ?? MESSAGE_PAGE) || MESSAGE_PAGE));
      return owner(d, user, (o): Api.MessagePage => {
        const thread = threadOf(o, r);
        // Opening a child thread sees its updates, and opening any thread clears its unread mark.
        if (thread.child && !before) s().children.seen(user.id, poolOf(r), thread.id);
        if (!before && s().prefs.get(user.id, poolOf(r), thread.id).unread) s().prefs.setUnread(user.id, poolOf(r), thread.id, false);
        const page = o[poolOf(r)].entryPage(thread.id, { before: before ? Number(before) : undefined, limit });
        const names = thread.subagent ? { userName: (id: string) => s().users.get(id)?.profile.displayName ?? "a user" } : undefined;
        const questions = o[poolOf(r)].questions(thread.id).map((q) => {
          if (q.closed) return q;
          const step = o[poolOf(r)].readStep(thread.id, q.n);
          const kept = step?.tool === ROOT_TOOL && typeof step.step.machine === "string" ? s().workspace.passwordKept(user.id, step.step.machine) : undefined;
          return kept ? { ...q, kept } : q;
        });
        const { byId, byModel } = s().models.displayNames(user.id);
        const started = s().delegation.store.runs(user.id, poolOf(r), { parent: thread.id }).map((run) => {
          const named = run.offeringId && byId.get(run.offeringId);
          return named ? { ...run, model: named.label } : run;
        });
        return { messages: toMessages(thread.id, poolOf(r), page.entries,
          started, names, { byModel, ...(thread.child && thread.parent ? { parent: thread.parent } : {}), userId: user.id, userName: user.profile.displayName }), hasMore: page.hasMore, ...(questions.length ? { questions } : {}) };
      });
    }),
    route("GET", `${t}/image-calls/:toolCallId`, async (r): Promise<Api.ImageRetryOptions> => {
      const user = d.userFor(r), pool = poolOf(r);
      owner(d, user, o => threadOf(o, r));
      const view = s().memory.openThreadView(user.id, pool);
      try { return (await imageRetryOptions(s().models, s().workspace, view, user.id, pool, r.params.threadId!, r.params.toolCallId!)).options; }
      finally { view.close(); }
    }),
    route("POST", `${t}/image-calls/:toolCallId`, async (r): Promise<Api.Ok> => {
      const user = d.userFor(r), pool = poolOf(r);
      d.refuseWhileDraining();
      const thread = owner(d, user, o => threadOf(o, r));
      if (thread.subagent) throw new HttpError(409, "a subagent's image can't be retried here");
      const project = owner(d, user, o => o[pool].projectOf(thread.id));
      if (project && project !== thread.id && s().children.stopped(user.id, pool, project)) throw new HttpError(409, "this project is paused or hidden");
      const body = await r.json<{ next?: boolean }>();
      if (body.next !== undefined && typeof body.next !== "boolean") throw new HttpError(400, "next is true or false");
      const view = s().memory.openThreadView(user.id, pool);
      let retry;
      try { retry = await imageRetryOptions(s().models, s().workspace, view, user.id, pool, thread.id, r.params.toolCallId!); }
      finally { view.close(); }
      const offeringId = body.next ? retry.options.next?.offeringId : retry.refusal.offeringId;
      if (!offeringId) throw new HttpError(409, "no next image model is available");
      // Check the selected model against today's privacy, capability and tier rules before starting.
      const task = imageTask(retry.args.action, retry.need.imageTier);
      s().models.resolve(task, { ...retry.routing, fallback: false,
        overrides: { ...retry.routing.overrides, [task]: [{ offeringId }] } }, { ...retry.need, first: undefined });
      await s().host.get(user.id, pool, thread.id).retryImage(retry.args, offeringId, retry.options.userMessage?.n);
      return { ok: true };
    }),
    // The open question's card, for a Notifications row to show it in place: what the tool call stored (a root step's
    // or a secret's words and step, the same part the messages route shows), or the ask's own words. Run is answered
    // only by …/questions/:n/run, which takes the typed bytes; nothing here runs.
    route("GET", `${t}/question/card`, async (r): Promise<Api.QuestionCardData> => {
      const user = d.userFor(r);
      return owner(d, user, (o): Api.QuestionCardData => {
        const thread = threadOf(o, r);
        const store = o[poolOf(r)];
        const q = store.openQuestion(thread.id);
        if (!q) throw new HttpError(404, "no open question");
        const ask = store.readAsk(thread.id, q.n);
        if (!ask) throw new HttpError(404, "no such question");
        const found = store.readStep(thread.id, q.n);
        if (!found) return { name: "threads", args: ask, state: q };
        const kept = found.tool === ROOT_TOOL && typeof found.step.machine === "string" ? s().workspace.passwordKept(user.id, found.step.machine) : undefined;
        return { name: found.tool === ROOT_TOOL ? "run_as_root" : "run_with_secret",
          args: { machine: found.step.machine, why: ask.context, ...(found.tool === ROOT_TOOL ? {} : { secret: found.step.secret }) },
          root: rootPart(found.tool, { root: found.step }), state: { ...q, ...(kept ? { kept } : {}) } };
      });
    }),
    route("POST", `${t}/questions/:n/answer`, async (r) => {
      const user = d.userFor(r);
      d.refuseWhileDraining();
      const pool = poolOf(r);
      const option = (await r.json<Api.AnswerQuestion>())?.option;
      const thread = owner(d, user, o => threadOf(o, r));
      const project = owner(d, user, o => o[pool].projectOf(thread.id));
      if (project && project !== thread.id && s().children.stopped(user.id, pool, project)) throw new HttpError(409, "this project is paused or hidden");
      const n = Number(r.params.n);
      const label = owner(d, user, o => {
        const store = o[pool];
        const q = store.questions(thread.id).find(q => q.n === n);
        if (!q) throw new HttpError(404, "no such question");
        if (q.closed) throw new HttpError(409, "this question is closed");
        const ask = store.readAsk(thread.id, n);
        if (!ask) throw new HttpError(404, "no such question");
        if (!Number.isInteger(option) || option < 0 || option >= ask.options.length) throw new HttpError(400, "option is out of range");
        if (ask.options[option]!.secret) throw new HttpError(400, "Run needs the text typed on the card: open the thread");
        if (!store.closeQuestion(thread.id, option, n)) throw new HttpError(409, "this question is closed");
        return ask.options[option]!.label;
      });
      s().children.userWrote(user.id, pool, thread.id);
      await s().host.get(user.id, pool, thread.id).send(label, { answer: n });
      r.res.writeHead(204); r.res.end();
      return undefined;
    }),
    // Run on a root step's or a secret's card: the secret comes as raw bytes, so no string of it is left behind.
    route("POST", `${t}/questions/:n/run`, async (r): Promise<Api.RunFromCard> => {
      const user = d.userFor(r);
      d.refuseWhileDraining();
      const pool = poolOf(r);
      const secret = await r.bytes(SECRET_LIMITS.bytes);
      const key = `${user.id}/${pool}/${r.params.threadId}/${r.params.n}`;
      if (runningCards.has(key)) { secret.fill(0); throw new HttpError(409, "this card is already running"); }
      runningCards.add(key);
      try {
        const keep = Number(r.query.get("keep") ?? 0);
        if (!Number.isFinite(keep) || keep < 0 || keep > KEEP_PASSWORD_MINUTES) throw new HttpError(400, `keep is 0 to ${KEEP_PASSWORD_MINUTES} minutes`);
        const thread = owner(d, user, o => threadOf(o, r));
        const project = owner(d, user, o => o[pool].projectOf(thread.id));
        if (project && project !== thread.id && s().children.stopped(user.id, pool, project)) throw new HttpError(409, "this project is paused or hidden");
        const n = Number(r.params.n);
        const { step, run, label } = owner(d, user, o => {
          const store = o[pool];
          const q = store.questions(thread.id).find(q => q.n === n);
          if (!q) throw new HttpError(404, "no such question");
          if (q.closed) throw new HttpError(409, "this question is closed");
          const found = store.readStep(thread.id, n);
          const ask = store.readAsk(thread.id, n);
          const run = ask?.options.findIndex(o => o.secret) ?? -1;
          if (!found || !ask || run < 0) throw new HttpError(404, "this card has no Run");
          return { step: found, run, label: ask.options[run]!.label };
        });
        const st = step.step;
        if (![st.machine, st.path, st.sha256, st.script].every(v => typeof v === "string")) throw new HttpError(404, "this card has no Run");
        const sudo = step.tool === ROOT_TOOL;
        const project2 = project ? { project } : {};
        const job = (() => {
          try {
            return s().workspace.runFromCard({ userId: user.id, pool, threadId: thread.id, ...project2 },
              { machine: st.machine as string, path: st.path as string, sha256: st.sha256 as string, script: st.script as string, sudo }, secret.length ? secret : undefined,
              { keepMinutes: sudo ? keep : 0, name: sudo ? `Root step on ${st.machine as string}` : `${String(st.secret ?? "Secret")} on ${st.machine as string}` });
          } catch (err) { throw new HttpError(400, (err as Error).message); }
        })();
        owner(d, user, o => o[pool].closeQuestion(thread.id, run, n));
        s().children.questionsChanged(user.id, pool, thread.id);
        s().children.userWrote(user.id, pool, thread.id);
        await s().host.get(user.id, pool, thread.id).send(`${label} (background command ${job.id}: you're told when it ends)`, { answer: n });
        return { job: job.id };
      } finally {
        secret.fill(0);
        runningCards.delete(key);
      }
    }),
    route("DELETE", `${t}/questions/:n/run`, (r) => {
      const user = d.userFor(r);
      const machine = owner(d, user, o => {
        const thread = threadOf(o, r);
        const step = o[poolOf(r)].readStep(thread.id, Number(r.params.n));
        return step?.tool === ROOT_TOOL && typeof step.step.machine === "string" ? step.step.machine : undefined;
      });
      if (!machine) throw new HttpError(404, "this card has no kept password");
      s().workspace.forgetPasswords(user.id, machine);
      r.res.writeHead(204); r.res.end();
      return undefined;
    }),
    route("POST", `${t}/messages`, async (r) => {
      const user = d.userFor(r);
      d.refuseWhileDraining();
      const { text, confirm, recentThreadIds } = await r.json<Api.SendRequest>();
      const thread = owner(d, user, (o) => threadOf(o, r));
      // What was sent is no longer a draft; a refused send keeps it.
      const sent = (x: Api.SendResponse) => { owner(d, user, (o) => o[poolOf(r)].setDraft(thread.id, "")); return x; };
      if (thread.subagent) return sent(await toSubagent(d, user, poolOf(r), thread, unmarked(String(text ?? ""))));
      if (String(text ?? "").trim() === "/sleep") return sent({ queued: false, sleep: await startSleep(d, user, poolOf(r), confirm === true) });
      const project = owner(d, user, (o) => o[poolOf(r)].projectOf(thread.id));
      if (project && project !== thread.id && s().children.stopped(user.id, poolOf(r), project)) throw new HttpError(409, "this project is paused or hidden; resume it to write in its threads");
      if (recentThreadIds !== undefined) {
        if (!thread.project || !Array.isArray(recentThreadIds) || recentThreadIds.length > WELCOME_LIMITS.threads || recentThreadIds.some(id => typeof id !== "string") || new Set(recentThreadIds).size !== recentThreadIds.length) throw new HttpError(400, "recent work needs a project and at most ten distinct thread ids");
        const view = s().memory.openThreadView(user.id, poolOf(r));
        try {
          const local = s().models.callContext(user.id, poolOf(r), thread.id).localOnly;
          for (const id of recentThreadIds) {
            const row = view.own.getThread(id);
            if (!row || !recentWorkAllowed(row, s().models.callContext(user.id, poolOf(r), id).localOnly, local)) throw new HttpError(400, "this project can't read the selected work");
          }
        } finally { view.close(); }
      }
      const result = await s().host.get(user.id, poolOf(r), thread.id).send(unmarked(String(text ?? "")), { recentThreadIds });
      // The user wrote: the thread no longer waits on them, and a resolved one reopens.
      if (thread.child) s().children.userWrote(user.id, poolOf(r), thread.id);
      return sent(result);
    }),
    route("POST", `${t}/messages/:n/branch`, async (r) => {
      const user = d.userFor(r);
      const pool = poolOf(r);
      const { title } = await r.json<Api.BranchRequest>();
      const branch = owner(d, user, (o) => {
        const thread = threadOf(o, r);
        const n = entryN(r);
        if (thread.subagent) throw new HttpError(409, "a subagent's thread can't be branched");
        if (!o[pool].entryPage(thread.id, { before: n + 1, limit: 1 }).entries.some((e) => e.n === n)) throw new HttpError(404, "no such message");
        return o[pool].branchThread(thread.id, n, { title: typeof title === "string" ? title : undefined });
      });
      inheritThread(d, user, pool, r.params.threadId!, branch.id);
      // A branch in a project is a thread of the project, anchored where its source hangs (or, of the project chat, where it branched).
      if (branch.child && branch.parent) s().children.adopt(user.id, pool, branch.id, branch.parent, branch.parent === r.params.threadId ? entryN(r) : s().children.anchorOf(user.id, pool, r.params.threadId!));
      return owner(d, user, (o) => summary(d, user, pool, o[pool], branch, []));
    }),
    // Principles 1 and 2: explicit metadata projection, confined to this user's own pools.
    route("GET", `${u}/routines`, (r): Api.RoutineInfo[] => {
      const user = d.userFor(r);
      return (["general", "private"] as const).flatMap(pool => routineList(d, user, pool));
    }),
    route("GET", `${t}/routines`, (r) => {
      const user = d.userFor(r);
      return routineList(d, user, poolOf(r), r.params.threadId!);
    }),
    route("PATCH", `${t}/routines/:id`, async (r) => {
      const user = d.userFor(r), pool = poolOf(r);
      const { paused } = await r.json<{ paused: boolean }>();
      if (typeof paused !== "boolean") throw new HttpError(400, "paused is a boolean");
      const view = s().memory.openThreadView(user.id, pool);
      try {
        if (!view.own.getThread(r.params.threadId!)) throw new HttpError(404, "no such thread");
        if (!view.own.pauseRoutine(r.params.threadId!, Number(r.params.id), paused, undefined, zoneOf(s().users.get(user.id)!.profile))) throw new HttpError(404, "no such routine");
      } finally { view.close(); }
      s().host.peek(user.id, pool, r.params.threadId!)?.publish({ type: "settings" });
      return routineList(d, user, pool, r.params.threadId!);
    }),
    route("DELETE", `${t}/routines/:id`, (r) => {
      const user = d.userFor(r), pool = poolOf(r);
      const view = s().memory.openThreadView(user.id, pool);
      try {
        if (!view.own.getThread(r.params.threadId!)) throw new HttpError(404, "no such thread");
        if (!view.own.removeRoutine(r.params.threadId!, Number(r.params.id))) throw new HttpError(404, "no such routine");
      } finally { view.close(); }
      s().host.peek(user.id, pool, r.params.threadId!)?.publish({ type: "settings" });
      return routineList(d, user, pool, r.params.threadId!);
    }),
    route("DELETE", `${t}/wakeups/:id`, (r) => {
      const user = d.userFor(r);
      const pool = poolOf(r);
      const thread = owner(d, user, (o) => threadOf(o, r));
      if (!s().wakeups.remove(user.id, pool, thread.id, Number(r.params.id))) throw new HttpError(404, "no such wake-up");
      return s().wakeups.list(user.id, pool, thread.id);
    }),
    // Command output (docs/workspace.md, "Command output"): a bash call's or job's whole kept output, and the thread's jobs.
    route("GET", `${t}/outputs`, (r): Api.CommandOutputText => {
      const user = d.userFor(r), pool = poolOf(r);
      const thread = owner(d, user, (o) => threadOf(o, r));
      const call = r.query.get("call");
      if (!call) throw new HttpError(400, "call is required");
      const found = s().workspace.outputByCall({ userId: user.id, pool, threadId: thread.id }, call);
      if (!found) throw new HttpError(404, "no output kept for that call");
      return found;
    }),
    route("GET", `${t}/outputs/:id`, (r): Api.CommandOutputText => {
      const user = d.userFor(r), pool = poolOf(r);
      const thread = owner(d, user, (o) => threadOf(o, r));
      try { return s().workspace.outputOf({ userId: user.id, pool, threadId: thread.id }, r.params.id!); }
      catch { throw new HttpError(404, "no such command"); }
    }),
    route("GET", `${t}/jobs`, (r): Api.CommandOutputInfo[] => {
      const user = d.userFor(r), pool = poolOf(r);
      const thread = owner(d, user, (o) => threadOf(o, r));
      const sort = r.query.get("sort") ?? "newest";
      if (!["newest", "oldest", "longest", "name"].includes(sort)) throw new HttpError(400, "sort is newest, oldest, longest or name");
      try { return s().workspace.jobList({ userId: user.id, pool, threadId: thread.id }, r.query.get("q") ?? "", sort as OutputSort); }
      catch (e) { if (/^pattern /.test((e as Error).message)) throw new HttpError(400, (e as Error).message); throw e; }
    }),
    route("GET", `${t}/memory`, (r): Api.ThreadMemory | null => {
      const user = d.userFor(r), pool = poolOf(r);
      const thread = owner(d, user, (o) => threadOf(o, r));
      return s().workspace.memoryOf({ userId: user.id, pool, threadId: thread.id }) ?? null;
    }),
    route("PUT", `${t}/pin`, (r) => pinThread(d, d.userFor(r), r, true)),
    route("DELETE", `${t}/pin`, (r) => pinThread(d, d.userFor(r), r, false)),
    route("POST", `${t}/detach`, async (r) => detachThread(d, d.userFor(r), r)),
    route("POST", `${t}/messages/:n/thread`, async (r) => {
      const user = d.userFor(r);
      const pool = poolOf(r);
      const { title } = await r.json<Api.StartThread>();
      const n = entryN(r);
      const { project, task } = owner(d, user, (o) => {
        const thread = threadOf(o, r);
        if (!thread.project) throw new HttpError(400, "threads are started from a project chat's messages");
        const entry = o[pool].entryPage(thread.id, { before: n + 1, limit: 1 }).entries.find((e) => e.n === n);
        if (!entry) throw new HttpError(404, "no such message");
        const said = userText(entry.data) ?? assistantText(entry.data);
        if (!said?.trim()) throw new HttpError(400, "start a thread from a message with text");
        return { project: thread.id, task: said };
      });
      if (s().children.stopped(user.id, pool, project)) throw new HttpError(409, "this project is paused or hidden; resume it to start threads");
      d.refuseWhileDraining();
      const name = (typeof title === "string" && title.trim()) || task.trim().split("\n")[0]!.slice(0, 80);
      let id: string;
      try { id = await s().children.startFrom(user.id, pool, project, n, { title: name, task }); } catch (err) { throw new HttpError(409, (err as Error).message); }
      return owner(d, user, (o) => summary(d, user, pool, o[pool], o[pool].getThread(id)!, []));
    }),
    route("POST", `${t}/plan`, async (r): Promise<Api.StartPlanResult> => {
      const user = d.userFor(r);
      const pool = poolOf(r);
      const project = owner(d, user, (o) => {
        const thread = threadOf(o, r);
        if (!thread.project) throw new HttpError(400, "a plan is started from a project chat");
        return thread.id;
      });
      if (s().children.stopped(user.id, pool, project)) throw new HttpError(409, "this project is paused or hidden; resume it to start threads");
      d.refuseWhileDraining();
      // It starts in Plan mode, where propose_plan is; the project's instructions are in its prompt.
      const task = "Make a plan for this project from its instructions. If they don't say what the project is for, ask the person first."
        + " Propose the plan with propose_plan. Once the person approves it, suggest the threads it needs with threads suggest; they start them from that card.";
      let id: string;
      try { id = await s().children.startFrom(user.id, pool, project, undefined, { title: "Plan", task, plan: true }); } catch (err) { throw new HttpError(409, (err as Error).message); }
      return owner(d, user, (o) => summary(d, user, pool, o[pool], o[pool].getThread(id)!, []));
    }),
    route("POST", `${t}/resolve`, (r) => resolveThread(d, d.userFor(r), r, true)),
    route("POST", `${t}/reopen`, (r) => resolveThread(d, d.userFor(r), r, false)),
    route("POST", `${t}/suggestions/:callId/start`, async (r) => {
      const user = d.userFor(r);
      const pool = poolOf(r);
      const { index } = await r.json<Api.StartSuggestion>();
      const callId = r.params.callId!;
      // Suggested in the project chat, or in one of its threads (the Plan thread): either way they start in the project.
      const { project, from } = owner(d, user, (o) => {
        const thread = threadOf(o, r);
        const parent = thread.child && thread.parent ? o[pool].getThread(thread.parent) : undefined;
        const project = thread.project ? thread : parent?.project ? parent : undefined;
        if (!project) throw new HttpError(400, "suggestions are a project's");
        return { project, from: thread };
      });
      d.refuseWhileDraining();
      const entries = owner(d, user, (o) => o[pool].entryPage(from.id, { limit: 100_000 }).entries);
      const list = suggestionsIn(entries.map((e) => e.data), callId);
      if (!list) throw new HttpError(404, "no such suggestion");
      const started = s().projects.started(user.id, pool, project.id);
      const wanted = index === undefined ? list.map((_, i) => i) : [Number(index)];
      if (wanted.some((i) => !list[i])) throw new HttpError(404, "no such suggested thread");
      // From a project thread, they hang under the chat's last message, as Make a plan's own thread does.
      const anchor = from.id !== project.id ? undefined : anchorOfCall(entries, callId) ?? owner(d, user, (o) => o[pool].nextEntryN(project.id));
      const made: string[] = [];
      for (const i of wanted) {
        // Claimed before the await, so a second click can't start the same thread.
        const key = `${user.id}/${pool}/${project.id}/${callId}#${i}`;
        if (started.has(`${callId}#${i}`) || startingSuggestions.has(key)) continue;
        startingSuggestions.add(key);
        let id: string;
        try {
          id = await s().children.startFrom(user.id, pool, project.id, anchor, list[i]!);
          s().projects.markStarted(user.id, pool, project.id, callId, i, id);
        } catch (err) {
          throw new HttpError(409, (err as Error).message);
        } finally {
          startingSuggestions.delete(key);
        }
        made.push(id);
      }
      return owner(d, user, (o) => made.map((id) => summary(d, user, pool, o[pool], o[pool].getThread(id)!, [])));
    }),
    route("GET", `${t}/usage`, (r): Api.ThreadUsage => {
      const user = d.userFor(r);
      const pool = poolOf(r);
      return owner(d, user, o => {
        const thread = threadOf(o, r);
        const ids = thread.project ? o[pool].projectThreads(thread.id) : [thread.id];
        const rows = s().models.usage(user.id, pool, ids);
        const sum = (rs: typeof rows) => {
          const local = rs.filter(x => x.gpuMs !== undefined);
          return { tokens: rs.reduce((n, x) => n + x.tokens, 0), input: rs.reduce((n, x) => n + x.input, 0), output: rs.reduce((n, x) => n + x.output, 0), ...(local.length ? { gpuMs: local.reduce((n, x) => n + x.gpuMs!, 0) } : {}), ...cacheHit(rs) };
        };
        const models: Api.ThreadUsage["models"] = [];
        for (const row of rows) {
          let model = models.find(x => x.label === row.label && x.kind === row.kind);
          if (!model) { model = { label: row.label, ...(row.kind ? { kind: row.kind } : {}), tokens: 0, input: 0, output: 0 }; models.push(model); }
          model.tokens += row.tokens;
          model.input += row.input;
          model.output += row.output;
          if (row.gpuMs !== undefined) model.gpuMs = (model.gpuMs ?? 0) + row.gpuMs;
        }
        for (const model of models) Object.assign(model, cacheHit(rows.filter(x => x.label === model.label && x.kind === model.kind)));
        models.sort((a, b) => b.tokens - a.tokens || a.label.localeCompare(b.label));
        const threads = ids.map(threadId => ({ threadId, ...sum(rows.filter(x => x.threadId === threadId)) }));
        if (thread.project) threads.sort((a, b) => a.threadId === thread.id ? -1 : b.threadId === thread.id ? 1 : b.tokens - a.tokens || a.threadId.localeCompare(b.threadId));
        return { ...sum(rows), models, ...(thread.project ? { threads } : {}) };
      });
    }),
    route("GET", `${t}/overview`, (r): Api.ProjectOverview => {
      const user = d.userFor(r);
      const pool = poolOf(r);
      return owner(d, user, (o) => {
        const project = threadOf(o, r);
        if (!project.project) throw new HttpError(400, "only a project has an overview");
        const ids = o[pool].projectThreads(project.id);
        const threads = ids.slice(1).map((id) => summary(d, user, pool, o[pool], o[pool].getThread(id)!, []));
        return {
          threads, waiting: threads.filter((x) => x.state === "waiting").length, tokens: s().models.usage(user.id, pool, ids).reduce((n, r) => n + r.tokens, 0),
          started: Object.fromEntries(s().projects.started(user.id, pool, project.id)),
        };
      });
    }),
    route("PUT", `${t}/messages/:n/pin`, (r) => pin(d, d.userFor(r), r, true)),
    route("DELETE", `${t}/messages/:n/pin`, (r) => pin(d, d.userFor(r), r, false)),
    route("PUT", `${t}/messages/:n/reactions/:emoji`, (r) => react(d, d.userFor(r), r, true)),
    route("DELETE", `${t}/messages/:n/reactions/:emoji`, (r) => react(d, d.userFor(r), r, false)),
    route("GET", `${t}/pins`, (r) => {
      const user = d.userFor(r);
      return owner(d, user, (o): Api.Pins => {
        const thread = threadOf(o, r);
        const pins = o[poolOf(r)].pins(thread.id).filter((p) => p.role === "user" || p.role === "assistant");
        const block = pinnedOf(o[poolOf(r)], thread.id);
        return {
          pins: pins.map((p) => ({ id: p.id, n: p.n, role: p.role as Api.Pin["role"], text: p.text, createdAt: p.createdAt })),
          shortened: !!block && pinnedBlock(block, DEFAULT_BUDGETS.pinned).shortened,
        };
      });
    }),
    route("POST", `${t}/messages/:n/rewind`, async (r) => rewind(d, d.userFor(r), r, await r.json<Api.RewindRequest>())),
    route("POST", `${t}/queue/:i/steer`, async (r) => {
      const user = d.userFor(r);
      const thread = owner(d, user, (o) => threadOf(o, r));
      // The id names which one: the queue may have changed since the page showed it.
      const { id } = await r.json<{ id?: string }>();
      if (!await s().host.get(user.id, poolOf(r), thread.id).steerQueued(Number(r.params.i), String(id ?? ""))) throw new HttpError(409, "No turn is running to take it, or it already went, so it goes as the next message.");
      return { ok: true };
    }),
    // The waiting message edited where it waits: its text takes its place in the queue, and how it goes is untouched.
    route("PUT", `${t}/queue/:i`, async (r) => {
      const user = d.userFor(r);
      const thread = owner(d, user, (o) => threadOf(o, r));
      // The id names which one: the queue may have changed since the page showed it, and identical texts are one each.
      const { text, id } = await r.json<{ text?: string; id?: string }>();
      const edited = unmarked(String(text ?? ""));
      if (!edited.trim()) throw new HttpError(400, "the message is empty");
      if (!s().host.get(user.id, poolOf(r), thread.id).editQueued(Number(r.params.i), String(id ?? ""), edited)) throw new HttpError(409, "Message already sent, or the queue moved. Nothing was edited.");
      return { ok: true };
    }),
    // The context window question: `contextWindow` sets the model's window for every thread and sends what waits; none is Not now.
    route("POST", `${t}/context`, async (r) => {
      const user = d.userFor(r);
      const thread = owner(d, user, (o) => threadOf(o, r));
      const live = s().host.peek(user.id, poolOf(r), thread.id);
      const ask = live?.contextQuestion;
      if (!live || !ask) throw new HttpError(409, "No context window question is waiting.");
      const { contextWindow } = await r.json<{ contextWindow?: unknown }>();
      if (contextWindow === undefined) {
        live.answerContext();
        return { ok: true };
      }
      if (typeof contextWindow !== "number" || !Number.isInteger(contextWindow) || contextWindow < 1 || contextWindow > MAX_CONTEXT_WINDOW) throw new HttpError(400, `contextWindow is a whole number of tokens, 1 to ${MAX_CONTEXT_WINDOW}`);
      s().models.setCapabilities(user, ask.offeringId, { contextWindow });
      live.answerContext(contextWindow);
      return { ok: true };
    }),
    route("DELETE", `${t}/queue/:itemId`, (r) => {
      const user = d.userFor(r);
      const thread = owner(d, user, (o) => threadOf(o, r));
      if (!s().host.peek(user.id, poolOf(r), thread.id)?.deleteQueued(r.params.itemId!)) throw new HttpError(409, "Message no longer waiting. Nothing was deleted.");
      return { ok: true };
    }),
    // The message box's /compact (docs/ux.md, Commands in the message box): Pi's compaction now, or when the running turn ends.
    route("POST", `${t}/compact`, async (r): Promise<Api.CompactResponse> => {
      const user = d.userFor(r);
      const thread = owner(d, user, (o) => threadOf(o, r));
      if (thread.subagent) throw new HttpError(409, "a subagent's thread can't be compacted");
      const { notes } = await r.json<Api.CompactRequest>();
      return s().host.get(user.id, poolOf(r), thread.id).compact(String(notes ?? ""));
    }),
    route("POST", `${t}/stop`, async (r) => {
      const user = d.userFor(r);
      const thread = owner(d, user, (o) => threadOf(o, r));
      await s().host.get(user.id, poolOf(r), thread.id).stop(true);
      // In a subagent's thread, Stop also stops the subagent's work.
      if (thread.subagent) s().delegation.stopThread(user.id, poolOf(r), thread.id);
      // In a project chat it stops the runs it started, and its project's looks wait for the person (docs/delegation.md, Watching threads).
      if (thread.project) {
        s().delegation.stopRuns(user.id, poolOf(r), thread.id);
        s().watcher.stopped(user.id, poolOf(r), thread.id);
      }
      return { ok: true };
    }),
    route("POST", `${t}/permissions/:requestId`, async (r) => {
      const user = d.userFor(r);
      const { allow, mode, allowInThread, alwaysAllow } = await r.json<Api.PermissionAnswer>();
      const thread = owner(d, user, (o) => threadOf(o, r));
      const hosted = s().host.get(user.id, poolOf(r), thread.id);
      // A held request's answer starts a turn, which waits until the update is done.
      if (s().host.draining && hosted.isHeld(r.params.requestId!)) throw new Updating();
      if (!hosted.answer(r.params.requestId!, allow === true, mode, allowInThread === true, alwaysAllow === true)) throw new HttpError(404, "that request is no longer waiting");
      return { ok: true };
    }),
    route("POST", `${t}/uploads`, async (r): Promise<Api.UploadResponse> => {
      const user = d.userFor(r);
      const thread = owner(d, user, (o) => threadOf(o, r));
      const name = r.query.get("name") ?? "";
      const bytes = await r.bytes(d.opts.uploadLimit ?? 50 * 1024 * 1024);
      const path = await s().workspace.saveUpload({ userId: user.id, pool: poolOf(r), threadId: thread.id, ...(thread.project ? { coordinates: true } : {}) }, name, bytes);
      return { path };
    }),
    // --- The Files panel: the thread's folder and grants, every call inside the sandbox ---
    route("GET", `${t}/files`, async (r): Promise<Api.FileListing> => {
      const f = files(r);
      const dir = r.query.get("dir") || WORKDIR;
      const listing = await refused(() => f.list(dir, r.query.get("sizes") === "1"));
      return { roots: f.roots(), dir, ...listing, entries: withOrigins(r, listing.entries, listing.more ? undefined : dir) };
    }),
    route("GET", `${t}/files/search`, async (r): Promise<Api.FileSearch> => {
      const found = await refused(() => files(r).search(r.query.get("root") || WORKDIR, r.query.get("q") ?? ""))
        .catch((e: Error) => { if (/^pattern /.test(e.message)) throw new HttpError(400, e.message); throw e; });
      return { ...found, entries: withOrigins(r, found.entries) };
    }),
    route("GET", `${t}/files/images`, async (r): Promise<Api.ImageEntry[]> => withOrigins(r, await refused(() => files(r).images()))),
    route("GET", `${t}/files/videos`, async (r): Promise<Api.ImageEntry[]> => withOrigins(r, await refused(() => files(r).videos()))),
    route("POST", `${t}/files/auto-name`, async (r): Promise<Api.AutoName[]> => {
      const user = d.userFor(r);
      const thread = owner(d, user, (o) => threadOf(o, r));
      const { paths, all } = await r.json<{ paths?: unknown; all?: unknown }>();
      if (!Array.isArray(paths) || !paths.length || paths.some((p) => typeof p !== "string")) throw new HttpError(400, "paths is a list of image or clip paths");
      return autoNames(s().models, s().workspace, { userId: user.id, pool: poolOf(r), threadId: thread.id, ...(thread.project ? { coordinates: true } : {}) }, paths as string[], { all: all === true });
    }),
    route("GET", `${t}/files/thumb`, async (r) => {
      const thumb = await refused(() => files(r).thumb(r.query.get("path") ?? ""));
      if (!thumb) throw new HttpError(404, "no thumbnail; show the image itself");
      r.res.writeHead(200, {
        "content-type": thumb.type, "content-length": String(thumb.bytes.length), "cache-control": "private, max-age=60",
        "content-security-policy": "default-src 'none'; sandbox", "x-content-type-options": "nosniff",
      });
      r.res.end(thumb.bytes);
      return undefined;
    }),
    route("GET", `${t}/files/content`, async (r) => {
      const path = r.query.get("path") ?? "";
      const range = byteRange(r);
      let read;
      try { read = await refused(() => files(r).read(path, range)); }
      catch (err) { if (err instanceof RangeError) throw new HttpError(416, "the range is outside the file"); throw err; }
      const { stream, size, type } = read;
      const end = range ? Math.min(range.end ?? size - 1, size - 1) : size - 1;
      const name = path.split("/").pop() ?? "file";
      r.res.writeHead(range ? 206 : 200, {
        "content-type": type, "content-length": String(range ? end - range.start + 1 : size), "cache-control": "no-store",
        "accept-ranges": "bytes", ...(range ? { "content-range": `bytes ${range.start}-${end}/${size}` } : {}),
        "content-disposition": `${r.query.get("download") ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(name)}`,
        "content-security-policy": "default-src 'none'; sandbox", "x-content-type-options": "nosniff",
      }),
      stream.on("error", () => r.res.destroy());
      stream.pipe(r.res);
      return undefined;
    }),
    route("GET", `${t}/files/view`, (r) => framed(async () => {
      if (!fromLyrica(r.req.headers["sec-fetch-site"])) throw new HttpError(403, "a page can't open another page");
      const path = r.query.get("path") ?? "";
      const kind = viewKind(path);
      if (!kind) throw new HttpError(415, "only HTML, SVG and PDF files open as a page");
      if (kind === "pdf") {
        // Streamed, whatever its size, after its first bytes are checked; a range at a time when the viewer asks.
        const sign = await refused(() => files(r).read(path, { start: 0, end: 4 })).catch((err: unknown) => {
          if (err instanceof RangeError) throw new HttpError(415, "this file isn't a PDF");
          throw err;
        });
        const first: Buffer[] = [];
        for await (const chunk of sign.stream) first.push(chunk as Buffer);
        if (!isPdf(Buffer.concat(first))) throw new HttpError(415, "this file isn't a PDF");
        const range = byteRange(r);
        let read;
        try { read = await refused(() => files(r).read(path, range)); }
        catch (err) { if (err instanceof RangeError) throw new HttpError(416, "the range is outside the file"); throw err; }
        const { stream, size } = read;
        const end = range ? Math.min(range.end ?? size - 1, size - 1) : size - 1;
        r.res.writeHead(range ? 206 : 200, {
          ...viewHeaders(kind, range ? end - range.start + 1 : size), "accept-ranges": "bytes",
          ...(range ? { "content-range": `bytes ${range.start}-${end}/${size}` } : {}),
        });
        stream.on("error", () => r.res.destroy());
        stream.pipe(r.res);
        return undefined;
      }
      const { stream, size } = await refused(() => files(r).read(path));
      if (size > VIEW_LIMIT) { stream.destroy(); throw new HttpError(413, "this file is too large to open as a page; download it instead"); }
      const chunks: Buffer[] = [];
      let read = 0;
      for await (const chunk of stream) {
        read += (chunk as Buffer).length;
        if (read > VIEW_LIMIT) { stream.destroy(); throw new HttpError(413, "this file is too large to open as a page; download it instead"); }
        chunks.push(chunk as Buffer);
      }
      let bytes: Buffer = Buffer.concat(chunks);
      // With the thread's internet off an HTML page runs nothing, so it gets no console bridge either.
      const user = d.userFor(r);
      const internet = kind !== "html" || sendsOut(s().workspace.network({ userId: user.id, pool: poolOf(r), threadId: owner(d, user, (o) => threadOf(o, r)).id }));
      if (kind === "html" && internet) bytes = withConsole(bytes);
      r.res.writeHead(200, viewHeaders(kind, bytes.length, internet));
      r.res.end(bytes);
      return undefined;
    })),
    route("POST", `${t}/files/upload`, async (r): Promise<Api.UploadResponse> => {
      const f = files(r);
      const bytes = await r.bytes(d.opts.uploadLimit ?? 50 * 1024 * 1024);
      return { path: await refused(() => f.upload(r.query.get("dir") || WORKDIR, r.query.get("name") ?? "", bytes)) };
    }),
    route("POST", `${t}/files/folder`, async (r): Promise<Api.Ok> => {
      const { path } = await r.json<Api.FileFolderInput>();
      await refused(() => files(r).mkdir(String(path ?? "")));
      return { ok: true };
    }),
    route("POST", `${t}/files/rename`, async (r): Promise<Api.Ok> => {
      const { from, to } = await r.json<Api.FileRenameInput>();
      const moved = await refused(() => files(r).rename(String(from ?? ""), String(to ?? "")));
      // Its links follow it: every thread that names it has the mentions rewritten (docs/workspace.md, "Renaming keeps links").
      const user = d.userFor(r), pool = poolOf(r);
      const here = r.params.threadId!;
      let relinked: Relinked[] = [];
      // The file has moved either way: a failed rewrite leaves the old links, and is logged without any path or text.
      try { relinked = owner(d, user, (o) => relinkFiles(s().workspace, o[pool], { userId: user.id, pool, threadId: threadOf(o, r).id }, moved.from, moved.to)); }
      catch (err) { console.error(`rewriting a renamed file's links failed (${(err as Error)?.name ?? "Error"})`); }
      for (const c of relinked) {
        // The panel notes the rename for its own thread; another thread that names the file is told in its own spelling.
        if (c.threadId !== here) s().workspace.settings(user.id).noteFiles(c.threadId, "renamed", [c.from, c.to]);
        const hosted = s().host.peek(user.id, pool, c.threadId);
        hosted?.reload();
        hosted?.publish({ type: "renamed" });
      }
      return { ok: true };
    }),
    route("POST", `${t}/files/delete`, async (r): Promise<Api.Ok> => {
      const { paths } = await r.json<Api.FilePathsInput>();
      if (!Array.isArray(paths)) throw new HttpError(400, "paths must be a list");
      await refused(() => files(r).remove(paths.map(String)));
      return { ok: true };
    }),
    route("POST", `${t}/files/copy`, async (r): Promise<Api.FileCopyResponse> => {
      const { paths, dir } = await r.json<Api.FileCopyInput>();
      if (!Array.isArray(paths) || !paths.length) throw new HttpError(400, "paths must be a list");
      return { paths: await refused(() => files(r).copy(paths.map(String), String(dir ?? ""))) };
    }),
    route("POST", `${t}/files/zip`, async (r) => {
      const { paths } = await r.json<Api.FilePathsInput>();
      if (!Array.isArray(paths) || !paths.length) throw new HttpError(400, "paths must be a list");
      const zip = await refused(() => files(r).zip(paths.map(String)));
      const name = paths.length === 1 ? (String(paths[0]).split("/").pop() || "files") : "files";
      r.res.writeHead(200, {
        "content-type": "application/zip", "cache-control": "no-store",
        "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(`${name}.zip`)}`,
        "content-security-policy": "default-src 'none'", "x-content-type-options": "nosniff",
        // The exact length, so the web's dialog shows how far it has got; the count for its words.
        "content-length": String(zip.bytes), "x-zip-files": String(zip.files),
      }),
      zip.stream.on("error", () => r.res.destroy());
      // Cancel or a closed tab stops the read in the sandbox too.
      r.res.on("close", () => { if (!r.res.writableFinished) zip.stream.destroy(); });
      zip.stream.pipe(r.res);
      return undefined;
    }),
    // --- Changes: the thread's branch against its base (docs/ux.md §6, "The changes a thread made") ---
    route("GET", `${t}/changes`, async (r): Promise<Api.ThreadChanges> => {
      const { target, thread, checkouts } = changesOf(r);
      const repositories: Api.RepositoryChangesInfo[] = [];
      for (const c of checkouts) {
        // A granted folder that isn't a repository, or a clone that isn't there yet, is left out.
        const pull = c.kind === "clone" ? s().forge.openPull(thread.userId, thread.pool, thread.threadId, c.name) : undefined;
        const changes = await repositoryChanges(target, c, pull && { branch: pull.branch, sha: pull.head, base: pull.baseSha }).catch((err) => { if (err instanceof ChangesUnavailable) return undefined; throw err; });
        if (!changes) continue;
        repositories.push({ ...changes, ...(pull ? { pull } : {}), ...(c.kind === "worktree" ? { worktree: true } : {}) });
      }
      return { repositories };
    }),
    route("GET", `${t}/changes/commit`, async (r): Promise<Api.CommitChanges> => {
      const { target, checkouts } = changesOf(r);
      const repo = checkoutIn(checkouts, r.query.get("repo"));
      return { files: await unavailable(() => commitFiles(target, repo, r.query.get("hash") ?? "")) };
    }),
    route("GET", `${t}/changes/file`, async (r): Promise<Api.FileSides> => {
      const { target, thread, checkouts } = changesOf(r);
      const repo = checkoutIn(checkouts, r.query.get("repo"));
      const checkout = checkouts.find((c) => c.path === repo)!;
      const pull = checkout.kind === "clone" ? s().forge.openPull(thread.userId, thread.pool, thread.threadId, checkout.name) : undefined;
      return unavailable(() => fileSides(target, repo, r.query.get("path") ?? "", r.query.get("old") || undefined, r.query.get("commit") || "all", pull && { branch: pull.branch, sha: pull.head, base: pull.baseSha }));
    }),
    route("GET", `${t}/changes/files`, async (r): Promise<Api.FileSidesList> => {
      const { target, thread, checkouts } = changesOf(r);
      const repo = checkoutIn(checkouts, r.query.get("repo"));
      const checkout = checkouts.find((c) => c.path === repo)!;
      const pull = checkout.kind === "clone" ? s().forge.openPull(thread.userId, thread.pool, thread.threadId, checkout.name) : undefined;
      let files: FileRead[];
      try { files = JSON.parse(r.query.get("files") ?? "[]") as FileRead[]; } catch { throw new HttpError(400, "files must be a JSON list of paths"); }
      if (!Array.isArray(files) || !files.length || files.length > FILE_BATCH_MAX || files.some((f) => !f || typeof f.path !== "string" || (f.oldPath !== undefined && typeof f.oldPath !== "string"))) {
        throw new HttpError(400, `files must be a list of 1 to ${FILE_BATCH_MAX} paths with an optional oldPath`);
      }
      return unavailable(() => fileSidesMany(target, repo, files, r.query.get("commit") || "all", pull && { branch: pull.branch, sha: pull.head, base: pull.baseSha })).then((sides) => ({ sides }));
    }),
    // --- Speech: Dictation and Read aloud ---
    route("GET", `${u}/speech`, (r): Api.Speech => {
      const user = d.userFor(r);
      return speechState(s().models, s().models.callContext(user.id, checkPool(r.query.get("pool") ?? "general"), ""));
    }),
    route("POST", `${u}/transcribe`, async (r): Promise<Api.Transcription> => {
      const user = d.userFor(r);
      const pool = checkPool(r.query.get("pool") ?? "general");
      // Before a thread exists: the user's defaults for a new thread in this pool.
      const ctx = s().models.callContext(user.id, pool, "");
      return transcribeClip(s().models, ctx, pool, "", await readClip(r), r.query.get("language"), stopOnClose(r));
    }),
    route("POST", `${t}/transcribe`, async (r): Promise<Api.Transcription> => {
      const user = d.userFor(r);
      const pool = poolOf(r);
      const thread = owner(d, user, (o) => threadOf(o, r));
      const ctx = s().models.callContext(user.id, pool, thread.id);
      return transcribeClip(s().models, ctx, pool, thread.id, await readClip(r), r.query.get("language"), stopOnClose(r));
    }),
    route("GET", `${t}/messages/:n/speech`, async (r) => {
      const user = d.userFor(r);
      const pool = poolOf(r);
      let source: SpeechSource;
      const thread = owner(d, user, (o) => threadOf(o, r));
      const live = r.params.n === "live" ? s().host.peek(user.id, pool, thread.id)?.following() : undefined;
      if (live) {
        let read = "";
        let at = "";
        // Made speakable as it grows, with its tone notes' marks; the text and the notes stay in memory only.
        source = {
          text: () => {
            const raw = live.text();
            const notes = live.tones();
            if (`${raw.length}:${notes.length}` !== at) {
              at = `${raw.length}:${notes.length}`;
              // Titles need the pool open; most of a reply has no mention, so only then.
              const parts = [{ type: "text" as const, text: raw }];
              read = /\[(?:\w+\/)?[te]:/.test(raw) ? owner(d, user, (o) => messageText(parts, titlesIn(o, pool), notes)) : messageText(parts, undefined, notes);
            }
            return read;
          },
          tones: live.tones, done: live.done, more: live.more,
        };
      } else {
        // Live with nothing being written (the agent finished as it was pressed) reads the agent's last message.
        const n = r.params.n === "live" ? undefined : entryN(r);
        const { text, notes } = owner(d, user, (o) => {
          const message = n === undefined
            ? toMessages(thread.id, pool, o[pool].entryPage(thread.id, { limit: 20 }).entries).findLast((m) => m.role === "assistant")
            : toMessages(thread.id, pool, o[pool].entryPage(thread.id, { before: n + 1, limit: 1 }).entries.filter((e) => e.n === n))[0];
          if (!message) throw new HttpError(404, n === undefined ? `${d.name()} hasn't written a message here` : "no such message");
          if (message.role !== "assistant") throw new HttpError(400, `only ${d.name()}'s messages are read aloud`);
          // The agent's tone notes, kept apart from the message: Read aloud is the only reader (docs/memory.md, "Tone notes are not memory").
          const notes = o[pool].tones(thread.id, message.n);
          return { text: messageText(message.parts, titlesIn(o, pool), notes), notes };
        });
        source = storedSource(text, notes);
      }
      const allowed = () => !!d.sessions.users(r.cookie)?.has(user.id) && d.keyring.hasUserKey(user.id);
      await readAloud({ models: s().models, ctx: s().models.callContext(user.id, pool, thread.id), pool, threadId: thread.id, source, res: r.res, allowed });
      return undefined;
    }),
    route("GET", `${t}/events`, (r) => {
      const user = d.userFor(r);
      const thread = owner(d, user, (o) => threadOf(o, r));
      const hosted = s().host.get(user.id, poolOf(r), thread.id);
      const { res } = r;
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store",
        "content-security-policy": "default-src 'none'", "x-content-type-options": "nosniff",
      });
      res.write("retry: 3000\n\n");
      // Logout and Lock end live streams: the session is checked with every event and every few seconds.
      const allowed = () => !!d.sessions.users(r.cookie)?.has(user.id) && d.keyring.hasUserKey(user.id);
      const stop = hosted.subscribe((id, event) => {
        if (!allowed()) return void res.end();
        res.write(`id: ${id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        if (event.type === "reset" && hosted.closed) res.end(); // Lock or shutdown: the stream is over
      }, r.req.headers["last-event-id"] as string | undefined);
      let ticks = 0;
      const check = setInterval(() => {
        if (!allowed()) return void res.end();
        if (++ticks % 10 === 0) res.write(": keep-alive\n\n");
      }, 2_500);
      res.on("close", () => { clearInterval(check); stop(); });
      return undefined;
    }),

    // --- Sleep: runs, items, /sleep ---
    route("GET", `${u}/sleep`, (r) => sleepOverview(d, d.userFor(r))),
    route("PATCH", `${u}/sleep/:pool`, async (r) => {
      const user = d.userFor(r), pool = poolOf(r);
      const c = await r.json<Api.SleepPoolChange>();
      try {
        if (c.mode !== undefined) s().sleep.setMode(user.id, pool, c.mode);
        // A time equal to the server's is cleared, so the pool follows it if the administrator changes it later.
        if (c.time !== undefined) s().sleep.setTime(user.id, pool, c.time === d.sleepTime() ? null : c.time);
        if (c.fallback !== undefined) s().sleep.setFallback(user.id, pool, c.fallback);
      } catch (err) { throw new HttpError(400, (err as Error).message); }
      return sleepOverview(d, user);
    }),
    route("GET", `${u}/sleep/history`, (r): Api.HistoryPage<Api.SleepRunInfo> => {
      const user = d.userFor(r), opts = historyQuery(r.query);
      const pools = shownPools(display(d, user.id));
      // Each pool uses SQL search/count. Only metadata is merged, never run text.
      const pages = pools.map((pool) => {
        const view = s().memory.openThreadView(user.id, pool);
        try {
          const page = view.own.sleepRunHistory({ ...opts, offset: 0, limit: Math.min(Number.MAX_SAFE_INTEGER, opts.offset + opts.limit) });
          return { total: page.total, entries: page.entries.map((x) => sleepRunInfo(pool, x)) };
        } finally { view.close(); }
      });
      return { total: pages.reduce((n, p) => n + p.total, 0), entries: pages.flatMap((p) => p.entries)
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id) || a.pool.localeCompare(b.pool)).slice(opts.offset, opts.offset + opts.limit) };
    }),
    route("GET", `${u}/events`, (r) => {
      const user = d.userFor(r);
      const { res } = r;
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
      res.write("retry: 3000\n\n");
      const allowed = () => !!d.sessions.users(r.cookie)?.has(user.id) && d.keyring.hasUserKey(user.id);
      let n = 0;
      const send = (event: Api.UserEvent) => {
        if (!allowed()) return void res.end();
        res.write(`id: ${++n}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      };
      const unsubscribe = d.userEvents.subscribe(user.id, send);
      send({ type: "hello" });
      const check = setInterval(() => { if (!allowed()) res.end(); else res.write(": keep-alive\n\n"); }, 25_000);
      res.on("close", () => { clearInterval(check); unsubscribe(); });
      return undefined;
    }),
    route("GET", `${u}/sleep/events`, (r) => {
      const user = d.userFor(r);
      const { res } = r;
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
      res.write("retry: 3000\n\n");
      const allowed = () => !!d.sessions.users(r.cookie)?.has(user.id) && d.keyring.hasUserKey(user.id);
      let n = 0;
      const listener = (e: { userId: string } & Api.SleepEvent) => {
        if (e.userId !== user.id) return;
        if (!allowed()) return void res.end();
        const { userId: _u, ...event } = e;
        res.write(`id: ${++n}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      };
      s().sleep.events.on("event", listener);
      const check = setInterval(() => { if (!allowed()) res.end(); else res.write(": keep-alive\n\n"); }, 25_000);
      res.on("close", () => { clearInterval(check); s().sleep.events.off("event", listener); });
      return undefined;
    }),
    route("GET", `${u}/sleep/:pool/runs/:runId`, (r) => owner(d, d.userFor(r), (o) => sleepRunDetail(d, o, poolOf(r), r.params.runId!))),
    route("POST", `${u}/sleep/:pool`, async (r) => {
      const user = d.userFor(r);
      const { confirm } = await r.json<Api.SleepRequest>();
      return startSleep(d, user, poolOf(r), confirm === true);
    }),
    route("POST", `${u}/sleep/:pool/items/:itemId/chat`, async (r) => {
      const user = d.userFor(r);
      d.refuseWhileDraining();
      const pool = poolOf(r);
      const found = owner(d, user, (o) => {
        const item = o[pool].getItem(r.params.itemId!);
        if (!item || item.dismissed) throw new HttpError(404, "no such item");
        if (item.thread) {
          const existing = o[pool].getThread(item.thread);
          if (!existing) throw new HttpError(409, "the chat started from this item is gone");
          return { existing };
        }
        // A project's question is talked over in its project, while the project is there.
        return { item, project: item.project && o[pool].getThread(item.project)?.project ? item.project : undefined };
      });
      const made = found.existing ? undefined : found.project ? await s().children.routineThread(user.id, pool, found.project) : undefined;
      const thread = found.existing ?? owner(d, user, (o) => {
        const th = made ? o[pool].getThread(made)! : o[pool].createThread({ interface: "web" });
        if (!made) s().workspace.settings(user.id).startThread(th.id, pool);
        o[pool].startItem(found.item!.id, th.id);
        return th;
      });
      // The agent speaks first, with the item in its context (and in no other thread's).
      // It has answered when an assistant entry with text is stored (an aborted, empty one doesn't count).
      const replied = owner(d, user, (o) => !!o[pool].lastEntry(thread.id, ["assistant"])?.text?.trim());
      if (!replied && !s().host.busy(user.id, pool, thread.id)) {
        await s().host.get(user.id, pool, thread.id).send(OPENING, { generated: true });
      }
      return owner(d, user, (o) => summary(d, user, pool, o[pool], o[pool].getThread(thread.id)!, []));
    }),
    route("PUT", `${u}/sleep/:pool/focus`, async (r) => {
      const user = d.userFor(r);
      const { text } = await r.json<Api.SleepFocusChange>();
      if (typeof text !== "string") throw new HttpError(400, "the line for tonight is text");
      owner(d, user, (o) => {
        try { o[poolOf(r)].setSleepFocus(text, `user:${user.id}`); } catch (err) { throw new HttpError(400, (err as Error).message); }
      });
      return sleepOverview(d, user);
    }),
    route("POST", `${u}/sleep/:pool/runs/:runId/undo`, (r) => {
      const user = d.userFor(r);
      if (s().sleep.working().includes(user.id)) throw new HttpError(409, "Sleep is running. Undo after it ends.");
      return owner(d, user, (o) => {
        try { o[poolOf(r)].undoSleepRun(r.params.runId!, `user:${user.id}`); } catch (err) { throw new HttpError(409, (err as Error).message); }
        return sleepRunDetail(d, o, poolOf(r), r.params.runId!);
      });
    }),
    route("DELETE", `${u}/sleep/:pool/items/:itemId`, (r) => {
      owner(d, d.userFor(r), (o) => o[poolOf(r)].dismissItem(r.params.itemId!));
      return { ok: true };
    }),

    // --- Memory browser, through the owner view ---
    route("GET", `${u}/memory`, (r) => {
      const user = d.userFor(r);
      const show = display(d, user.id);
      // One scope's counts: a pool outside projects, or one of its projects.
      const scope = r.query.get("pool") ? { pool: checkPool(r.query.get("pool")), areas: [r.query.get("project") || null] } : undefined;
      if (scope && !shownPools(show).includes(scope.pool)) throw new HttpError(404, "no such memory");
      return owner(d, user, (o): Api.MemoryOverview => {
        let pages = 0, lines = 0, slept: string | undefined;
        const embedded: Api.MemoryOverview["embedded"] = [];
        for (const pool of shownPools(show)) {
          if (!scope || scope.pool === pool) {
            const c = o[pool].counts(scope?.areas);
            pages += c.pages; lines += c.lines;
          }
          const last = o[pool].listSleepRuns(10).find((run) => run.finishedAt && run.status !== "skipped")?.finishedAt;
          if (last && (!slept || last > slept)) slept = last;
          // Counts only, never text; the model as the embedder resolves it (Private: a local one).
          const embedding = d.services!.models.embeddingModel({ userId: user.id, pool, localOnly: pool === "private" });
          const model = embedding?.model;
          const v = o[pool].vectorCount(model ?? "");
          const reranker = d.services!.models.rerankModel({ userId: user.id, pool, localOnly: pool === "private" });
          embedded.push({ pool, ...(model ? { model: embedding?.displayName ?? model } : {}), done: model ? v.done : 0, total: v.done + v.left, ...(model && v.refused ? { refused: v.refused } : {}), ...(reranker ? { reranker } : {}) });
        }
        return { pages, lines, caps: { ...MEMORY_CAPS }, ...(slept ? { slept } : {}), embedded };
      });
    }),
    route("GET", `${u}/memory/projects`, (r): Api.MemoryProject[] => {
      const user = d.userFor(r);
      const show = display(d, user.id);
      const q = r.query.get("q")?.trim();
      return owner(d, user, (o) => shownPools(show).flatMap((pool) => {
        const grouped = new Map<string, Api.MemoryProject>();
        for (const { project, name, createdAt, page, match } of o[pool].projectPages(show.showHidden, q)) {
          let entry = grouped.get(project);
          if (!entry) {
            const main = { id: `p:${projectSlug(project)}`, title: name, summary: "", lines: 0, updatedAt: createdAt, unsaved: true as const };
            entry = { pool, project, name, main, pages: [], lines: 0, updatedAt: page?.updatedAt ?? createdAt, ...(match ? { match } : {}) };
            grouped.set(project, entry);
          }
          if (!page) continue;
          if (page.id === entry.main.id) entry.main = page;
          else entry.pages.push(page);
          entry.lines += page.lines;
        }
        return [...grouped.values()];
      }));
    }),
    route("GET", `${u}/memory/search`, (r) => {
      const user = d.userFor(r);
      const q = r.query.get("q")?.trim() ?? "";
      const show = r.query.get("all") === "1" ? DISPLAY_DEFAULTS_ALL : display(d, user.id);
      const pools = (r.query.get("pool") ? [checkPool(r.query.get("pool"))] : (["general", "private"] as const))
        .filter((p) => (p === "general" ? show.showGeneral : show.showPrivate));
      const kinds = r.query.get("kinds")?.split(",").filter(Boolean) as Hit["kind"][] | undefined;
      const origin = (r.query.get("origin") ?? undefined) as Api.Origin | undefined;
      const before = r.query.get("before") || undefined;
      const after = r.query.get("after") || undefined;
      const limit = Math.min(100, Number(r.query.get("limit") ?? 30) || 30);
      const offset = Math.max(0, Number(r.query.get("offset") ?? 0) || 0);
      const sortWord = r.query.get("sort") || "changed";
      if (!(MEMORY_SORTS as readonly string[]).includes(sortWord)) throw new HttpError(400, `sort is one of ${MEMORY_SORTS.join(", ")}`);
      const layerWord = !q && kinds?.length === 1 ? kinds[0] : undefined;
      // Only pages have titles: another layer ordered by title reads as last changed.
      const sort = (sortWord === "title" && layerWord !== "page" ? "changed" : sortWord) as MemorySort;
      const layer = !q && kinds?.length === 1 && ["page", "wake", "journal", "entry"].includes(kinds[0]!) ? kinds[0] as "page" | "wake" | "journal" | "entry" : undefined;
      const toHit = (pool: Pool, h: Hit, item: Item | undefined): Api.MemoryHit => ({
        pool, id: h.id, kind: h.kind, snippet: h.snippet, score: h.score, ...(h.origin ? { origin: h.origin } : {}),
        // A line is shown under its page's title.
        ...(h.page ? { page: h.page } : {}), ...(h.title ?? item?.title ? { title: h.title ?? item!.title } : {}), ...(item ? { updatedAt: item.updatedAt } : {}),
      });
      const listed = (pool: Pool, i: Item): Api.MemoryHit => ({ ...toHit(pool, { id: i.id, kind: i.kind, snippet: i.kind === "page" ? i.summary || firstLine(i.text) : firstLine(i.text), score: 0, origin: i.origin, author: i.author }, i), createdAt: i.createdAt, ...(alwaysRead(i) ? { always: true as const } : {}) });
      // `project=` (empty) is outside projects; a project's ID, that project; absent, every page.
      const areas = r.query.has("project") ? [r.query.get("project") || null] : undefined;
      return owner(d, user, (o) => {
        // One layer in another order: each pool's first offset + limit, merged in the same order, then the page.
        if (layer && layer !== "entry" && (sort !== "changed" || offset)) {
          const uses = sort === "used" ? useCounts(o, pools) : undefined;
          const items = pools.flatMap((pool) => o[pool].listMemories(layer, { limit: offset + limit, sort, ...(uses ? { uses: uses[pool] } : {}), origin, ...(areas ? { areas } : {}) }).map((i) => ({ pool, i })));
          const key = ({ pool, i }: { pool: Pool; i: Item }) => ({ changed: i.updatedAt, added: i.createdAt, oldest: i.createdAt, used: uses?.[pool][i.id] ?? 0, title: (i.title ?? "").toLowerCase() })[sort];
          const desc = sort === "changed" || sort === "added" || sort === "used";
          items.sort((a, b) => {
            const x = key(a), y = key(b);
            const c = x < y ? -1 : x > y ? 1 : 0;
            return (desc ? -c : c) || (sort === "used" ? b.i.updatedAt.localeCompare(a.i.updatedAt) : 0);
          });
          return items.slice(offset, offset + limit).map(({ pool, i }) => listed(pool, i));
        }
        const hits = pools.flatMap((pool): Api.MemoryHit[] => {
          const store = o[pool];
          // The Recent layer: logged messages sleep hasn't covered yet, the browser's short-term memory.
          if (layer === "entry") return store.recentEntries({ limit, before, after, oldest: sort === "oldest" }).map((i) => listed(pool, i));
          if (layer) return store.listMemories(layer, { limit, before, origin, ...(areas ? { areas } : {}) }).map((i) => listed(pool, i));
          if (!q) return store.userIntroduced().map((id) => store.get(id)).filter((x): x is Item => !!x).map((i) => listed(pool, i));
          // The owner reads every area of the pool: lines and messages, by words.
          return store.search(q, { kinds, limit: limit * 2 })
            .filter((h) => !origin || h.origin === origin)
            .map((h) => toHit(pool, h, h.kind === "line" ? store.get(h.id) : undefined));
        });
        if (q) hits.sort((a, b) => b.score - a.score);
        else if (layer === "entry" && sort === "oldest") hits.sort((a, b) => (a.updatedAt ?? "").localeCompare(b.updatedAt ?? ""));
        else hits.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
        return hits.slice(0, limit);
      });
    }),
    route("GET", `${u}/memory/find`, async (r): Promise<Api.MemoryFind> => {
      const user = d.userFor(r);
      const q = r.query.get("q")?.trim() ?? "";
      const pool = checkPool(r.query.get("pool"));
      if (!shownPools(display(d, user.id)).includes(pool)) throw new HttpError(404, "no such memory");
      if (!q) return { lines: [], threads: [], wordsOnly: false };
      const areas = [r.query.get("project") || null];
      // By meaning too, when the pool's Embeddings model answers in a few seconds; Private's is a local one.
      let vector: { model: string; values: Float32Array } | undefined;
      try {
        const { model, vectors } = await d.services!.models.embed({ userId: user.id, pool, localOnly: pool === "private" }, [q], { query: true, timeoutMs: 8_000 });
        if (vectors[0]) vector = { model, values: vectors[0] };
      } catch { /* searched by words only, and the page says so */ }
      return owner(d, user, (o) => {
        const store = o[pool];
        const hits = store.search(q, { kinds: ["line", "entry"], areas, limit: 40, ...(vector ? { vector } : {}) });
        const hit = (h: Hit): Api.MemoryHit => {
          const thread = h.kind === "entry" ? store.getThread(h.id.slice(2, h.id.lastIndexOf("#"))) : undefined;
          const title = h.kind === "line" ? h.title : thread?.title;
          return { pool, id: h.id, kind: h.kind, snippet: h.snippet, score: h.score, ...(h.origin ? { origin: h.origin } : {}), ...(h.page ? { page: h.page } : {}), ...(title ? { title } : {}), ...(h.at ? { updatedAt: h.at } : {}) };
        };
        return { lines: hits.filter((h) => h.kind === "line").map(hit), threads: hits.filter((h) => h.kind === "entry").map(hit), wordsOnly: !vector };
      });
    }),
    route("GET", `${u}/memory/:pool/marked`, (r): Api.MemoryMarked[] => {
      const user = d.userFor(r), pool = poolOf(r);
      if (!shownPools(display(d, user.id)).includes(pool)) throw new HttpError(404, "no such memory");
      const ids = (r.query.get("ids") ?? "").split(",").map((x) => x.trim()).filter(Boolean).slice(0, 50);
      return owner(d, user, (o) => ids.flatMap((id): Api.MemoryMarked[] => {
        const store = o[pool], kind = kindOf(id);
        if (kind === "line") {
          const line = store.get(id), page = line?.page ? store.get(line.page) : undefined;
          return line && page ? [{ id, kind, page: page.id, title: page.title ?? "", text: line.text }] : [];
        }
        if (kind === "page") {
          const page = store.get(id);
          return page ? [{ id, kind, title: page.title ?? "", text: page.summary ?? "" }] : [];
        }
        if (kind === "entry") {
          const entry = store.get(id), thread = store.getThread(id.slice(2, id.lastIndexOf("#")));
          return entry && thread ? [{ id, kind, title: thread.title ?? "", text: firstLine(entry.text) }] : [];
        }
        if (id.startsWith("t:")) {
          const thread = store.getThread(id.slice(2));
          return thread ? [{ id, kind: "thread", title: thread.title ?? "", text: "" }] : [];
        }
        return [];
      }));
    }),
    route("POST", `${u}/memory/:pool/:id/lines`, async (r) => {
      const user = d.userFor(r);
      const { text } = await r.json<Api.NewLine>();
      if (typeof text !== "string") throw new HttpError(400, "text is the line's words");
      return owner(d, user, (o) => {
        const store = o[poolOf(r)], id = r.params.id!;
        if (kindOf(id) !== "page" || !store.get(id, { raw: true })) throw new HttpError(404, "no such memory");
        // A cap passed is said in the store's own words.
        try { store.addLine(id, text, { author: author(user) }); } catch (err) { throw new HttpError(409, (err as Error).message); }
        return memoryDetail(d, o, poolOf(r), id);
      });
    }),
    route("POST", `${u}/memory/:pool/pages`, async (r) => {
      const user = d.userFor(r);
      const p = await r.json<Api.NewPage>();
      return owner(d, user, (o) => {
        const store = o[poolOf(r)];
        try {
          const id = store.atomic(() => {
            const page = store.createPage({ title: String(p.title ?? ""), summary: String(p.summary ?? ""), ...(p.slug ? { slug: String(p.slug) } : {}), ...(p.project ? { project: String(p.project) } : {}) }, author(user));
            if (String(p.text ?? "").trim()) store.edit(page, { text: String(p.text) }, author(user));
            return page;
          });
          return memoryDetail(d, o, poolOf(r), id);
        } catch (err) {
          if (err instanceof HttpError) throw err;
          // A taken slug, or a cap: said in the store's own words.
          throw new HttpError(409, (err as Error).message);
        }
      });
    }),
    // Export and import (docs/memory.md): Markdown built in memory and sent to the browser, never written here.
    route("POST", `${u}/memory/export`, async (r): Promise<Api.MemoryExport> => {
      const user = d.userFor(r);
      const body = await r.json<Api.MemoryExportRequest>();
      const shown = shownPools(display(d, user.id));
      // Picked pages and lines, as Markdown for the terminal (`lyrica mem export`).
      if (!Array.isArray(body?.items) || !body.items.length) throw new HttpError(400, "items lists the pages and lines to export");
      const items = body.items.map((i) => ({ pool: checkPool(i?.pool), id: String(i?.id ?? "") }));
      if (items.some((i) => !shown.includes(i.pool))) throw new HttpError(404, "no such memory");
      return owner(d, user, (o) => exportMemories(o, items));
    }),
    // The Memory page's Export…: a pool's pages outside projects as a Lyrica file of pages only, saved as it arrives.
    route("GET", `${u}/memory/export/lyrica`, (r) => {
      const user = d.userFor(r);
      const pool = checkPool(r.query.get("pool"));
      if (!shownPools(display(d, user.id)).includes(pool)) throw new HttpError(404, "no such memory");
      const file = memoryLyricaFile(d, user, pool);
      r.res.writeHead(200, {
        "content-type": "application/gzip", "cache-control": "no-store", "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
        "content-security-policy": "default-src 'none'", "x-content-type-options": "nosniff",
      });
      file.stream.on("error", () => r.res.destroy());
      r.res.on("close", () => { if (!r.res.writableFinished) file.stream.destroy(); });
      file.stream.pipe(r.res);
      return undefined;
    }),
    route("POST", `${u}/memory/import`, async (r): Promise<Api.MemoryImportResult> => {
      const user = d.userFor(r);
      d.refuseWhileDraining();
      const pool = r.query.get("pool") ? checkPool(r.query.get("pool")) : undefined;
      return importMemoryFile(d, user, r.req, { ...(pool ? { pool } : {}) });
    }),
    route("POST", `${u}/memory/:pool/forget`, async (r) => {
      const user = d.userFor(r);
      const { ids } = await r.json<Api.ForgetTopic>();
      if (!Array.isArray(ids)) throw new Error("ids is a list of memory IDs");
      owner(d, user, (o) => o[poolOf(r)].deleteMany(ids.map(String), author(user)));
      return { ok: true };
    }),
    route("GET", `${u}/memory/journal/history`, (r): Api.HistoryPage<Api.MemoryHit> => {
      const user = d.userFor(r), opts = historyQuery(r.query);
      const pools = shownPools(display(d, user.id)).filter((p) => !r.query.get("pool") || p === checkPool(r.query.get("pool")));
      return owner(d, user, (o) => {
        const pages = pools.map((pool) => {
          const page = o[pool].journalHistory({ ...opts, offset: 0, limit: Math.min(Number.MAX_SAFE_INTEGER, opts.offset + opts.limit) });
          return { total: page.total, entries: page.entries.map((item): Api.MemoryHit => ({ pool, id: item.id, kind: "journal", snippet: firstLine(item.text), score: 0, origin: "sleep", updatedAt: item.updatedAt })) };
        });
        return { total: pages.reduce((n, page) => n + page.total, 0), entries: pages.flatMap((page) => page.entries)
          .sort((a, b) => b.updatedAt!.localeCompare(a.updatedAt!) || b.id.localeCompare(a.id) || a.pool.localeCompare(b.pool)).slice(opts.offset, opts.offset + opts.limit) };
      });
    }),
    route("GET", `${u}/memory/:pool/:id/history`, (r): Api.MemoryHistory => {
      const user = d.userFor(r), pool = poolOf(r), id = r.params.id!, show = display(d, user.id);
      if (!shownPools(show).includes(pool)) throw new HttpError(404, "no such memory");
      const opts = historyQuery(r.query);
      return owner(d, user, (o) => {
        const detail = memoryDetail(d, o, pool, id, show);
        const page = o[pool].revisionHistory(id, opts);
        // Older citations need the same pool/display restrictions as the current text; a line's version names its thread.
        for (const revision of page.entries) for (const ref of [...citationsIn(revision.body.text, pool), ...(revision.body.thread ? [`t:${revision.body.thread}`] : [])]) {
          const link = linkFor(o, pool, ref, show);
          if (link) detail.links[ref] = link;
        }
        return { ...page, detail };
      });
    }),
    route("GET", `${u}/memory/:pool/:id`, (r) => { const user = d.userFor(r); return owner(d, user, (o) => memoryDetail(d, o, poolOf(r), r.params.id!, display(d, user.id))); }),
    route("PATCH", `${u}/memory/:pool/:id`, async (r) => {
      const user = d.userFor(r);
      const change = pick(await r.json<Api.MemoryEdit>(), ["text", "title", "summary"]);
      return owner(d, user, (o) => {
        // A refusal (a cap, with what to merge or shorten) is said in the store's own words.
        try { o[poolOf(r)].edit(memoryId(o, r), change, author(user)); } catch (err) { if (err instanceof HttpError) throw err; throw new HttpError(409, (err as Error).message); }
        return memoryDetail(d, o, poolOf(r), r.params.id!);
      });
    }),
    route("POST", `${u}/memory/:pool/:id/restore`, async (r) => {
      const user = d.userFor(r);
      const { revision } = await r.json<Api.MemoryRestore>();
      return owner(d, user, (o) => {
        o[poolOf(r)].restore(memoryId(o, r), Number(revision), author(user));
        return memoryDetail(d, o, poolOf(r), r.params.id!);
      });
    }),
    route("DELETE", `${u}/memory/:pool/:id`, (r) => {
      const user = d.userFor(r);
      owner(d, user, (o) => o[poolOf(r)].delete(memoryId(o, r), author(user)));
      return { ok: true };
    }),

    // --- Administrators ---
    route("GET", `${u}/admin/status`, (r): Api.AdminStatus => {
      const user = d.adminFor(r), pools = shownPools(display(d, user.id));
      // SQLite LIMIT -1 reads every retained row, not a recent-calls preview.
      const calls = s().models.callHistory(user.id, { limit: -1, offset: 0, q: "", pools }).entries;
      const now = Date.now();
      return { ...adminStatus(d), modelFacts: modelFacts(calls, pools, now, s().models.statsSince(user.id), factsWindow(now, r.query.get("from"), r.query.get("to"))) };
    }),
    route("GET", `${u}/admin/memory-use`, (r): Api.AdminMemoryUse => {
      const user = d.adminFor(r), days = r.query.get("days") === "7" ? 7 : 30;
      return owner(d, user, (o) => memoryUse(o, shownPools(display(d, user.id)), days));
    }),
    route("POST", `${u}/admin/status/reset`, (r): Api.AdminStatusReset => {
      const user = d.adminFor(r);
      return { since: s().models.resetStats(user.id) };
    }),
    route("GET", `${u}/admin/updates`, (r) => { d.adminFor(r); return updates(d); }),
    route("POST", `${u}/admin/updates`, async (r) => {
      d.adminFor(r);
      const body = (await r.json<Partial<{ tag: unknown; commit: unknown }> | null>()) ?? {};
      writeRequest(d.updatePaths, body.commit !== undefined && body.tag === undefined
        ? { action: "update", commit: String(body.commit) }
        : { action: "update", tag: String(body.tag ?? "") });
      return updates(d);
    }),
    route("POST", `${u}/admin/updates/rollback`, async (r) => {
      d.adminFor(r);
      const { commit } = await r.json<Api.RollbackRequest>();
      writeRequest(d.updatePaths, { action: "rollback", commit: String(commit ?? "") });
      return updates(d);
    }),
    route("POST", `${u}/admin/updates/check`, (r) => {
      d.adminFor(r);
      writeRequest(d.updatePaths, { action: "check" });
      return updates(d);
    }),
    route("PUT", `${u}/admin/passphrase`, async (r) => {
      d.adminFor(r);
      const { save, passphrase } = await r.json<Api.PassphraseChange>();
      // Saving checks the passphrase first: guesses count on the limiter, as a change's do.
      if (save) await limited(d, [`passphrase:${r.ip}`], () => d.keyring.saveSelfPassphrase(String(passphrase ?? "")), "wrong passphrase");
      else await d.keyring.forgetSelfPassphrase();
      return adminStatus(d);
    }),
    route("POST", `${u}/admin/passphrase/change`, async (r) => {
      d.adminFor(r);
      const { current, next } = await r.json<Api.PassphraseRotate>();
      // Guesses at the current passphrase count on the limiter, like a login.
      const done = await limited(d, [`passphrase:${r.ip}`], () => d.keyring.changeSelfPassphrase(String(current ?? ""), String(next ?? "")), "That isn't the current passphrase.", 403);
      return { ...adminStatus(d), ...(done.savedCopyRemoved ? { note: "Changed. The saved copy couldn't be updated and was removed; save it again." } : {}) };
    }),
    route("GET", `${u}/admin/users`, (r) => s().users.listUsers(d.adminFor(r)).map(card)),
    route("POST", `${u}/admin/users`, async (r) => {
      d.adminFor(r);
      const n = await r.json<Api.NewUser>();
      const created = await s().users.createUser(String(n.login ?? ""), String(n.password ?? ""),
        { displayName: String(n.displayName ?? ""), pronouns: n.pronouns ?? PRONOUN_PRESETS.they }, { admin: !!n.admin });
      return card(created);
    }),
    route("PUT", `${u}/admin/users/:targetId/admin`, async (r) => {
      const actor = d.adminFor(r);
      const { admin } = await r.json<Api.AdminFlag>();
      s().users.setAdmin(actor, target(d, r), !!admin);
      return card(target(d, r));
    }),
    route("PUT", `${u}/admin/users/:targetId/password`, async (r) => {
      const actor = d.adminFor(r);
      const { password, yourPassword } = await r.json<Api.AdminPassword>();
      const t = target(d, r);
      // An open session isn't enough: the administrator's own password is checked, and guesses count on the limiter.
      const keys = [`login:${actor.login.toLowerCase()}`, `ip:${r.ip}`];
      await limited(d, keys, () => s().users.setPassword(actor, String(yourPassword ?? ""), t, String(password ?? "")), "that isn't your password");
      // The old password's sessions end: the user logs in again with the new one.
      await d.lockUser(t.id);
      return { ok: true };
    }),
    // Wipe my memory (Settings → Reset): the user's own threads and memories, with their own password.
    route("GET", `${u}/me/wipe`, (r): Api.WipeResult => {
      const user = d.userFor(r);
      return { wiped: false, busy: wipeBusy(d, d.busy().filter((b) => b.userId === user.id)) };
    }),
    route("POST", `${u}/me/wipe`, async (r): Promise<Api.WipeResult> => {
      const user = d.userFor(r);
      const { password, understood, keepSkills } = await r.json<Api.WipeRequest>();
      if (understood !== true) throw new HttpError(400, "tick the box first");
      const keys = [`login:${user.login.toLowerCase()}`, `ip:${r.ip}`];
      await limited(d, keys, async () => { if (!(await s().users.checkPassword(user, String(password ?? "")))) throw new AuthError(); }, "that isn't your password");
      const done = await d.wipeMemory(user.id, keepSkills === true);
      return { wiped: done.wiped, busy: wipeBusy(d, done.busy) };
    }),
    route("GET", `${u}/admin/wipe`, (r): Api.WipeResult => { d.adminFor(r); return { wiped: false, busy: wipeBusy(d, d.busy()) }; }),
    route("POST", `${u}/admin/wipe`, async (r): Promise<Api.WipeResult> => {
      const actor = d.adminFor(r);
      const { password, understood, keepSkills } = await r.json<Api.WipeRequest>();
      if (understood !== true) throw new HttpError(400, "tick the box first");
      // An open session isn't enough: the administrator's own password is checked, and guesses count on the limiter.
      const keys = [`login:${actor.login.toLowerCase()}`, `ip:${r.ip}`];
      await limited(d, keys, async () => { if (!(await s().users.checkPassword(actor, String(password ?? "")))) throw new AuthError(); }, "that isn't your password");
      const done = await d.wipeMemory(undefined, keepSkills === true);
      return { wiped: done.wiped, busy: wipeBusy(d, done.busy) };
    }),
    // Delete user (Administration → Users): another user, with the administrator's own password.
    route("GET", `${u}/admin/users/:targetId/delete`, (r): Api.DeleteUserResult => {
      d.adminFor(r);
      const t = target(d, r);
      return { deleted: false, busy: wipeBusy(d, d.busy().filter((b) => b.userId === t.id)) };
    }),
    route("POST", `${u}/admin/users/:targetId/delete`, async (r): Promise<Api.DeleteUserResult> => {
      const actor = d.adminFor(r);
      const t = target(d, r);
      const { password, understood } = await r.json<Api.DeleteUserRequest>();
      if (understood !== true) throw new HttpError(400, "tick the box first");
      s().users.checkDelete(actor, t);
      // An open session isn't enough: the administrator's own password is checked, and guesses count on the limiter.
      const keys = [`login:${actor.login.toLowerCase()}`, `ip:${r.ip}`];
      await limited(d, keys, async () => { if (!(await s().users.checkPassword(actor, String(password ?? "")))) throw new AuthError(); }, "that isn't your password");
      const done = await d.deleteUser(actor, t);
      return { deleted: done.deleted, busy: wipeBusy(d, done.busy) };
    }),
    route("PATCH", `${u}/admin/users/:targetId/profile`, async (r) => {
      const actor = d.adminFor(r);
      s().users.updateProfile(actor, target(d, r), pick(await r.json<Api.ProfileChange>(), ["displayName", "pronouns", "accent", "monogram"]));
      return card(target(d, r));
    }),
    route("GET", `${u}/admin/users/:targetId/paths`, (r) => { d.adminFor(r); return s().workspace.allowedPaths.list(target(d, r).id); }),
    route("POST", `${u}/admin/users/:targetId/paths`, async (r) => {
      const actor = d.adminFor(r);
      const { pool, path } = await r.json<Api.PathChange>();
      s().workspace.allowedPaths.allow(actor, target(d, r).id, checkPool(pool), String(path ?? ""));
      return s().workspace.allowedPaths.list(target(d, r).id);
    }),
    route("DELETE", `${u}/admin/users/:targetId/paths`, async (r) => {
      const actor = d.adminFor(r);
      const { pool, path } = await r.json<Api.PathChange>();
      s().workspace.allowedPaths.disallow(actor, target(d, r).id, checkPool(pool), String(path ?? ""));
      return s().workspace.allowedPaths.list(target(d, r).id);
    }),
    route("GET", `${u}/admin/web-access`, (r) => { d.adminFor(r); return s().web.view(); }),
    route("PUT", `${u}/admin/web-access`, async (r) => {
      d.adminFor(r);
      return s().web.set(await r.json<Api.WebAccessChange>());
    }),
    route("GET", `${u}/admin/web-access/status`, (r) => { d.adminFor(r); return s().web.status(); }),
    route("GET", `${u}/admin/web-access/snippet`, (r): Api.WebAccessSnippet => { d.adminFor(r); return { caddyfile: s().web.snippet() }; }),
    route("GET", `${u}/admin/name`, (r): Api.NameSetting => { d.adminFor(r); return { name: d.name() }; }),
    route("PUT", `${u}/admin/name`, async (r): Promise<Api.NameSetting> => {
      d.adminFor(r);
      const { name } = await r.json<Api.NameSetting>();
      return { name: d.setName(String(name ?? "")) };
    }),
    route("GET", `${u}/admin/tailnet`, (r) => { d.adminFor(r); return s().tailnet.status(); }),
    route("PUT", `${u}/admin/tailnet`, async (r) => {
      d.adminFor(r);
      const join = await r.json<Api.TailnetJoin>();
      if (join.leave) notOverTailnet(d, r, "Connecting to another tailnet");
      return s().tailnet.join(join);
    }),
    route("POST", `${u}/admin/tailnet/connect`, (r) => { d.adminFor(r); return s().tailnet.connect(); }),
    route("POST", `${u}/admin/tailnet/disconnect`, (r) => {
      d.adminFor(r);
      notOverTailnet(d, r, "Disconnecting");
      return s().tailnet.disconnect();
    }),
    route("DELETE", `${u}/admin/tailnet`, async (r) => {
      d.adminFor(r);
      notOverTailnet(d, r, "Leaving the tailnet");
      // Its web mode goes first, to Direct if that's still listening, else off; beside Built-in, Tailnet alone goes off.
      if (s().web.view().mode === "tailnet") await s().web.set({ mode: d.external.direct() ? "direct" : "off" });
      else await s().web.dropTailnet();
      return s().tailnet.leave();
    }),
    route("GET", `${u}/admin/sleep`, (r) => { d.adminFor(r); return { time: d.sleepTime() }; }),
    route("PUT", `${u}/admin/sleep`, async (r) => {
      d.adminFor(r);
      const { time } = await r.json<Api.SleepTime>();
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(time))) throw new Error("the sleep time looks like 03:30");
      d.keyring.self().prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('sleep.time', ?)").run(time);
      return { time };
    }),
    route("GET", `${u}/admin/web-search`, async (r): Promise<Api.WebSearch> => {
      d.adminFor(r);
      return webSearchView(d);
    }),
    route("PUT", `${u}/admin/web-search`, async (r): Promise<Api.WebSearch> => {
      d.adminFor(r);
      const { searxng, kiwix, botChecks, mullvad, searxngMullvad } = await r.json<Partial<Pick<Api.WebSearch, "searxng" | "kiwix" | "botChecks" | "searxngMullvad">> & { mullvad?: string | null }>();
      if (botChecks !== undefined) setBotChecks(d.keyring.self(), botChecks === true);
      if (mullvad !== undefined) setMullvadConfig(d.keyring.self(), typeof mullvad === "string" ? mullvad : null);
      if (searxngMullvad !== undefined) setSearxngThroughMullvad(d.keyring.self(), searxngMullvad === true);
      if (mullvad !== undefined || searxngMullvad !== undefined) await d.setMullvad(mullvadConfig(d.keyring.self()), searxngThroughMullvad(d.keyring.self()));
      if (searxng !== undefined) setSearxngAddress(d.keyring.self(), typeof searxng === "string" ? searxng : null);
      if (kiwix !== undefined) { setKiwixAddress(d.keyring.self(), typeof kiwix === "string" ? kiwix : null); forgetKiwixBooks(); }
      return webSearchView(d);
    }),
    route("GET", `${u}/admin/proposals`, (r): Api.PersonaProposal[] => {
      d.adminFor(r);
      const files = s().persona.files();
      return s().persona.proposals().map((p) => ({ ...p, current: files.get(p.path) ?? "" }));
    }),
    route("POST", `${u}/admin/proposals/:id`, async (r) => {
      const actor = d.adminFor(r);
      const { approve, overwrite } = await r.json<Api.ProposalDecision>();
      s().persona.decide(actor, Number(r.params.id), approve === true, { overwrite: overwrite === true });
      return { ok: true };
    }),
  ];
}

// --- Helpers ---

/** Administration → Web search: both addresses, each tried as it is read. */
async function webSearchView(d: Lyricad): Promise<Api.WebSearch> {
  const searxng = searxngAddress(d.keyring.self());
  const kiwix = kiwixAddress(d.keyring.self());
  const conf = mullvadConfig(d.keyring.self());
  const [s, k, m] = await Promise.all([searxngStatus(searxng), kiwixStatus(kiwix), d.mullvad.status()]);
  return {
    ...searxngView(searxng), ...s, kiwix, ...k, botChecks: botChecks(d.keyring.self()),
    mullvad: !!conf, ...conf ? { mullvadServer: conf.peer.endpoint } : {}, mullvadState: m.state,
    ...m.city ? { mullvadCity: m.city } : {}, ...m.country ? { mullvadCountry: m.country } : {}, ...m.ip ? { mullvadIp: m.ip } : {}, ...m.reason ? { mullvadReason: m.reason } : {},
    searxngMullvad: !!conf && searxngThroughMullvad(d.keyring.self()),
  };
}

/** What a wipe waits for, as an administrator may see it: the user's display name, never a thread's title. */
function wipeBusy(d: Lyricad, busy: Api.BusyItem[]): Api.WipeBusy[] {
  const name = (id: string) => d.services!.users.get(id)?.profile.displayName ?? "";
  return busy.map((b) => ({ kind: b.kind, user: name(b.userId), ...(b.pool ? { pool: b.pool } : {}) }));
}

/**
 * One password attempt under the rate limiter: refused while the keys must
 * wait or another attempt on them is running, and counted as a failure if the
 * password was wrong. The attempt is taken before the slow key derivation, so
 * parallel guesses get no free tries.
 */
async function limited<T>(d: Lyricad, keys: string[], attempt: () => Promise<T>, wrong: string, status = 401): Promise<T> {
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

/** A change that would cut off the request asking for it, when it came through the server's own tailnet address. */
function notOverTailnet(d: Lyricad, r: Request, what: string): void {
  if (r.via === "tailnet") throw new HttpError(409, `${what} from ${d.name()}'s tailnet address would cut this connection; do it over the LAN or on the machine`);
}

function pick<T extends object, K extends keyof T>(o: T, keys: K[]): Pick<T, K> {
  const out = {} as Pick<T, K>;
  for (const k of keys) if (o && o[k] !== undefined) out[k] = o[k];
  return out;
}

function checkPool(p: unknown): Pool {
  if (p !== "general" && p !== "private") throw new HttpError(400, "the pool is general or private");
  return p;
}

const poolOf = (r: Request): Pool => checkPool(r.params.pool);
/** The one byte range a browser's player seeks with (`bytes=a-b` or `bytes=a-`); any other Range header serves the whole file. */
/** A page route's answer; its refusal can show in the viewer's frame (`framedError`). */
async function framed(fn: () => unknown): Promise<unknown> {
  try { return await fn(); } catch (err) { throw framedError(err, err instanceof URIError ? 400 : statusOf(err)); }
}

function byteRange(r: Request): ByteRange | undefined {
  const asked = /^bytes=(\d+)-(\d*)$/.exec(r.req.headers.range ?? "");
  return asked ? { start: Number(asked[1]), ...(asked[2] ? { end: Number(asked[2]) } : {}) } : undefined;
}

function checkKind(k: unknown): "ssh" | "proxmox" {
  if (k === undefined || k === "ssh") return "ssh";
  if (k !== "proxmox") throw new HttpError(400, "a machine's kind is ssh or proxmox");
  return k;
}
const author = (user: User): Author => `user:${user.id}`;

/** The owner view for one request, closed afterwards. */
function owner<T>(d: Lyricad, user: User, fn: (o: OwnerView) => T): T {
  const o = d.services!.memory.openOwnerView(user.id);
  try {
    return fn(o);
  } finally {
    o.close();
  }
}

/**
 * A user's message in a subagent's thread goes to the subagent, the way
 * Lyrica's `message` does, marked as theirs. Only someone who can open the
 * parent thread gets here: it is in the same user's pool.
 */
async function toSubagent(d: Lyricad, user: User, pool: Pool, thread: Thread, text: string): Promise<Api.SendResponse> {
  const s = d.services!;
  const parent = owner(d, user, (o) => (thread.parent ? o[pool].getThread(thread.parent) : undefined));
  const row = s.delegation.store.byThread(user.id, pool, thread.id);
  if (!parent || !row || row.parent !== parent.id) throw new HttpError(409, "this subagent's parent thread is gone, so it can't be messaged");
  try {
    const sent = s.delegation.message({ user, pool, interface: parent.interface, threadId: parent.id }, row.run, { text, from: user },
      { thread: thread.id, budget: s.delegation.newBudget() });
    await sent.opened;
    return { queued: false };
  } catch (err) {
    throw new HttpError(409, (err as Error).message);
  }
}

function threadOf(o: OwnerView, r: Request): Thread {
  const thread = o[poolOf(r)].getThread(r.params.threadId!);
  if (!thread) throw new HttpError(404, "no such thread");
  return thread;
}

function memoryId(o: OwnerView, r: Request): string {
  const id = r.params.id!;
  if (!o[poolOf(r)].get(id)) throw new HttpError(404, `no such memory: ${id}`);
  // A message is read here as short-term memory; it is changed in its thread.
  if (kindOf(id) === "entry") throw new HttpError(405, "a message can only be changed in its thread");
  return id;
}

function target(d: Lyricad, r: Request): User {
  const user = d.services!.users.get(r.params.targetId!);
  if (!user) throw new HttpError(404, "no such user");
  return user;
}

function toolList(tools: unknown): string[] {
  if (tools === undefined) return [];
  if (!Array.isArray(tools) || !tools.every((t) => typeof t === "string")) throw new Error("a role's tools are a list of tool names");
  return tools;
}

/** Every role the user's runs can use: built-ins, overridden or not, and their own. */
function roles(d: Lyricad, userId: string): Api.RoleInfo[] {
  const custom = new Set(d.services!.delegation.store.roles(userId).map((r) => r.name));
  return d.services!.delegation.roles(userId).map((r) => ({ ...r, custom: custom.has(r.name) }));
}

export function display(d: Lyricad, userId: string): Api.Display {
  const row = d.services!.users.userDb(userId).prepare("SELECT value FROM settings WHERE key = 'display'").get() as { value: string } | undefined;
  const saved: Api.Display = { ...DISPLAY_DEFAULTS, ...(row ? JSON.parse(row.value) : {}) };
  // My groups was a sort until groups showed under every sort; whoever chose it gets By date.
  return THREAD_SORTS.includes(saved.sort) ? saved : { ...saved, sort: "date" };
}

function me(d: Lyricad, user: User): Api.Me {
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

function links(d: Lyricad, user: User): Api.UserCard[] {
  return d.services!.users.linked(user.id).map((id) => d.services!.users.get(id)).filter((u): u is User => !!u).map(card);
}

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

/** Signs the user's Claude Code out in their folder (claude-plan/sign-in.ts). Their home has to be unlocked. */
async function signOutClaude(userId: string): Promise<void> {
  let home;
  try { home = claudePlanHome(userId); } catch (err) { throw err instanceof Locked ? new HttpError(409, err.message) : err; }
  await claudeSignOut(home.dirs, home.executable);
}

function endpointInfo(d: Lyricad, userId: string, id: string): Api.EndpointInfo {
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
  const keyLast4 = ep.consoleKey?.last4 ?? (ep.apiKey && ep.apiKey.length > 4 ? ep.apiKey.slice(-4) : undefined);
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

function toOfferingInfo(ep: Endpoint, o: Offering): Api.OfferingInfo {
  const { endpointId: _e, ...rest } = o;
  return { ...rest, label: `${ep.shared ? "shared." : ""}${ep.name}/${modelName(o)}` };
}

function offeringInfo(d: Lyricad, userId: string, id: string): Api.OfferingInfo {
  const o = d.services!.models.offering(userId, id);
  if (!o) throw new HttpError(404, `no model ${id}`);
  return toOfferingInfo(o.endpoint, o.offering);
}

/** The longest context window the context window question takes, in tokens (docs/ux.md). */
const MAX_CONTEXT_WINDOW = 10_000_000;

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

function presets(d: Lyricad, userId: string): Api.Presets {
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
function toRef(r: unknown): ModelRef {
  const o = (r ?? {}) as Record<string, unknown>;
  if (typeof o.offeringId === "string") return { offeringId: o.offeringId };
  throw new HttpError(400, "a model is { offeringId }");
}

function toRefs(list: unknown): ModelRef[] {
  if (!Array.isArray(list)) throw new HttpError(400, "expected a list of models");
  return list.map(toRef);
}

function strings(list: unknown): string[] {
  if (!Array.isArray(list) || list.some((x) => typeof x !== "string")) throw new HttpError(400, "expected a list of addresses");
  return list as string[];
}

function networkDefaults(d: Lyricad, userId: string): Api.NetworkDefaults {
  const s = d.services!.workspace.settings(userId);
  return { general: s.defaultNetwork("general"), private: s.defaultNetwork("private") };
}

/** A Git account as the API shows it: never its token. The webhook is offered only where it would work. */
async function gitAccountInfo(d: Lyricad, a: GitAccountConfig): Promise<Api.GitAccountInfo> {
  const info: Api.GitAccountInfo = { name: a.name, kind: a.kind, host: a.host, account: a.account, pool: a.pool, offNetwork: a.offNetwork, ...(a.state ? { state: a.state } : {}) };
  if (a.kind !== "forgejo" && a.kind !== "gitea") return info;
  if (!a.webhookSecret) return info;
  try {
    if (!(await d.services!.workspace.forgeHostPrivate(a))) return info;
    const { dnsName } = await d.tailnet.serveName();
    info.webhook = { url: `https://${dnsName}/hooks/forge/${encodeURIComponent(a.name)}`, secret: a.webhookSecret };
  } catch { /* not on the operator's network, or no tailnet name: no webhook */ }
  return info;
}

/** An MCP server as the API shows it: never its token or its environment. */
function mcpServerInfo(m: McpServerConfig): Api.McpServerInfo {
  return {
    name: m.name, url: m.url ? redactUrl(m.url) : "", command: mcpCommandLine(m.command), host: mcpPlace(m), pool: m.pool,
    hasToken: !!m.token, hasEnv: Object.keys(m.env).length > 0, tools: m.tools, description: m.description, offNetwork: m.offNetwork,
    dailyLimit: m.dailyLimit, minuteLimit: m.minuteLimit, callsToday: m.callsToday, bypass: m.bypass,
    ...(m.state ? { state: m.state } : {}),
  };
}

/** An MCP server to add or check: a URL with an optional token, or a command with its environment (`KEY=value` lines). */
function mcpInput(input: Api.McpServerInput): { name: string; url: string; token?: string; command: string[]; env: Record<string, string>; pool: Pool; dailyLimit: number | null; minuteLimit: number | null; offNetworkConfirmed: boolean } {
  const command = String(input?.command ?? "").trim() ? mcpCommand(String(input.command)) : [];
  const env = mcpEnv(String(input?.env ?? ""));
  const token = input.token === undefined ? undefined : String(input.token);
  return {
    name: String(input.name ?? ""), url: String(input.url ?? ""), ...(token ? { token } : {}), command, env, pool: checkPool(input.pool),
    dailyLimit: mcpLimit(input.dailyLimit, "Calls per day"), minuteLimit: mcpLimit(input.minuteLimit, "Calls per minute"), offNetworkConfirmed: input.offNetworkConfirmed === true,
  };
}

/** A server's address or token changed, or it went: every open session of the user's reopens at its next turn with the servers as they are. */
function reloadMcp(d: Lyricad, userId: string): void {
  d.services!.host.reloadUser(userId);
}

function checkGitKind(kind: unknown): Api.GitKind {
  if (!GIT_KINDS.includes(kind as Api.GitKind)) throw new Error("a Git account is GitHub, Forgejo, Gitea or Other");
  return kind as Api.GitKind;
}

/** A machine as the API shows it: never its key or token. */
function machineInfo(m: MachineConfig): Api.MachineInfo {
  if (m.kind === "proxmox") {
    return {
      name: m.name, kind: "proxmox", address: proxmoxAddress(m.host, m.port), root: null, pool: m.pool, limit: m.limit,
      tokenId: m.username, hostKey: m.hostKey, offNetwork: m.offNetwork, lastUsed: m.lastUsed,
      ...(m.asUser ? { asUser: true } : {}), ...(m.state ? { state: m.state } : {}),
    };
  }
  const host = m.host.includes(":") ? `[${m.host}]` : m.host;
  return {
    name: m.name, kind: m.kind, address: `${m.username}@${host}${m.port === 22 ? "" : `:${m.port}`}`, root: m.root, pool: m.pool, limit: m.limit,
    keyLine: authorizedKeysLine(publicKeyOf(m.privateKey)), hostKey: m.hostKey, offNetwork: m.offNetwork, lastUsed: m.lastUsed,
    ...(m.asUser ? { asUser: true } : {}), ...(m.nixos ? { nixos: true } : {}), ...(m.state ? { state: m.state } : {}),
  };
}

/** The release Lyrica runs, by its update tag: what a model host updates to. A latest merge (tag `main`) has none. */
function runningRelease(d: Lyricad): { tag?: string; commit: string } | undefined {
  const r = updates(d).releases.find((x) => x.running);
  if (!r || !/^[0-9a-f]{40}$/.test(r.commit)) return undefined;
  // A latest merge is labelled "main": the host gets its commit alone.
  return r.tag?.startsWith("update/") ? { tag: r.tag, commit: r.commit } : { commit: r.commit };
}

function updates(d: Lyricad): Api.Updates {
  return readUpdates(d.updatePaths, { version: BUILD.version ?? "0", build: BUILD.build ?? "dev" });
}

function adminStatus(d: Lyricad): Api.AdminStatus {
  const unitsStale = readUnitsStale(d.updatePaths);
  const refused = d.services!.workspace.networkRefused;
  const why = d.keyring.credentials?.unavailable();
  return {
    ...(unitsStale?.length ? { unitsStale } : {}),
    ...(refused ? { networkRefused: refused } : {}),
    savedPassphrase: d.keyring.hasSavedPassphrase(),
    credentials: why ? { available: false, reason: why } : { available: true },
  };
}

/**
 * /sleep: sleeps the pool now. Manual mode asks first. It never creates a
 * thread. Whatever stops it at once is a plain error.
 */
async function startSleep(d: Lyricad, user: User, pool: Pool, confirmed: boolean): Promise<Api.SleepStarted> {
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

function sleepRunInfo(pool: Pool, r: SleepRunRecord): Api.SleepRunInfo {
  return { pool, ...r };
}

function sleepItemInfo(pool: Pool, i: SleepItem): Api.SleepItemInfo {
  const { dismissed, ...rest } = i;
  return { pool, ...rest, new: !dismissed && !i.thread };
}

function sleepOverview(d: Lyricad, user: User): Api.SleepOverview {
  return owner(d, user, (o) => {
    const pools = ["general", "private"] as const;
    return {
      pools: Object.fromEntries(pools.map((p) => [p, { mode: d.services!.sleep.mode(user.id, p), fallback: d.services!.sleep.fallback(user.id, p), time: d.poolSleepTime(user.id, p) }])) as Api.SleepOverview["pools"],
      time: d.sleepTime(),
      items: pools.flatMap((p) => o[p].listItems().map((i) => sleepItemInfo(p, i))).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
      runs: pools.flatMap((p) => o[p].listSleepRuns(1).map((r) => sleepRunInfo(p, r))).sort((a, b) => b.startedAt.localeCompare(a.startedAt)),
      focus: Object.fromEntries(pools.flatMap((p) => { const f = o[p].sleepFocus(); return f ? [[p, f.text]] : []; })),
      waiting: d.services!.sleep.queued(user.id),
    };
  });
}

function sleepRunDetail(d: Lyricad, o: OwnerView, pool: Pool, runId: string): Api.SleepRunDetail {
  const store = o[pool];
  const run = store.getSleepRun(runId);
  if (!run) throw new HttpError(404, "no such sleep run");
  // A skipped run lists what its renamed-files step respelled (docs/sleep.md, step 0); otherwise it wrote nothing.
  const changes = run.status === "skipped" && run.startedAt === run.finishedAt ? { lines: [], edited: [], pages: [], journal: [] } : store.sleepChanges(run.startedAt, run.finishedAt ?? new Date().toISOString());
  const raw = (id: string) => store.get(id, { raw: true });
  // An undone night's items went with it.
  const items = run.skipReason === "undone" ? [] : store.listItems({ run: run.id, includeDismissed: true }).map((i) => sleepItemInfo(pool, i));
  const undoable = store.undoableRun()?.id === run.id;
  const blocked = undoable ? store.sleepUndoBlock(run.id) ?? (d.services!.sleep.working().includes(o.userId) ? "Sleep is running. Undo after it ends." : undefined) : undefined;
  return {
    ...sleepRunInfo(pool, run),
    // Lines it added, then lines it changed (corrected, merged, moved, or a renamed file respelled), each with its page.
    lines: [...changes.lines.map((id) => ({ id, added: true })), ...changes.edited.map((id) => ({ id, added: false }))]
      .map(({ id, added }) => ({ id, page: raw(id)?.page ?? "", text: raw(id)?.text ?? "", added })),
    pages: changes.pages.map((id) => ({ id, title: raw(id)?.title ?? id.slice(2) })),
    questions: items.filter((i) => i.kind === "question"),
    items: items.filter((i) => i.kind !== "question"),
    dream: changes.journal.map((id) => ({ id, text: raw(id)?.text ?? "" })),
    ...("wake" in changes && changes.wake !== undefined ? { wake: changes.wake } : {}),
    users: Object.fromEntries(d.services!.users.all().map((u) => [u.id, { displayName: u.profile.displayName, pronouns: u.profile.pronouns }])),
    ...(undoable ? { undo: blocked ? { blocked } : {} } : {}),
  };
}


/**
 * A thread with its child threads (forks, copies) nested under it. Subagents
 * aren't listed: they live inline, in their parent's delegate cards.
 */
function tree(d: Lyricad, user: User, pool: Pool, store: PoolStore, threads: Thread[], prefs: Map<string, ThreadPref>): Api.ThreadSummary[] {
  const listed = threads.filter((th) => !th.subagent);
  const children = new Map<string, Thread[]>();
  const nested = (th: Thread) => !!th.parent && listed.some((p) => p.id === th.parent);
  for (const th of listed) if (nested(th)) children.set(th.parent!, [...(children.get(th.parent!) ?? []), th]);
  const look = lookups(d, user);
  const build = (th: Thread): Api.ThreadSummary => summary(d, user, pool, store, th, (children.get(th.id) ?? []).map(build), look, prefs);
  return listed.filter((th) => !nested(th)).map(build);
}

/** Suggested threads being started now, so one started twice at once starts once. */
const startingSuggestions = new Set<string>();

function instructionsOf(store: PoolStore, project: string): { instructions?: string } {
  const instructions = store.get(`p:${projectSlug(project)}`, { raw: true })?.instructions;
  return instructions ? { instructions } : {};
}

/** `prefs` is the user's thread preferences read once for a whole list; a single summary reads its own. */
function summary(d: Lyricad, user: User, pool: Pool, store: PoolStore, th: Thread, children: Api.ThreadSummary[], look = lookups(d, user), prefs?: Map<string, ThreadPref>): Api.ThreadSummary {
  const pref = prefs ? prefs.get(`${pool}/${th.id}`) : d.services!.prefs.get(user.id, pool, th.id);
  const inProject = th.child && th.parent ? look.project(pool, th.parent, store) : undefined;
  const mine = inProject?.find((x) => x.id === th.id);
  const settings = th.project ? d.services!.projects.settings(user.id, pool, th.id) : undefined;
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
      commandRules: d.services!.workspace.settings(user.id).commandRules(pool, th.id), checks: d.services!.workspace.settings(user.id).checks(pool, th.id), setup: d.services!.workspace.settings(user.id).setup(pool, th.id), pageId: `p:${projectSlug(th.id)}`, outsideMemory: store.outsideMemory(th.id), paused: settings.paused, watchThreads: settings.watch, checkInOnThreads: settings.checkIn, askFirstInstructions: settings.askFirst, ...(settings.model ? { threadsModel: settings.model } : {}), ...(settings.thinking ? { threadsThinking: settings.thinking } : {}), ...newThreadsLoras(d, user, pool, th.id, settings),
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
function lookups(d: Lyricad, user: User) {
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

/** Pins or unpins a thread: the user's own setting, in user.db. */
function pinThread(d: Lyricad, user: User, r: Request, pinned: boolean): Api.ThreadSummary {
  const pool = poolOf(r);
  return owner(d, user, (o) => {
    const thread = threadOf(o, r);
    if (thread.subagent) throw new HttpError(409, "a subagent's thread isn't in the thread list");
    d.services!.projects.pin(user.id, pool, thread.id, pinned);
    return summary(d, user, pool, o[pool], thread, []);
  });
}

/**
 * Makes a daughter (a child thread, branch, fork or copy) a thread of its own,
 * cut loose from the thread it came from: its messages stay; it and the parent
 * can no longer message each other; its settings stay as they apply now, and
 * a local-only parent leaves it local-only. Not a subagent or a project's thread,
 * and not during a turn, which runs with its parent's tools.
 */
async function detachThread(d: Lyricad, user: User, r: Request): Promise<Api.ThreadSummary> {
  const s = d.services!;
  const pool = poolOf(r);
  const { id, parent } = owner(d, user, (o) => {
    const thread = threadOf(o, r);
    if (thread.subagent) throw new HttpError(409, "a subagent's thread can't be detached");
    if (!thread.parent) throw new HttpError(409, "this thread is already a thread of its own");
    if (thread.child && o[pool].getThread(thread.parent)?.project) throw new HttpError(409, "a project's thread can't be detached");
    return { id: thread.id, parent: thread.parent };
  });
  if (s.host.busy(user.id, pool, id)) throw new HttpError(409, "this thread is working; stop it or wait for its turn to end");
  // Its files first, while it still works in its parent's folder: nothing is cut loose until they are copied.
  await keepDaughterFiles(d, user, pool, id);
  if (s.host.busy(user.id, pool, id)) throw new HttpError(409, "this thread is working; stop it or wait for its turn to end");
  if (s.models.callContext(user.id, pool, parent).localOnly) s.models.setLocalOnly(user.id, pool, id, true);
  s.workspace.settings(user.id).separate(id, pool);
  owner(d, user, (o) => o[pool].detachThread(id));
  s.children.detach(user.id, pool, id);
  // Its next turn opens with the tools of a thread of its own; the parent's open view drops it from its children.
  s.host.reload(user.id, pool, id);
  s.host.changed(user.id, pool, parent, id);
  return owner(d, user, (o) => summary(d, user, pool, o[pool], threadOf(o, r), []));
}

/**
 * A daughter about to leave its family takes copies of the files it names, or wrote, in the folder and /shared it
 * worked in (Workspace.keepFiles), so its messages' links still open from its own folder (docs/delegation.md, Detaching).
 */
async function keepDaughterFiles(d: Lyricad, user: User, pool: Pool, id: string): Promise<void> {
  const mentioned = owner(d, user, (o) => o[pool].pathsMentioned(id));
  await d.services!.workspace.keepFiles({ userId: user.id, pool, threadId: id }, mentioned);
}

/** Resolves or reopens a project's thread. */
async function resolveThread(d: Lyricad, user: User, r: Request, resolved: boolean): Promise<Api.ThreadSummary> {
  const pool = poolOf(r);
  const id = owner(d, user, (o) => {
    const thread = threadOf(o, r);
    if (!thread.child || !thread.parent || !o[pool].getThread(thread.parent)?.project) throw new HttpError(400, "only a project's thread is resolved or reopened");
    return thread.id;
  });
  await d.services!.children.setResolved(user.id, pool, id, resolved);
  return owner(d, user, (o) => summary(d, user, pool, o[pool], threadOf(o, r), []));
}

/** The threads a `threads suggest` call proposed, from the project chat's stored entries: a suggestion's request, if the call carried one.
 *  Only a call that ran clean has rows: a refused one (a quote that isn't the person's, a request over the cap or carrying
 *  a file, a project thread's suggestion carrying a request) stored its arguments and an error result, and however the call
 *  id reaches the start route, there is nothing here to start. */
function suggestionsIn(entries: unknown[], callId: string): { title: string; task: string; request?: string }[] | undefined {
  const ran = entries.some((e) => {
    const m = (e as { type?: string; message?: { role?: string; toolCallId?: string; isError?: boolean } }).message;
    return (e as { type?: string }).type === "message" && m?.role === "toolResult" && m.toolCallId === callId && !m.isError;
  });
    if (!ran) return undefined;
  for (const e of entries) {
    const m = (e as { type?: string; message?: { role?: string; content?: unknown } }).message;
    if (m?.role !== "assistant" || !Array.isArray(m.content)) continue;
    for (const p of m.content as { type: string; id?: string; name?: string; arguments?: { action?: string; threads?: unknown } }[]) {
      if (p.type !== "toolCall" || p.id !== callId || p.name !== "threads" || p.arguments?.action !== "suggest" || !Array.isArray(p.arguments.threads)) continue;
      return (p.arguments.threads as { title?: unknown; task?: unknown; request?: unknown }[])
        .map((t) => ({ title: String(t.title ?? "").trim().slice(0, 200), task: String(t.task ?? "").trim(), ...(typeof t.request === "string" && t.request.trim() ? { request: t.request.trim() } : {}) }))
        .filter((t) => t.title && t.task);
    }
  }
  return undefined;
}

/** The entry number of the reply holding a tool call, so threads started from its card hang there. */
function anchorOfCall(entries: { n: number; data: unknown }[], callId: string): number | undefined {
  for (const e of entries) {
    const m = (e.data as { message?: { role?: string; content?: unknown } }).message;
    if (m?.role === "assistant" && Array.isArray(m.content) && (m.content as { type: string; id?: string }[]).some((p) => p.type === "toolCall" && p.id === callId)) return e.n;
  }
  return undefined;
}

/** The text of one of the agent's stored replies. */
function assistantText(data: unknown): string | undefined {
  const m = (data as { type?: string; message?: { role?: string; content?: unknown } }).message;
  if ((data as { type?: string }).type !== "message" || m?.role !== "assistant") return undefined;
  if (typeof m.content === "string") return m.content;
  return Array.isArray(m.content) ? m.content.filter((p: { type: string }) => p.type === "text").map((p: { text: string }) => p.text).join("") : "";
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
function threadSettings(d: Lyricad, user: User, pool: Pool, threadId: string): Api.ThreadSettings {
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
    ...(threadId && d.services!.wakeups.list(user.id, pool, threadId).some((w) => w.planLimit) ? planWaitOf(threadPlanWait(d, user.id, pool, threadId)) : {}),
    routines: routineList(d, user, pool, threadId),
  };
}

/**
 * Whether a page the thread made may reach the internet when the person opens it: its internet on with uploads on
 * and Mullvad off. Otherwise it is treated as off (sealed), since the person's browser can't be held to reading, nor
 * sent through Mullvad.
 */
const sendsOut = (net: { internet: boolean; uploads?: boolean; mullvad?: boolean }) => net.internet && net.uploads !== false && !net.mullvad;

const WORKSPACE_KEYS = ["grants", "internet", "services", "hosts", "uploads", "pageReader", "mullvad", "mode", "webSearch", "images", "machines", "repositories", "mcpServers"] as const;

/** A thread's subagents and child threads, and theirs, hidden ones included. */
function descendants(d: Lyricad, user: User, pool: Pool, threadId: string): string[] {
  return owner(d, user, (o) => {
    const out: string[] = [];
    const walk = (id: string) => {
      for (const children of [false, true]) for (const c of o[pool].listThreads({ includeHidden: true, parent: id, children })) { out.push(c.id); walk(c.id); }
    };
    walk(threadId);
    return out;
  });
}

/**
 * Its subagents and the threads Lyrica started from it (a project's threads too), and theirs: they share its
 * local-only switch, since they carry its words. A branch keeps its own.
 */
function childThreads(d: Lyricad, user: User, pool: Pool, threadId: string): string[] {
  return owner(d, user, (o) => {
    const out: string[] = [];
    const walk = (id: string) => {
      for (const children of [false, true]) for (const c of o[pool].listThreads({ includeHidden: true, parent: id, children })) if (c.subagent || c.child) { out.push(c.id); walk(c.id); }
    };
    walk(threadId);
    return out;
  });
}

/**
 * Applies a settings change, or refuses all of it with the reason: what the
 * router would refuse (a cloud model where only local ones are allowed) and
 * what the workspace would refuse (folders, hosts, a subagent wider than its
 * parent) are checked before anything is written.
 */
function changeSettings(d: Lyricad, user: User, pool: Pool, thread: Thread, change: Api.ThreadSettingsChange): void {
  const { models, workspace } = d.services!;
  const current = models.callContext(user.id, pool, thread.id);
  const ws = workspace.settings(user.id);
  const parent = ws.thread(thread.id).parent;

  // Models: the same rules the router applies at the next turn.
  const localOnly = change.localOnly ?? current.localOnly;
  if (pool === "private" && !localOnly) throw new CloudModelForbidden("a private thread is always local-only");
  // A child thread and its parent message each other, so local-only is set on the parent and covers them both.
  if (thread.child && localOnly !== current.localOnly) throw new Error("a child thread follows its parent's local-only switch");
  if (parent && !localOnly && models.callContext(user.id, pool, parent).localOnly) throw new Error("the parent thread is local-only, so this one is too");
  if (change.preset !== undefined && change.preset !== null) {
    const p = models.preset(user.id, change.preset);
    if (!p) throw new Error(`no preset ${change.preset}`);
    if (localOnly && p.scope !== "private") throw new CloudModelForbidden("a private or local-only thread can use only private presets");
  }
  if (change.ablate != null && typeof change.ablate !== "boolean") throw new Error("ablate is true, false or null");
  if (change.thinking !== undefined && change.thinking !== null && !THINKING_LEVELS.includes(change.thinking)) throw new Error("thinking is off, low, medium or high");
  const overrides = { ...current.overrides };
  for (const [task, ref] of Object.entries(change.models ?? {})) {
    if (!(THREAD_TASKS as readonly string[]).includes(task)) throw new Error(`a thread can't choose a model for ${task}`);
    // Only a project chat makes looks (watch.ts), so only it has a Watching model to choose.
    if (task === "watching" && !thread.project) throw new Error("only a project chat chooses a model for watching");
    if (ref) overrides[task as Api.ThreadTask] = Array.isArray(ref) ? toRefs(ref) : [toRef(ref)];
    else delete overrides[task as Api.ThreadTask];
  }
  const preset = change.preset === undefined ? current.preset : change.preset;
  const next = { ...current, localOnly, overrides, ...(preset ? { preset } : {}) };
  for (const [task, list] of Object.entries(overrides)) overrides[task as Api.ThreadTask] = models.checkThreadList(next, task as Api.ThreadTask, list);
  // LoRA strengths are for the model it will talk on, this change's model applied: checked before anything is written.
  const loras = change.loras === undefined ? undefined
    : chosenLoras(models.resolve("chat", next, {}, { evenIfDown: true }).offering, change.loras);
  if (change.unlogged === false && thread.parent) {
    owner(d, user, (o) => { if (o[pool].getThread(thread.parent!)?.unlogged) throw new Error("this thread's parent isn't logged, so it can't be logged either"); });
  }

  for (const k of ["webSearch", "images"] as const) if (change[k] !== undefined && typeof change[k] !== "boolean") throw new Error(`${k} is true or false`);
  if (change.fallback !== undefined && change.fallback !== null && typeof change.fallback !== "boolean") throw new Error("fallback is true, false or null");
  // The workspace checks grants, hosts, mode, switches, machines and the parent's limits, and writes only if all pass.
  const wsChange = pick(change, [...WORKSPACE_KEYS]);
  // The mode of a project's thread is the user's to choose, not capped by the project chat's (DESIGN.md, Permission modes).
  const projectThread = !!parent && owner(d, user, (o) => o[pool].projectOf(thread.id)) === parent;
  if (Object.keys(wsChange).length) ws.setThread(thread.id, pool, wsChange, { ownMode: projectThread });

  if (change.localOnly !== undefined && pool === "general") {
    models.setLocalOnly(user.id, pool, thread.id, change.localOnly);
    for (const id of childThreads(d, user, pool, thread.id)) models.setLocalOnly(user.id, pool, id, change.localOnly);
  }
  if (change.preset !== undefined) models.setThreadPreset(user.id, pool, thread.id, change.preset);
  if (change.ablate !== undefined) models.setThreadAblation(user.id, thread.id, change.ablate);
  if (change.thinking !== undefined) models.setThinking(user.id, thread.id, change.thinking);
  for (const task of Object.keys(change.models ?? {})) models.setThreadModel(user.id, pool, thread.id, task as Api.ThreadTask, overrides[task as Api.ThreadTask]);
  if (change.unlogged !== undefined) owner(d, user, (o) => o[pool].setUnlogged(thread.id, !!change.unlogged));
  if (change.fallback !== undefined) models.setThreadFallback(user.id, thread.id, change.fallback);
  if (loras !== undefined) models.setThreadLoras(user.id, thread.id, loras);
  // A new conversation model drops strengths set for the one before.
  else if (current.loras && (change.models || change.preset !== undefined)) {
    let now: string | undefined;
    // No model it may use leaves the strengths for none; any other failure goes through rather than dropping them.
    try { now = models.resolve("chat", models.callContext(user.id, pool, thread.id), {}, { evenIfDown: true }).offering.id; } catch (e) { if (!(e instanceof NoModel) && !(e instanceof CloudModelForbidden)) throw e; }
    if (now !== current.loras.offering) models.setThreadLoras(user.id, thread.id, null);
  }
}

/** The model a project's new threads start on: its New threads model, else the project chat's own. */
function newThreadsOffering(d: Lyricad, user: User, pool: Pool, project: string, model: ModelRef | ModelRef[] | undefined) {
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

/** Strengths sent for a model, checked against the LoRAs it loads; null or none clears them. */
function chosenLoras(offering: { id: string; chatLoras?: { file: string; strength: number }[] }, list: { file: string; strength: number }[] | null): ThreadLoras | null {
  if (list === null || (Array.isArray(list) && !list.length)) return null;
  const v = checkLoras({ offering: offering.id, list });
  for (const l of v.list) if (!offering.chatLoras?.some((x) => x.file === l.file)) throw new Error(`the conversation model doesn't load the LoRA ${l.file}`);
  return v;
}

/** A signal that stops when the client goes away before the answer is sent. */
function stopOnClose(r: Request): AbortSignal {
  const stop = new AbortController();
  r.res.on("close", () => { if (!r.res.writableEnded) stop.abort(); });
  return stop.signal;
}

function entryN(r: Request): number {
  const n = Number(r.params.n);
  if (!Number.isInteger(n) || n < 1) throw new HttpError(400, "no such message");
  return n;
}

/** Fold eligibility is checked for every moved thread before changing any parent. */
function checkFold(d: Lyricad, user: User, pool: Pool, store: PoolStore, projectId: string, threadId: string): void {
  const s = d.services!, project = store.getThread(projectId), thread = store.getThread(threadId);
  if (!project?.project || !thread) throw new HttpError(404, "no such project or thread in this pool");
  if (projectId === threadId || thread.project || thread.child || thread.subagent) throw new HttpError(400, "only top-level non-project work can be folded");
  const moved = [thread, ...store.listThreads({ includeHidden: true, parent: threadId, children: true })];
  if (!s.models.callContext(user.id, pool, projectId).localOnly && moved.some(t => s.models.callContext(user.id, pool, t.id).localOnly)) throw new HttpError(400, "local-only work needs a local-only project chat");
}

function moveWork(d: Lyricad, user: User, pool: Pool, store: PoolStore, projectId: string, threadId: string, anchor: number, childrenOnly = false): void {
  const s = d.services!;
  checkFold(d, user, pool, store, projectId, threadId);
  const ids = store.foldThread(projectId, threadId, childrenOnly);
  for (const id of ids) {
    s.workspace.settings(user.id).reparent(id, projectId, pool);
    if (s.models.callContext(user.id, pool, projectId).localOnly) s.models.setLocalOnly(user.id, pool, id, true);
    s.children.adopt(user.id, pool, id, projectId, anchor);
    s.host.reload(user.id, pool, id);
  }
}

function foldWork(d: Lyricad, user: User, pool: Pool, projectId: string, threadId: string, at?: number): Api.ThreadSummary {
  const view = d.services!.memory.openThreadView(user.id, pool);
  try {
    moveWork(d, user, pool, view.own, projectId, threadId, at ?? view.own.nextEntryN(projectId));
    return summary(d, user, pool, view.own, view.own.getThread(threadId)!, []);
  } finally { view.close(); }
}

/**
 * A branch gets its parent's settings: models and local-only, and the
 * workspace, which then refuses anything wider than the parent's.
 */
function inheritThread(d: Lyricad, user: User, pool: Pool, parent: string, child: string): void {
  const { models, workspace } = d.services!;
  models.inheritContext(models.callContext(user.id, pool, parent), child);
  workspace.settings(user.id).inheritSettings(parent, child, pool);
}

/** The text of a stored user message, for sending again. */
function userText(data: unknown): string | undefined {
  const m = (data as { type?: string; message?: { role?: string; content?: unknown } }).message;
  if ((data as { type?: string }).type !== "message" || m?.role !== "user") return undefined;
  if (typeof m.content === "string") return m.content;
  return Array.isArray(m.content) ? m.content.filter((p: { type: string }) => p.type === "text").map((p: { text: string }) => p.text).join("") : "";
}

/** Pins or unpins one of the user's messages or the agent's replies. */
function pin(d: Lyricad, user: User, r: Request, pinned: boolean): Api.Ok {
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
function react(d: Lyricad, user: User, r: Request, on: boolean): Api.Reactions {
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

/** A user's text can't carry the line that marks a parent's message to its child thread. */
function unmarked(text: string): string {
  if (ANSWER.test(text)) throw new HttpError(400, "a message can’t start with [Answer to q:");
  if (FROM_PARENT.test(text)) throw new HttpError(400, "a message can't start with a [From t:…] line");
  if (WATCHING.test(text)) throw new HttpError(400, "a message can't start with a [Watching threads] line");
  if (WAKEUP.test(text)) throw new HttpError(400, "a message can't start with a [Wake-up, …] line");
  if (ROUTINE.test(text)) throw new HttpError(400, "a message can't start with a [Routine, …] line");
  return text;
}

/**
 * Delete from here, Regenerate and Edit. The thread's turn is held while its
 * subagents from those turns are stopped and the entries removed, so nothing
 * runs meanwhile; then the message is sent again, or the edited one.
 */
async function rewind(d: Lyricad, user: User, r: Request, req: Api.RewindRequest): Promise<Api.RewindResponse | Api.RemovalPlan> {
  const { host, delegation, models } = d.services!;
  const pool = poolOf(r);
  const n = entryN(r);
  const thread = owner(d, user, (o) => threadOf(o, r));
  if (thread.subagent) throw new HttpError(409, "a subagent's thread can't be rewound");
  if (host.busy(user.id, pool, thread.id)) throw new HttpError(409, "a turn is running: stop it or wait for it to end");
  // Where the removal starts, and what is sent after it.
  const { from, then } = owner(d, user, (o) => {
    // Only the entries it needs: a page of the thread would read every image before it too.
    const at = o[pool].entryPage(thread.id, { before: n + 1, from: n, limit: 1 }).entries[0];
    if (!at) throw new HttpError(404, "no such message");
    if (req.action === "delete") return { from: n, then: undefined };
    if (req.action === "edit") {
      const text = String(req.text ?? "");
      if (userText(at.data) === undefined) throw new HttpError(400, "only the user's own messages can be edited");
      if (!text.trim()) throw new HttpError(400, "the message is empty");
      return { from: n, then: unmarked(text) };
    }
    if (req.action !== "regenerate") throw new HttpError(400, "the action is delete, regenerate or edit");
    const asked = o[pool].entryPage(thread.id, { before: n + 1, roles: ["user"], limit: 1 }).entries[0];
    if (!asked || asked.n === n) throw new HttpError(400, `only ${d.name()}'s replies can be regenerated`);
    return { from: asked.n, then: userText(asked.data)! };
  });
  // Regenerate with…: the router checks the model before anything is removed, and a preview only checks it. It is
  // saved as the thread's conversation model in the held turn, so a cancelled or refused rewind leaves the thread's model alone.
  const m = req.action === "regenerate" && req.model ? req.model as { offeringId?: unknown } : undefined;
  const chosen = m && { offeringId: String(m.offeringId) };
  if (chosen) models.checkThreadList(models.callContext(user.id, pool, thread.id), "chat", [chosen]);
  if (req.preview) return removal(d, user, pool, thread.id, from).then(({ changes: _, ...plan }) => plan);
  if (then !== undefined) d.refuseWhileDraining();
  const skip = new Set(Array.isArray(req.skip) ? req.skip.map(String) : []);
  let result: Api.RewindResponse = { removed: 0, subagents: 0, pins: 0, files: 0, branches: 0, threads: 0 };
  const hosted = host.get(user.id, pool, thread.id);
  try {
    await hosted.rewind(async () => {
      if (chosen) models.setThreadModel(user.id, pool, thread.id, "chat", chosen);
      // Read before the subagents go; undo files after they've stopped writing.
      const gathered = gather(d, user, pool, thread.id, from);
      const subagents = gathered.subagents.map((s) => s.thread);
      await delegation.forgetSubagents(user.id, pool, subagents);
      for (const id of subagents) await host.forget(user.id, pool, id);
      const plan = await removalPlan(gathered);
      const undone = await applyRemoval(plan, gathered, gathered.changes, skip);
      // Child threads the removed turns started go, and those they only messaged lose those messages, before the
      // entries do: anything they report meanwhile lands in the removed range, and nothing they knew comes back.
      const reached = plan.threads.filter((t) => t.ticked && !skip.has(t.id));
      const threads = await undoThreads(d, user, pool, thread.id, reached, gathered.removed[0]?.createdAt);
      const ids = new Set(reached.map((t) => t.threadId));
      hosted.dropMarked(ids);
      d.services!.children.dropWakes(user.id, pool, thread.id, ids);
      const done = owner(d, user, (o) => o[pool].truncateThread(thread.id, from, author(user)));
      // What the Files panel did since the agent's last turn was after the removed turns began: a note of it would tell the agent about
      // the branch the rewind took away (a folder a removed command made, which the user then deleted).
      d.services!.workspace.settings(user.id).takeFileNotes(thread.id);
      // A project's threads hanging off removed messages that were kept (unticked) stay, unanchored.
      if (thread.project) d.services!.children.unanchor(user.id, pool, thread.id, from);
      result = { removed: done.removed, subagents: done.subagents.length, pins: done.pins, ...undone, threads };
      return from;
    }, then);
  } catch (err) {
    if (err instanceof Busy) throw new HttpError(409, err.message);
    throw err;
  }
  return result;
}

/**
 * Deletes a thread with its subagents' threads, and with `children` its child threads (kept as threads of their own
 * otherwise): stops their work, drops their messages and memories (all but the notes with `keepMemories`) and their files.
 * GET …/deleting says which step it is on, and a second delete of a thread on its way out is refused.
 */
async function deleteThread(d: Lyricad, user: User, pool: Pool, threadId: string, opts: { children: boolean; keepMemories: boolean }): Promise<void> {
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
    // A kept child takes copies of its files before its parent's folder, where it worked, goes; a failure stops the delete with nothing gone.
    for (const id of kept) await keepDaughterFiles(d, user, pool, id);
    step("stopping");
    // The live sessions stop side by side, then the store drops every thread in one owner view and one transaction.
    await Promise.all(doomed.map(async (id) => { await s().delegation.forget(user.id, pool, id); await s().host.forget(user.id, pool, id); }));
    for (const id of doomed) await s().children.cleanupWorktrees(user.id, pool, id, true);
    step("messages");
    // Yields first, so the dialog's next look sees this step before the store holds lyricad for it.
    await new Promise((go) => setImmediate(go));
    owner(d, user, (o) => o[pool].forgetThreads(doomed, author(user), { children: all, keepMemories: keep }));
    for (const id of doomed) s().models.forgetThread(user.id, pool, id);
    s().children.forget(user.id, pool, doomed);
    s().wakeups.forget(user.id, pool, doomed);
    s().prefs.forget(user.id, pool, doomed);
    s().projects.forget(user.id, pool, doomed);
    // A kept child is a thread of its own now: its next turn opens with its own tools and workspace.
    for (const id of kept) { s().workspace.settings(user.id).detach(id, pool); s().host.reload(user.id, pool, id); }
    step("files");
    // The thread is gone by now: a folder that can't go yet (the home locked meanwhile) is the nightly sweep's.
    try { await forgetThreadFiles(s(), user.id, pool, doomed); } catch (err) { d.log(`a forgotten thread's files are left to the sweep: ${(err as Error).name}`); }
  } finally {
    for (const id of doomed) busy.delete(id);
    if (!busy.size) deleting.delete(progress);
  }
}

/**
 * Undoes what removed turns did to child threads: deletes the ones marked "delete", and stops each one marked
 * "rewind" and removes, from the first message the parent sent it at or after `since`, everything after. Returns how
 * many it changed; one that can't be (a turn started again meanwhile) is logged by name only and left.
 */
async function undoThreads(d: Lyricad, user: User, pool: Pool, parent: string, threads: Api.PlanThread[], since: string | undefined): Promise<number> {
  let n = 0;
  for (const t of threads.filter((x) => x.action === "delete")) {
    try { await deleteThread(d, user, pool, t.threadId, { children: false, keepMemories: false }); n++; }
    catch (err) { d.log(`a thread started in removed turns was left: ${(err as Error).name}`); }
  }
  if (since === undefined) return n;
  const { host } = d.services!;
  for (const t of threads.filter((x) => x.action === "rewind")) {
    const child = host.get(user.id, pool, t.threadId);
    try {
      // Stopping keeps a message it hadn't taken yet in its stored thread, where it is found and removed with the rest.
      await child.stop();
      await child.settled();
      const from = owner(d, user, (o) => entriesFrom(o[pool], t.threadId, 1)
        .find((e) => (e.createdAt ?? "") >= since && FROM_PARENT.exec(userText(e.data) ?? "")?.[1] === parent)?.n);
      if (from === undefined) continue;
      await child.rewind(async () => { owner(d, user, (o) => o[pool].truncateThread(t.threadId, from, author(user))); return from; });
      n++;
    } catch (err) {
      d.log(`a thread messaged in removed turns was left: ${(err as Error).name}`);
    }
  }
  return n;
}

/** What removing from entry `from` would undo. Reads only. */
async function removal(d: Lyricad, user: User, pool: Pool, thread: string, from: number) {
  return removalPlan(gather(d, user, pool, thread, from));
}

/** The removed entries, their subagents (with runs and entries), pins and uploads, and where the thread's tools run. */
function gather(d: Lyricad, user: User, pool: Pool, thread: string, from: number): RemovalContext {
  const { workspace, delegation } = d.services!;
  const t = { userId: user.id, pool, threadId: thread };
  let target: RemovalContext["target"];
  try { target = workspace.targetFor(t); } catch { target = undefined; }
  const targetOf = (name: string) => {
    if (name === "sandbox") return target;
    try { return name.startsWith("ssh:") ? workspace.targetFor(t, name.slice(4)) : undefined; } catch { return undefined; }
  };
  return owner(d, user, (o) => {
    const store = o[pool];
    const subagents: RemovalContext["subagents"] = [];
    const walk = (id: string, run?: string) => {
      subagents.push({ thread: id, run, entries: entriesFrom(store, id, 1) });
      const runs = delegation.store.runs(user.id, pool, { parent: id });
      for (const c of store.listThreads({ includeHidden: true, parent: id })) walk(c.id, runs.find((x) => x.thread === c.id)?.run);
    };
    const top = delegation.store.runs(user.id, pool, { parent: thread });
    for (const id of store.subagentsSince(thread, from)) walk(id, top.find((x) => x.thread === id)?.run);
    const removed = entriesFrom(store, thread, from);
    const at = new Set(removed.map((e) => e.n));
    // A project chat's shared upload is /shared/… to its threads; that spelling is inside the chat's own, so it finds both.
    const spelled = (path: string) => (path.startsWith(`${WORKDIR}/shared/`) ? path.slice(WORKDIR.length) : path);
    const uploadsKept = new Set([...uploadsIn(removed, WORKDIR)].filter((path) => store.entriesMentioning(spelled(path)).some((m) => m.thread !== thread || !at.has(m.n))));
    // Its child threads the removed turns started (or that hang at or after `from`) are deleted; those only messaged are rewound.
    const reached = threadsReached(removed);
    const threads: RemovalContext["threads"] = [];
    for (const c of store.listThreads({ includeHidden: true, parent: thread, children: true })) {
      const anchor = d.services!.children.anchorOf(user.id, pool, c.id);
      const action = reached.started.has(c.id) || (anchor !== undefined && anchor >= from) ? "delete" : reached.messaged.has(c.id) ? "rewind" : undefined;
      if (action) threads.push({ thread: c.id, title: c.title ?? "", action });
    }
    return {
      pool, thread, removed, subagents, uploadsKept, target, targetOf, threads,
      pins: store.pins(thread).filter((p) => p.n >= from).length,
      changes: workspace.changes(user.id),
      grants: target ? workspace.grantsFor(t) : [],
    };
  });
}

/** The pools the display filters show. */
function shownPools(show: Api.Display): Pool[] {
  return (["general", "private"] as const).filter((p) => (p === "general" ? show.showGeneral : show.showPrivate));
}

/**
 * A memory with its lineage. `links` carries a title and first line for every
 * memory or thread the text, `cameFrom` and `usedIn` point at, from the pools
 * `show` shows; a general memory's detail never carries a private one's words,
 * so a private citer keeps its ID and gets no sentence.
 */
function memoryDetail(d: Lyricad, o: OwnerView, pool: Pool, id: string, show: Api.Display = DISPLAY_DEFAULTS_ALL): Api.MemoryDetail {
  const store: PoolStore = o[pool];
  const item = store.get(id, { raw: true });
  if (!item) throw new HttpError(404, `no such memory: ${id}`);
  // What cites it: a citing line shows as its page, once, with that line as the sentence.
  const own: Api.MemoryUse[] = [];
  for (const src of store.usedIn(id)) {
    const citer = store.get(src, { raw: true });
    const at = citer?.kind === "line" && citer.page ? citer.page : src;
    if (at === id || own.some((x) => x.id === at)) continue;
    const sentence = citer && sentenceCiting(citer.text, id);
    own.push({ id: at, ...(sentence ? { sentence } : {}) });
  }
  const other: Api.MemoryUse[] = pool === "general" ? o.private.usedIn(`general/${id}`).map((x) => ({ id: `private/${x}` })) : [];
  // A message came from its thread: the thread is its one source, so the browser can open it there.
  // A page's lines each show the messages they came from; together they are where the page came from.
  const sources = (item.lines ?? []).flatMap((l) => [...l.sources, ...citationsIn(l.text, pool)]);
  const cameFrom = item.kind === "entry" ? [`t:${id.slice(2, id.lastIndexOf("#"))}`] : item.kind === "page" ? [...new Set(sources)].filter((s) => s !== id) : store.cameFrom(id);
  const links: Record<string, Api.MemoryLink> = {};
  for (const ref of new Set([...citationsIn(item.text, pool), ...sources, ...cameFrom, ...own.map((x) => x.id)])) {
    const link = linkFor(o, pool, ref, show);
    if (link) links[ref] = link;
  }
  const users: Api.UserMap = Object.fromEntries(d.services!.users.all().map((u) => [u.id, { displayName: u.profile.displayName, pronouns: u.profile.pronouns }]));
  const { lines, ...rest } = item;
  return {
    item: { pool, ...rest, kind: item.kind as Api.MemoryKind, ...(alwaysRead(item) ? { always: true as const } : {}), ...(lines ? { lines: lines.map((l) => ({ ...l, revisions: store.revisionHistory(l.id, { limit: 0, offset: 0, q: "" }).total })) } : {}) },
    cameFrom,
    usedIn: [...own, ...other],
    links,
    revisions: store.revisionHistory(id, { limit: 2, offset: 0, q: "" }).entries.map((r) => ({ id: r.id, body: r.body, author: r.author, createdAt: r.createdAt })),
    users,
  };
}

/** A page every prompt of its scope reads whole: the page about the user, or a project's main page. */
const alwaysRead = (i: Pick<Item, "kind" | "id" | "project">) => i.kind === "page" && (i.id === ABOUT_USER || (!!i.project && i.id === `p:${projectSlug(i.project)}`));

/** What an ID in `pool`'s memory points at, when its pool is shown. A general reader never gets a private link. */
function linkFor(o: OwnerView, pool: Pool, ref: string, show: Api.Display): Api.MemoryLink | undefined {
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

/** No routine notes leave storage through a listing, including the user's private pool. */
function routineList(d: Lyricad, user: User, pool: Pool, threadId?: string): Api.RoutineInfo[] {
  const view = d.services!.memory.openThreadView(user.id, pool);
  try {
    if (threadId && !view.own.getThread(threadId)) throw new HttpError(404, "no such thread");
    return view.own.routines(threadId).flatMap(r => {
      const thread = view.own.getThread(r.thread);
      return thread ? [{ id: r.id, pool, threadId: thread.id, threadTitle: thread.title ?? "Untitled", title: r.title, description: r.description, newThread: r.newThread, schedule: describe(r.schedule), nextAt: r.nextAt, paused: r.paused }] : [];
    });
  } finally { view.close(); }
}

function pushInfo(d: Lyricad, user: User): Api.PushInfo {
  const store = new PushStore(d.services!.users.userDb(user.id)), settings = store.settings(), lastFailure = store.failure();
  const url = settings ? new URL(settings.url) : undefined;
  return { host: url?.host ?? "", path: url ? "/•••" : "", set: !!settings, token: !!settings?.token, link: settings?.link ?? false, ...(lastFailure ? { lastFailure } : {}) };
}

/**
 * The user's skills: list, add their own, approve or decline the agent's, remove, and export or import. Each pool's
 * skills live in that pool's database and are reached through its view; only the pools the display shows are listed or
 * changed. A project skill names its project chat, whose title the page adds.
 */
function skillRoutes(d: Lyricad, u: string): Route[] {
  const s = () => d.services!;
  const inPool = <T>(userId: string, pool: Pool, fn: (skills: SkillLibrary) => T): T => {
    const view = s().memory.openThreadView(userId, pool);
    try { return fn(view.own.skills); } finally { view.close(); }
  };
  const page = (userId: string): Api.Skills => {
    const pools = shownPools(display(d, userId)).map((p) => {
      const view = s().memory.openThreadView(userId, p);
      try {
        const skills = view.own.skills.all().map((sk) => sk.project ? { ...sk, projectTitle: view.own.getThread(sk.project)?.title } : sk);
        return { skills: skills as Api.SkillInfo[], declined: view.own.skills.declinedCalls() };
      } finally { view.close(); }
    });
    const skills = pools.flatMap((p) => p.skills);
    skills.sort((a, b) => Number(b.state === "waiting") - Number(a.state === "waiting") || a.name.localeCompare(b.name) || a.pool.localeCompare(b.pool) || (a.project ?? "").localeCompare(b.project ?? ""));
    return { skills, declined: pools.flatMap((p) => p.declined) };
  };
  /** A shown pool from the path, or 404. */
  const pool = (r: Request, userId: string): Pool => {
    const p = r.params.pool;
    if ((p !== "general" && p !== "private") || !shownPools(display(d, userId)).includes(p)) throw new HttpError(404, "not found");
    return p;
  };
  const refused = <T>(fn: () => T, status = 400): T => {
    try { return fn(); } catch (err) { throw err instanceof HttpError ? err : new HttpError(status, (err as Error).message); }
  };
  const importBody = async (r: Request): Promise<{ texts: string[]; to?: Pool }> => {
    const body = await r.json<Api.SkillsImport>();
    if (!Array.isArray(body.files) || !body.files.length) throw new HttpError(400, "files lists the files to import");
    const to = body.pool === undefined ? undefined : body.pool;
    if (to !== undefined && to !== "general" && to !== "private") throw new HttpError(400, "the pool is general or private");
    return { texts: body.files.map((f) => String(f?.text ?? "")), to };
  };
  return [
    route("GET", `${u}/skills`, (r): Api.Skills => page(d.userFor(r).id)),
    route("POST", `${u}/skills`, async (r): Promise<Api.SkillInfo> => {
      const user = d.userFor(r);
      const change = await r.json<Api.SkillChange>();
      const p = change.pool ?? "general";
      if (p !== "general" && p !== "private") throw new HttpError(400, "a skill's pool is general or private");
      return refused(() => inPool(user.id, p, (k) => k.put(change)));
    }),
    // Export and import (DESIGN.md, "Skills"): Markdown built in memory for the browser, never written here.
    route("POST", `${u}/skills/export`, (r): Api.SkillsExport => {
      const user = d.userFor(r);
      return exportSkills(shownPools(display(d, user.id)).flatMap((p) => inPool(user.id, p, (k) => k.active())));
    }),
    route("POST", `${u}/skills/import/check`, async (r): Promise<Api.SkillsImportCheck> => {
      const user = d.userFor(r);
      const { texts, to } = await importBody(r);
      const o = s().memory.openOwnerView(user.id);
      try {
        return refused(() => checkImport({ general: o.general.skills, private: o.private.skills }, texts, to));
      } finally { o.close(); }
    }),
    route("POST", `${u}/skills/import`, async (r): Promise<Api.SkillsImportResult> => {
      const user = d.userFor(r);
      const { texts, to } = await importBody(r);
      const o = s().memory.openOwnerView(user.id);
      try {
        return refused(() => importSkills({ general: o.general.skills, private: o.private.skills }, texts, to));
      } finally { o.close(); }
    }),
    route("POST", `${u}/skills/:pool/:name/approve`, async (r): Promise<Api.Skills> => {
      const user = d.userFor(r);
      const p = pool(r, user.id);
      const body = await r.json<Api.SkillApprove>();
      if (body.scope !== undefined && body.scope !== "project" && body.scope !== "universal") throw new HttpError(400, "scope is project or universal");
      refused(() => inPool(user.id, p, (k) => {
        const waiting = k.all().find((sk) => sk.state === "waiting" && sk.name === r.params.name);
        if (!waiting) throw new HttpError(404, "not found");
        if (waiting.project && body.scope === undefined) throw new HttpError(400, "Choose a project skill or a universal skill.");
        k.approve(r.params.name!, body.scope);
      }), 404);
      return page(user.id);
    }),
    route("POST", `${u}/skills/:pool/:name/decline`, (r): Api.Skills => {
      const user = d.userFor(r);
      refused(() => inPool(user.id, pool(r, user.id), (k) => k.decline(r.params.name!)), 404);
      return page(user.id);
    }),
    route("DELETE", `${u}/skills/:pool/:name`, (r): Api.Skills => {
      const user = d.userFor(r);
      inPool(user.id, pool(r, user.id), (k) => k.remove(r.params.name!));
      return page(user.id);
    }),
  ];
}

/**
 * The user's artifacts: list, open, import, add a version, restore, rename and delete. Each pool's artifacts live in
 * that pool's database and are reached through its view; only the pools the display shows are listed or reached, so a
 * hidden Private pool's artifacts answer 404. A page is served as the file viewer serves a file (file-view.ts): HTML
 * in a sandbox with an opaque origin, under its thread's internet rule. Every artifact belongs to a thread.
 */
function artifactRoutes(d: Lyricad, u: string): Route[] {
  const s = () => d.services!;
  const inPool = <T>(userId: string, pool: Pool, fn: (own: PoolStore) => T): T => {
    const view = s().memory.openThreadView(userId, pool);
    try { return fn(view.own); } finally { view.close(); }
  };
  const pool = (r: Request, userId: string): Pool => {
    const p = r.params.pool;
    if ((p !== "general" && p !== "private") || !shownPools(display(d, userId)).includes(p)) throw new HttpError(404, "not found");
    return p;
  };
  const refused = <T>(fn: () => T): T => {
    try { return fn(); } catch (err) { throw err instanceof HttpError ? err : new HttpError(err instanceof ArtifactError ? 400 : 500, (err as Error).message); }
  };
  const info = (own: PoolStore, a: Artifact): Api.ArtifactInfo => {
    const title = a.thread ? own.getThread(a.thread)?.title : undefined;
    return { ...a, ...(title ? { threadTitle: title } : {}) };
  };
  const must = (own: PoolStore, r: Request): Artifact => {
    const a = own.artifacts.get(r.params.id!);
    if (!a) throw new HttpError(404, "no such artifact");
    return a;
  };
  const versionOf = (r: Request): number | undefined => {
    const v = r.query.get("v");
    if (v === null) return undefined;
    if (!/^[1-9]\d{0,8}$/.test(v)) throw new HttpError(400, "v is a version number");
    return Number(v);
  };
  /**
   * What an imported file becomes: its kind by its name. A React component (.jsx, .tsx) is built into one page by
   * esbuild (`buildReactPage`): compiled, never run here, and refused when it imports anything but the listed packages.
   */
  const incoming = async (r: Request, title?: string): Promise<{ kind: ArtifactKind; bytes: Buffer; built?: Buffer; name: string }> => {
    const name = r.query.get("name") ?? "";
    const kind = artifactKind(name);
    if (!kind) throw new HttpError(415, "an artifact is an .html, .svg, .md, .jsx or .tsx file");
    const bytes = await r.bytes(ARTIFACT_LIMIT);
    if (bytes.includes(0)) throw new HttpError(415, "an artifact is text");
    if (kind !== "react") return { kind, bytes, name };
    try {
      const { html } = await buildReactPage(bytes.toString("utf8"), { loader: /\.tsx$/i.test(name) ? "tsx" : "jsx", title: title || titleFromName(name) });
      return { kind, bytes, built: Buffer.from(html), name };
    } catch (err) { throw new HttpError(400, `this component doesn't build: ${(err as Error).message.split("\n")[0]}`); }
  };
  return [
    route("GET", `${u}/artifacts/:pool`, (r): Api.ArtifactInfo[] => {
      const user = d.userFor(r);
      const thread = r.query.get("thread");
      if (!thread) throw new HttpError(400, "thread is the thread whose artifacts to list");
      // A project chat lists its threads' artifacts too, as its Files panel shows their folders.
      return inPool(user.id, pool(r, user.id), (own) => {
        if (!own.getThread(thread)) throw new HttpError(404, "no such thread");
        const project = own.projectThreads(thread);
        return own.artifacts.list({ threads: project[0] === thread ? project : [thread] }).map((a) => info(own, a));
      });
    }),
    route("POST", `${u}/artifacts/:pool`, async (r): Promise<Api.ArtifactInfo> => {
      const user = d.userFor(r);
      const p = pool(r, user.id);
      const { kind, bytes, built, name } = await incoming(r, r.query.get("title") ?? undefined);
      const thread = r.query.get("thread");
      if (!thread) throw new HttpError(400, "thread is the thread the artifact belongs to");
      return refused(() => inPool(user.id, p, (own) => {
        if (!own.getThread(thread)) throw new HttpError(404, "no such thread");
        return info(own, own.artifacts.create({ title: r.query.get("title") || titleFromName(name), kind, thread, bytes, ...(built ? { built } : {}), author: "user" }));
      }));
    }),
    route("GET", `${u}/artifacts/:pool/:id`, (r): Api.ArtifactDetail => {
      const user = d.userFor(r);
      return inPool(user.id, pool(r, user.id), (own) => { const a = must(own, r); return { artifact: info(own, a), versions: own.artifacts.versions(a.id) }; });
    }),
    route("GET", `${u}/artifacts/:pool/:id/view`, (r) => framed(() => {
      if (!fromLyrica(r.req.headers["sec-fetch-site"])) throw new HttpError(403, "a page can't open another page");
      const user = d.userFor(r);
      const p = pool(r, user.id);
      const { a, content } = inPool(user.id, p, (own) => { const a = must(own, r); return { a, content: own.artifacts.read(a.id, versionOf(r)) }; });
      if (!content) throw new HttpError(404, "no such version");
      const page = a.kind === "react" ? content.built : a.kind === "markdown" ? undefined : content.bytes;
      if (!page) throw new HttpError(415, "this artifact doesn't open as a page");
      const kind = a.kind === "svg" ? "svg" : "html";
      // With its thread's internet off an HTML page runs nothing, so it gets no console bridge either.
      const internet = kind !== "html" || sendsOut(s().workspace.network({ userId: user.id, pool: p, threadId: a.thread ?? "" }));
      // A built React page runs with the internet off too, sealed from the network (viewHeaders), but only in a frame:
      // opened on its own, nothing would stop it navigating away with what it holds, so there it runs nothing.
      const sealed = a.kind === "react" && !internet && r.req.headers["sec-fetch-dest"] === "iframe";
      const bytes = kind !== "html" ? page : internet ? withConsole(page) : sealed ? withConsole(page, SEAL_PRELUDE) : page;
      r.res.writeHead(200, { ...viewHeaders(kind, bytes.length, internet, sealed), vary: "Sec-Fetch-Dest" });
      r.res.end(bytes);
      return undefined;
    })),
    route("GET", `${u}/artifacts/:pool/:id/content`, (r) => {
      const user = d.userFor(r);
      const { a, content } = inPool(user.id, pool(r, user.id), (own) => { const a = must(own, r); return { a, content: own.artifacts.read(a.id, versionOf(r)) }; });
      if (!content) throw new HttpError(404, "no such version");
      const name = `${a.title.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").trim() || "artifact"}.${artifactExtension(a.kind)}`;
      r.res.writeHead(200, {
        "content-type": "text/plain; charset=utf-8", "content-length": String(content.bytes.length), "cache-control": "no-store",
        "content-disposition": `${r.query.get("download") ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(name)}`,
        "content-security-policy": "default-src 'none'; sandbox", "x-content-type-options": "nosniff",
      });
      r.res.end(content.bytes);
      return undefined;
    }),
    route("POST", `${u}/artifacts/:pool/:id/versions`, async (r): Promise<Api.ArtifactDetail> => {
      const user = d.userFor(r);
      const p = pool(r, user.id);
      const title = inPool(user.id, p, (own) => must(own, r).title);
      const { kind, bytes, built } = await incoming(r, title);
      return refused(() => inPool(user.id, p, (own) => {
        const a = must(own, r);
        if (a.kind !== kind) throw new HttpError(400, `this artifact is ${a.kind}; a new version is the same kind`);
        const next = own.artifacts.addVersion(a.id, { bytes, ...(built ? { built } : {}), author: "user" });
        return { artifact: info(own, next), versions: own.artifacts.versions(a.id) };
      }));
    }),
    route("POST", `${u}/artifacts/:pool/:id/restore`, async (r): Promise<Api.ArtifactDetail> => {
      const user = d.userFor(r);
      const p = pool(r, user.id);
      const { version } = await r.json<Api.ArtifactRestore>();
      if (!Number.isInteger(version) || version < 1) throw new HttpError(400, "version is a version number");
      return refused(() => inPool(user.id, p, (own) => {
        const a = must(own, r);
        const next = own.artifacts.restore(a.id, version, "user");
        return { artifact: info(own, next), versions: own.artifacts.versions(a.id) };
      }));
    }),
    route("PATCH", `${u}/artifacts/:pool/:id`, async (r): Promise<Api.ArtifactInfo> => {
      const user = d.userFor(r);
      const p = pool(r, user.id);
      const { title } = await r.json<Api.ArtifactRename>();
      if (typeof title !== "string") throw new HttpError(400, "title is the artifact's new title");
      return refused(() => inPool(user.id, p, (own) => info(own, own.artifacts.rename(must(own, r).id, title))));
    }),
    route("DELETE", `${u}/artifacts/:pool/:id`, (r): Api.Ok => {
      const user = d.userFor(r);
      inPool(user.id, pool(r, user.id), (own) => own.artifacts.delete(must(own, r).id));
      return { ok: true };
    }),
  ];
}

/** A plan's usage limit, while the router skips it. */
function limitOf(until: number | undefined): { limitedUntil?: string } {
  return until ? { limitedUntil: new Date(until).toISOString() } : {};
}

/** The cache's share of the input that measured it, if any did. */
function cacheHit(rows: { cached?: number; measured?: number }[]): { cacheHit?: number } {
  const measured = rows.reduce((n, x) => n + (x.measured ?? 0), 0);
  return measured ? { cacheHit: rows.reduce((n, x) => n + (x.cached ?? 0), 0) / measured } : {};
}

/** A thread's wait for a plan's usage limit, while it has one. */
function planWaitOf(w: ThreadPlanWait | undefined): { planWait?: ThreadPlanWait } {
  return w ? { planWait: w } : {};
}
