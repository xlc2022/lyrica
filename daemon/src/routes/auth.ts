// State, setup, unlock and login, and the signed-in user: their profile, display, password, linked users and proposals.

import type * as Api from "../api.ts";
import { Sessions } from "../auth.ts";
import { HttpError, route, type Route } from "../http.ts";
import { card } from "../lyricad.ts";
import { saveProfile } from "../backup.ts";
import { THREAD_SORTS, display, limited, links, me, pick } from "./shared.ts";
import type { RouteContext } from "./context.ts";

/** State, unlock, login. */
export function stateRoutes(c: RouteContext): Route[] {
  const { d, s, u } = c;
  return [
    route("GET", "/api/state", (r) => d.state(r.cookie)),
    route("POST", "/api/unlock", async (r) => {
      const { passphrase } = await r.json<Api.UnlockRequest>();
      await limited(d, [`unlock:${r.ip}`], () => d.unlock(String(passphrase ?? "")), "wrong passphrase");
      return d.state(r.cookie);
    }),
    route("POST", "/api/setup", async (r): Promise<Api.LoginResponse> => {
      const body = await r.json<Api.SetupRequest>();
      // A wrong code counts on the same limiter as a wrong passphrase.
      const { admin: user, passphraseNotSaved } = await limited(d, [`unlock:${r.ip}`], () => d.setup(body), "wrong setup code", 403);
      await d.keyAvailable(user.id);
      const { id } = d.sessions.login(r.cookie, user.id, () => false);
      r.res.setHeader("set-cookie", Sessions.setCookie(id));
      return { user: card(user), replaced: false, ...passphraseNotSaved ? { passphraseNotSaved } : {} };
    }),
    route("POST", "/api/login", async (r): Promise<Api.LoginResponse> => {
      const { login, password } = await r.json<Api.LoginRequest>();
      const keys = [`login:${String(login ?? "").trim().toLowerCase()}`, `ip:${r.ip}`];
      const check = () => limited(d, keys, () => d.login(String(login ?? ""), String(password ?? "")), "wrong login or password");
      let user = await check();
      while (!await d.keyAvailable(user.id)) user = await check();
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

  ];
}

/** The signed-in user. */
export function userRoutes(c: RouteContext): Route[] {
  const { d, s, u } = c;
  return [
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

  ];
}
