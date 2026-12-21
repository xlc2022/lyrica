// Sleep: runs, items and starting a night by hand.

import type { OwnerView, Pool, SleepItem, SleepRunRecord, User } from "@lyrica/core";
import type * as Api from "../api.ts";
import { HttpError, route, type Route } from "../http.ts";
import { OPENING } from "@lyrica/extension";
import type { Lyricad } from "../lyricad.ts";
import { historyQuery } from "../history.ts";
import { display, owner, poolOf, shownPools, startSleep } from "./shared.ts";
import { summary } from "./thread-helpers.ts";
import type { RouteContext } from "./context.ts";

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

/** Sleep: runs, items, /sleep. */
export function sleepRoutes(c: RouteContext): Route[] {
  const { d, s, u } = c;
  return [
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

  ];
}
