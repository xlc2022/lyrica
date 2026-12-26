// Administration: users, the passphrase, the agent's name, status, updates, web access and web search, the tailnet, sleep and memory use, wipes and persona proposals.

import {
  AuthError, PRONOUN_PRESETS, botChecks, setBotChecks, mullvadConfig, setMullvadConfig, searxngThroughMullvad,
  setSearxngThroughMullvad, searxngAddress, searxngStatus, searxngView, setSearxngAddress, kiwixAddress, kiwixStatus,
  setKiwixAddress, forgetKiwixBooks,
} from "@lyrica/core";
import type * as Api from "../api.ts";
import { fromLoopback, HttpError, route, type Request, type Route } from "../http.ts";
import { card, type Lyricad } from "../lyricad.ts";
import { readUnitsStale, writeRequest } from "../updates.ts";
import { factsWindow, modelFacts } from "../model-facts.ts";
import { memoryUse } from "../memory-use.ts";
import { checkPool, display, limited, owner, pick, shownPools, target, updates } from "./shared.ts";
import type { RouteContext } from "./context.ts";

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
 * A change that would cut off the request asking for it, when it came through the server's own tailnet address: by
 * `tailscale serve`, or by the built-in Caddy, which the harness's tailscaled hands every tailnet browser as 127.0.0.1.
 */
function notOverTailnet(d: Lyricad, r: Request, what: string): void {
  const caddy = d.services!.web.view().mode === "builtin" && r.req.headers["x-forwarded-for"] !== undefined && fromLoopback(r.ip);
  if (r.via === "tailnet" || caddy) throw new HttpError(409, `${what} from ${d.name()}'s tailnet address would cut this connection; do it over the LAN or on the machine`);
}

/** Web access leaves the tailnet: its mode goes to Direct if that's still listening, else off; beside Built-in, Tailnet alone goes off. */
async function offTailnet(d: Lyricad): Promise<void> {
  const { web } = d.services!;
  if (web.view().mode === "tailnet") await web.set({ mode: d.external.direct() ? "direct" : "off" });
  else await web.dropTailnet();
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

/** Administrators. */
export function adminRoutes(c: RouteContext): Route[] {
  const { d, s, u } = c;
  return [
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
      return { ...done, busy: wipeBusy(d, done.busy) };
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
      return { ...done, busy: wipeBusy(d, done.busy) };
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
      if (!join.leave) {
        const now = await s().tailnet.join(join);
        await s().web.followTailnet(true);
        return now;
      }
      notOverTailnet(d, r, "Connecting to another tailnet");
      try {
        return await s().tailnet.join(join);
      } finally {
        // Joined or not, the old tailnet is left once its name is gone, and Web access over it with it.
        const on = s().web.view().tailnet?.dnsName;
        if (on && (await s().tailnet.status()).dnsName !== on) await offTailnet(d);
      }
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
      await offTailnet(d);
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
