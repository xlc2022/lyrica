// Skills (DESIGN.md, "Skills").

import type { SkillLibrary } from "@lyrica/core";
import { DraftReplaced, exportSkills, importSkills, checkImport, type Pool } from "@lyrica/core";
import type * as Api from "../api.ts";
import { HttpError, route, type Request, type Route } from "../http.ts";
import type { Lyricad } from "../lyricad.ts";
import { display, shownPools, skillCaution } from "./shared.ts";

/**
 * The user's skills: list, add their own, approve or decline the agent's, remove, and export or import. Each pool's
 * skills live in that pool's database and are reached through its view; only the pools the display shows are listed or
 * changed. A project skill names its project chat, whose title the page adds.
 */
export function skillRoutes(d: Lyricad, u: string): Route[] {
  const s = () => d.services!;
  const inPool = <T>(userId: string, pool: Pool, fn: (skills: SkillLibrary) => T): T => {
    const view = s().memory.openThreadView(userId, pool);
    try { return fn(view.own.skills); } finally { view.close(); }
  };
  const page = (userId: string): Api.Skills => {
    const pools = shownPools(display(d, userId)).map((p) => {
      const view = s().memory.openThreadView(userId, p);
      try {
        const local = new Set(p === "general" ? s().models.localOnlyThreads(userId) : []);
        const skills = view.own.skills.all().map((sk) => {
          const caution = skillCaution(view.own.skills, sk, local);
          return { ...sk, ...(sk.project ? { projectTitle: view.own.getThread(sk.project)?.title } : {}), ...(caution ? { caution } : {}) };
        });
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
    try { return fn(); } catch (err) { throw err instanceof HttpError ? err : new HttpError(err instanceof DraftReplaced ? 409 : status, (err as Error).message); }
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
        k.approve(r.params.name!, body.scope, body.call);
      }), 404);
      return page(user.id);
    }),
    route("POST", `${u}/skills/:pool/:name/decline`, async (r): Promise<Api.Skills> => {
      const user = d.userFor(r);
      const p = pool(r, user.id);
      const body = await r.json<Api.SkillDecline>();
      refused(() => inPool(user.id, p, (k) => k.decline(r.params.name!, body.call)), 404);
      return page(user.id);
    }),
    route("DELETE", `${u}/skills/:pool/:name`, (r): Api.Skills => {
      const user = d.userFor(r);
      inPool(user.id, pool(r, user.id), (k) => k.remove(r.params.name!));
      return page(user.id);
    }),
  ];
}
