// What every route module gets from apiRoutes: lyricad, its services and the closures over them that were apiRoutes' own.

import { FilesRefused, HomeFileMissing, ChangesUnavailable, type ExecutionTarget } from "@lyrica/core";
import type * as Api from "../api.ts";
import { HttpError, type Request } from "../http.ts";
import type { Lyricad, Services } from "../lyricad.ts";
import { deletingOf, owner, poolOf, threadOf } from "./shared.ts";

/** What apiRoutes' sections share: lyricad and the closures over its services. */
export type RouteContext = ReturnType<typeof routeContext>;

export function routeContext(d: Lyricad) {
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

  return { d, deleting, s, files, withOrigins, changesOf, checkoutIn, unavailable, refused, u, t, imageUser, imageFile };
}
