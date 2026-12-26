// Export and import of threads, memory and settings.

import type * as Api from "../api.ts";
import { HttpError, route, sendStream, type Request, type Route } from "../http.ts";
import { notifications } from "../notifications.ts";
import { checkLyricaFile, exportCounting, exportInfo, importingOf, importLyricaFile, lyricaFile, threadMarkdown } from "../transfer.ts";
import { importSettings, SETTINGS_FILE_LIMIT, settingsFile, settingsInfo } from "../backup.ts";
import { checkPool, display, owner, poolOf, threadOf } from "./shared.ts";
import { summary } from "./thread-helpers.ts";
import type { RouteContext } from "./context.ts";

/** Export and import (daemon/src/transfer.ts): built in memory and streamed; nothing is written or logged here. */
export function transferRoutes(c: RouteContext): Route[] {
  const { d, s, u, t } = c;
  return [
    route("GET", `${t}/export`, (r): Promise<Api.ThreadExportInfo> => exportInfo(d, d.userFor(r), poolOf(r), r.params.threadId!)),
    route("GET", `${t}/export/counting`, (r): Api.ThreadExportCounting => exportCounting(d.userFor(r), poolOf(r), r.params.threadId!)),
    route("POST", `${t}/export/markdown`, (r): Api.ThreadMarkdown => threadMarkdown(d, d.userFor(r), poolOf(r), r.params.threadId!)),
    // A GET, so the browser saves it as it arrives: a file with a thread's clips in it is too large to hold in a page.
    route("GET", `${t}/export/lyrica`, async (r) => {
      const user = d.userFor(r);
      const on = (name: keyof Api.ThreadExportOptions) => r.query.get(name) !== "0";
      const opts = { memories: on("memories"), files: on("files"), children: on("children") };
      if (r.query.get("check") === "1") {
        await checkLyricaFile(d, user, poolOf(r), r.params.threadId!, opts);
        return { ok: true };
      }
      const file = await lyricaFile(d, user, poolOf(r), r.params.threadId!, opts);
      r.res.writeHead(200, {
        "content-type": "application/gzip", "cache-control": "no-store", "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
        "content-security-policy": "default-src 'none'", "x-content-type-options": "nosniff",
      });
      sendStream(file.stream, r.res);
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

  ];
}
