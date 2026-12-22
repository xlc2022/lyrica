import { describe, expect, it, vi } from "vitest";
import type { CallInfo, DownloadHistory, HostDownload, HistoryPage, MemoryDetail, MemoryHistory, MemoryHit, MemoryProject, SleepOverview, SleepRunInfo } from "../src/api.ts";
import { Memory, Models, Users } from "@lyrica/core";
import { freshKeyring, profile } from "../../core/test/helpers.ts";
import { HttpError, match, statusOf, type Request } from "../src/http.ts";
import type { Lyricad } from "../src/lyricad.ts";
import { apiRoutes } from "../src/routes.ts";

/** API handler tests: real encrypted stores and route validation, no listener or model calls. */
async function setup() {
  const keyring = await freshKeyring(), users = new Users(keyring);
  const ada = await users.createUser("ada", "pw", profile("Ada"), { admin: true });
  const sam = await users.createUser("sam", "pw2", profile("Sam"), { admin: false });
  await users.authenticate("ada", "pw");
  await users.authenticate("sam", "pw2");
  const memory = new Memory(keyring, users), models = new Models(keyring, users);
  const logs: string[] = [];
  const d = {
    keyring,
    services: { users, memory, models, sleep: { mode: () => "scheduled", fallback: () => true, queued: () => [] } },
    sleepTime: () => "04:00", poolSleepTime: () => "04:00",
    userFor: (r: Request) => {
      const user = users.get(r.params.userId!);
      if (!user) throw new HttpError(401, "not logged in");
      return user;
    },
    log: (line: string) => logs.push(line),
  } as unknown as Lyricad;
  const routes = apiRoutes(d);
  const client = (userId: string) => {
    const call = async <T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> => {
      const url = new URL(path, "http://fixture");
      const found = match(routes, method, url.pathname);
      if (!found || found === "method") throw new Error("no fixture route");
      if (found.params.userId !== userId) throw new Error("wrong fixture user");
      const request = { method, params: found.params, query: url.searchParams, json: async () => body } as Request;
      try { return { status: 200, body: await found.route.handler(request) as T }; }
      catch (error) { return { status: statusOf(error), body: { error: (error as Error).message } as T }; }
    };
    return {
      get: <T = unknown>(path: string) => call<T>("GET", path),
      post: <T = unknown>(path: string, body: unknown) => call<T>("POST", path, body),
      patch: <T = unknown>(path: string, body: unknown) => call<T>("PATCH", path, body),
    };
  };
  return { d, logs, rt: { ada, sam }, client, ada: client(ada.id), u: `/api/u/${ada.id}` };
}

describe("server-side history", () => {
  it("indexes the owner's logged projects and counts their pages without exposing hidden memory", async () => {
    const s = await setup();
    const view = s.d.services!.memory.openOwnerView(s.rt.ada.id);
    const author = `user:${s.rt.ada.id}` as const;
    try {
      for (const pool of ["general", "private"] as const) {
        const store = view[pool];
        const project = store.createThread({ interface: "web", title: "Boat", project: true }).id;
        const main = store.mainPage(project, author);
        store.editPage(main, { summary: `The ${pool} boat` }, author);
        store.addLine(main, "Sail on Sunday", { author });
        const other = store.createPage({ title: "Hull", summary: "Materials", project }, author);
        store.addLine(other, "Use cedar planks", { author });
        store.createPage({ title: "Outside", summary: "Outside projects" }, author);
        const quiet = store.createThread({ interface: "web", project: true, unlogged: true });
        store.mainPage(quiet.id, author);
        const hidden = store.createThread({ interface: "web", title: "Hidden", project: true });
        store.setHidden(hidden.id, true);
      }
    } finally { view.close(); }
    const path = `${s.u}/memory/projects`;
    const both = (await s.ada.get<MemoryProject[]>(path)).body;
    expect(both).toHaveLength(2);
    for (const p of both) {
      expect(p.main).toMatchObject({ title: "Boat", summary: `The ${p.pool} boat`, lines: 1 });
      expect(p.pages).toMatchObject([{ title: "Hull", summary: "Materials", lines: 1 }]);
      expect(p.updatedAt).toBe(p.pages[0]!.updatedAt);
      expect(p.lines).toBe(2);
    }
    expect(JSON.stringify(both)).not.toContain("cedar");
    await s.ada.patch(`${s.u}/me/display`, { showPrivate: false });
    const shown = (await s.ada.get<MemoryProject[]>(`${path}?q=cedar&all=1`)).body;
    expect(shown).toMatchObject([{ pool: "general", match: { snippet: expect.stringContaining("cedar") } }]);
    expect(shown[0]!.match!.page).toBe(shown[0]!.pages[0]!.id);
    await s.ada.patch(`${s.u}/me/display`, { showHidden: true });
    const withHidden = (await s.ada.get<MemoryProject[]>(path)).body;
    expect(withHidden.find((p) => p.name === "Hidden")?.main).toMatchObject({ unsaved: true, lines: 0 });
  });

  it("pages sleep metadata across pools, searches before counting, and excludes hidden pools", async () => {
    const s = await setup();
    for (const pool of ["general", "private"] as const) {
      const view = s.d.services!.memory.openThreadView(s.rt.ada.id, pool);
      try {
        for (let i = 1; i <= 24; i++) view.own.recordSleepRun("scheduled", i % 2 ? "no-activity" : "endpoint-down", `2026-09-${String(i).padStart(2, "0")}T04:00:00.000Z`);
      } finally { view.close(); }
    }
    const path = `${s.u}/sleep/history`;
    const first = (await s.ada.get<HistoryPage<SleepRunInfo>>(`${path}?limit=20`)).body;
    const next = (await s.ada.get<HistoryPage<SleepRunInfo>>(`${path}?limit=20&offset=20`)).body;
    expect(first.total).toBe(48);
    expect(first.entries).toHaveLength(20);
    expect(next.entries).toHaveLength(20);
    expect(next.entries.some((r) => first.entries.some((f) => f.id === r.id && f.pool === r.pool))).toBe(false);
    expect(first.entries[0]!.startedAt).toBe("2026-09-24T04:00:00.000Z");
    const filtered = (await s.ada.get<HistoryPage<SleepRunInfo>>(`${path}?q=ENDPOINT-down&limit=5&offset=5`)).body;
    expect(filtered.total).toBe(24);
    expect(filtered.entries).toHaveLength(5);
    expect(filtered.entries.every((r) => r.skipReason === "endpoint-down")).toBe(true);
    expect((await s.ada.get<HistoryPage<SleepRunInfo>>(`${path}?q=%25`)).body.total).toBe(0);
    expect((await s.ada.get<HistoryPage<SleepRunInfo>>(`${path}?offset=100`)).body.entries).toEqual([]);
    expect((await s.ada.get<HistoryPage<SleepRunInfo>>(`${path}?offset=${Number.MAX_SAFE_INTEGER}`)).body.entries).toEqual([]);
    const overview = (await s.ada.get<SleepOverview>(`${s.u}/sleep`)).body;
    expect(overview.runs).toHaveLength(2);
    await s.ada.patch(`${s.u}/me/display`, { showPrivate: false });
    const visible = (await s.ada.get<HistoryPage<SleepRunInfo>>(path)).body;
    expect(visible.total).toBe(24);
    expect(visible.entries.every((r) => r.pool === "general")).toBe(true);
    expect(s.logs.join("\n")).not.toContain("ENDPOINT-down");
  });

  it("pages and searches journal entries, with a one-entry preview and hidden pools excluded", async () => {
    const s = await setup();
    for (const pool of ["general", "private"] as const) {
      const view = s.d.services!.memory.openThreadView(s.rt.ada.id, pool);
      try { for (let i = 1; i <= 24; i++) view.own.addJournal(`${i % 2 ? "Pelicans" : "Harbour"} dream ${i}`, "sleep"); }
      finally { view.close(); }
    }
    const path = `${s.u}/memory/journal/history`;
    const first = (await s.ada.get<HistoryPage<MemoryHit>>(`${path}?limit=20`)).body;
    const next = (await s.ada.get<HistoryPage<MemoryHit>>(`${path}?limit=20&offset=20`)).body;
    expect(first.total).toBe(48);
    expect(first.entries).toHaveLength(20);
    expect(next.entries).toHaveLength(20);
    expect(next.entries.some((r) => first.entries.some((f) => f.id === r.id && f.pool === r.pool))).toBe(false);
    const matches = (await s.ada.get<HistoryPage<MemoryHit>>(`${path}?q=PELICANS&limit=5&offset=5`)).body;
    expect(matches.total).toBe(24);
    expect(matches.entries).toHaveLength(5);
    expect(matches.entries.every((r) => r.snippet.startsWith("Pelicans"))).toBe(true);
    expect((await s.ada.get<MemoryHit[]>(`${s.u}/memory/search?kinds=journal&limit=1`)).body).toHaveLength(1);
    expect((await s.ada.get<HistoryPage<MemoryHit>>(`${path}?pool=private`)).body.total).toBe(24);
    await s.ada.patch(`${s.u}/me/display`, { showPrivate: false });
    expect((await s.ada.get<HistoryPage<MemoryHit>>(path)).body.total).toBe(24);
    expect((await s.ada.get<HistoryPage<MemoryHit>>(`${path}?pool=private`)).body).toMatchObject({ entries: [], total: 0 });
  });

  it("lists logged messages sleep hasn't consolidated as the Recent layer, reads one as a memory with its thread under Came from, and refuses to change it", async () => {
    const s = await setup();
    const view = s.d.services!.memory.openThreadView(s.rt.ada.id, "general");
    let said = "", quiet = "";
    try {
      const t = view.own.createThread({ interface: "web", title: "Trays" });
      said = view.own.appendEntry(t.id, { piId: "a1", role: "user", data: {}, text: "Water the trays on Sunday." }, "2026-10-13T10:00:00.000Z");
      view.own.appendEntry(t.id, { piId: "a2", role: "assistant", data: {}, text: "Noted: Sunday." }, "2026-10-13T10:00:01.000Z");
      view.own.appendEntry(t.id, { piId: "a3", role: "toolResult", data: {}, text: "ok" }, "2026-10-13T10:00:02.000Z");
      // A turn of the agent's that only calls a tool is left out; one with words and a call shows only the words.
      const call = { type: "toolCall", name: "bash", arguments: { command: "ls /trays" } };
      view.own.appendEntry(t.id, { piId: "a5", role: "assistant", data: { type: "message", message: { role: "assistant", content: [call] } }, text: 'bash({"command":"ls /trays"})' }, "2026-10-13T10:00:02.100Z");
      view.own.appendEntry(t.id, { piId: "a6", role: "assistant", data: { type: "message", message: { role: "assistant", content: [{ type: "text", text: "Checking the trays." }, call] } }, text: 'Checking the trays.\nbash({"command":"ls /trays"})' }, "2026-10-13T10:00:02.200Z");
      // A parent's message to this thread is stored as a user turn, but it is the agent's, not a person's: not in Recent.
      view.own.appendEntry(t.id, { piId: "a4", role: "user", data: {}, text: "[From t:general/web%2Fp1]\n\nMind the seedlings too." }, "2026-10-13T10:00:03.000Z");
      const u = view.own.createThread({ interface: "web", title: "Quiet", unlogged: true });
      quiet = view.own.appendEntry(u.id, { piId: "u1", role: "user", data: {}, text: "Not for the index." }, "2026-10-13T11:00:00.000Z");
    } finally { view.close(); }
    const recent = (await s.ada.get<MemoryHit[]>(`${s.u}/memory/search?kinds=entry`)).body;
    // Newest first; what a person or the agent said, never a tool's result or an unlogged thread's words.
    expect(recent.map((h) => [h.kind, h.snippet])).toEqual([["entry", "Checking the trays."], ["entry", "Noted: Sunday."], ["entry", "Water the trays on Sunday."]]);
    expect(recent[1]!.origin).toBe("lyrica");
    expect(recent[2]!.origin).toBe("user");
    const paged = (await s.ada.get<MemoryHit[]>(`${s.u}/memory/search?kinds=entry&before=${encodeURIComponent(recent[1]!.updatedAt!)}`)).body;
    expect(paged.map((h) => h.id)).toEqual([said]);
    // Oldest first, paged forwards from the last row's time.
    const oldest = (await s.ada.get<MemoryHit[]>(`${s.u}/memory/search?kinds=entry&sort=oldest&limit=1`)).body;
    expect(oldest.map((h) => h.id)).toEqual([said]);
    const later = (await s.ada.get<MemoryHit[]>(`${s.u}/memory/search?kinds=entry&sort=oldest&after=${encodeURIComponent(oldest[0]!.updatedAt!)}`)).body;
    expect(later.map((h) => h.snippet)).toEqual(["Noted: Sunday.", "Checking the trays."]);
    const detail = (await s.ada.get<MemoryDetail>(`${s.u}/memory/general/${encodeURIComponent(said)}`)).body;
    expect(detail.item).toMatchObject({ kind: "entry", text: "Water the trays on Sunday.", pool: "general" });
    expect(detail.cameFrom).toEqual([`t:${said.slice(2, said.lastIndexOf("#"))}`]);
    expect(detail.links[detail.cameFrom[0]!]).toMatchObject({ kind: "thread", title: "Trays" });
    expect(detail.revisions).toEqual([]);
    expect((await s.ada.get(`${s.u}/memory/general/${encodeURIComponent(quiet)}`)).status).toBe(404);
    expect((await s.ada.patch(`${s.u}/memory/general/${encodeURIComponent(said)}`, { text: "changed" })).status).toBe(405);
  });

  it("returns the current and earlier revision in details, searches and pages all versions, and restores an older result", async () => {
    const s = await setup();
    const view = s.d.services!.memory.openThreadView(s.rt.ada.id, "private");
    try { view.own.putWake("Initial wake", "sleep"); } finally { view.close(); }
    const path = `${s.u}/memory/private/wake`;
    for (let i = 1; i <= 24; i++) await s.ada.patch(path, { text: `${i % 2 ? "Pelicans" : "Harbour"} version ${i}` });
    const detail = (await s.ada.get<MemoryDetail>(path)).body;
    expect(detail.revisions).toHaveLength(2);
    expect(detail.revisions[0]!.body.text).toBe("Harbour version 24");
    const first = (await s.ada.get<MemoryHistory>(`${path}/history?limit=20`)).body;
    const next = (await s.ada.get<MemoryHistory>(`${path}/history?limit=20&offset=20`)).body;
    expect(first.total).toBe(25);
    expect(first.entries).toHaveLength(20);
    expect(next.entries).toHaveLength(5);
    expect(first.entries[0]!.id).toBe(detail.revisions[0]!.id);
    const matches = (await s.ada.get<MemoryHistory>(`${path}/history?q=PELICANS&limit=5&offset=5`)).body;
    expect(matches.total).toBe(12);
    expect(matches.entries).toHaveLength(5);
    expect(matches.entries.every((r) => r.body.text.startsWith("Pelicans"))).toBe(true);
    const restored = (await s.ada.post<MemoryDetail>(`${path}/restore`, { revision: matches.entries[0]!.id })).body;
    expect(restored.item.text).toBe(matches.entries[0]!.body.text);
    expect((await s.ada.get<MemoryHistory>(`${path}/history?q=absent`)).body).toMatchObject({ total: 0, entries: [] });
    await s.ada.patch(`${s.u}/me/display`, { showPrivate: false });
    expect((await s.ada.get(`${path}/history`)).status).toBe(404);
    expect(s.logs.join("\n")).not.toContain("Pelicans");
  });

  it("pages and searches call metadata without model requests", async () => {
    const s = await setup(), models = s.d.services!.models;
    const user = s.d.services!.users.get(s.rt.ada.id)!;
    const endpoint = models.addEndpoint(user, { name: "fixture", kind: "local", baseUrl: "http://127.0.0.1:1/v1" });
    const offering = models.addModel(user, endpoint.id, { modelId: "fixture-model", tools: true });
    models.setColumnTask(user.id, "private", "chat", { offeringId: offering.id });
    const resolution = models.resolve("chat", { userId: user.id, pool: "private", localOnly: true });
    for (let i = 0; i < 25; i++) models.recordCall(user.id, { pool: i % 2 ? "private" : "general", threadId: `fixture-${i}`, task: "chat", resolution, note: i % 2 ? "fallback fixture" : "ordinary" });
    const path = `${s.u}/models/calls/history`;
    const first = (await s.ada.get<HistoryPage<CallInfo>>(`${path}?limit=20`)).body;
    const next = (await s.ada.get<HistoryPage<CallInfo>>(`${path}?limit=20&offset=20`)).body;
    expect(first.total).toBe(25);
    expect(first.entries[0]!.threadId).toBe("fixture-24");
    expect(next.entries).toHaveLength(5);
    expect((await s.ada.get<HistoryPage<CallInfo>>(`${path}?q=FALLBACK`)).body.total).toBe(12);
    // More than the former preview window's worth of private calls cannot hide the newest visible general call.
    for (let i = 0; i < 25; i++) models.recordCall(user.id, { pool: "private", threadId: `private-fixture-${i}`, task: "chat", resolution });
    await s.ada.patch(`${s.u}/me/display`, { showPrivate: false });
    const visible = (await s.ada.get<HistoryPage<CallInfo>>(`${path}?limit=1`)).body;
    expect(visible.total).toBe(13);
    expect(visible.entries[0]!.threadId).toBe("fixture-24");
  });

  it("restricts a project’s call history to its visible pool when thread IDs overlap", async () => {
    const s = await setup(), models = s.d.services!.models;
    const user = s.d.services!.users.get(s.rt.ada.id)!;
    const view = s.d.services!.memory.openThreadView(user.id, "general");
    let id: string;
    try { id = view.own.createThread({ interface: "web", project: true }).id; }
    finally { view.close(); }
    const endpoint = models.addEndpoint(user, { name: "fixture", kind: "local", baseUrl: "http://127.0.0.1:1/v1" });
    const offering = models.addModel(user, endpoint.id, { modelId: "fixture-model", tools: true });
    models.setColumnTask(user.id, "private", "chat", { offeringId: offering.id });
    const resolution = models.resolve("chat", { userId: user.id, pool: "private", localOnly: true });
    for (const pool of ["general", "private"] as const) models.recordCall(user.id, { pool, threadId: id!, task: "chat", resolution });
    const path = `${s.u}/models/calls/history?project=${encodeURIComponent(id!)}&pool=general`;
    const result = await s.ada.get<HistoryPage<CallInfo>>(path);
    expect(result.status).toBe(200);
    expect(result.body.total).toBe(1);
    expect(result.body.entries.map(c => c.pool)).toEqual(["general"]);
    await s.ada.patch(`${s.u}/me/display`, { showGeneral: false });
    expect((await s.ada.get(path)).status).toBe(404);
  });

  it("pages finished downloads across manageable hosts and bounds each queue preview", async () => {
    const s = await setup(), models = s.d.services!.models;
    const user = s.d.services!.users.get(s.rt.ada.id)!;
    const endpoint = models.addEndpoint(user, { name: "fixture", kind: "local", baseUrl: "http://127.0.0.1:1/v1" });
    const entries: HostDownload[] = Array.from({ length: 25 }, (_, i) => ({
      id: `download-${i}`, source: "url", repo: null, url: null, path: `lyrica/url/example.org/model-${i}.gguf`,
      state: i === 24 ? "downloading" : i % 2 ? "done" : "failed", size: 100, received: 100,
      verified: true, error: null, startedAt: `2026-09-${String(i + 1).padStart(2, "0")}T04:00:00.000Z`,
    }));
    const endpoints = vi.spyOn(models, "endpoints").mockReturnValue([{ ...endpoint, api: "host" }, { ...endpoint, id: "shared-fixture", api: "host", shared: true }]);
    const downloads = vi.spyOn(models, "downloads").mockResolvedValue({ downloads: entries });
    try {
      const path = `${s.u}/models/downloads/history`;
      const first = (await s.ada.get<DownloadHistory>(`${path}?limit=20`)).body;
      const next = (await s.ada.get<DownloadHistory>(`${path}?offset=20&limit=20`)).body;
      expect(first.total).toBe(48);
      expect(first.entries).toHaveLength(20);
      expect(next.entries).toHaveLength(20);
      expect(first.entries[0]!.download.id).toBe("download-23");
      expect(next.entries.some((r) => first.entries.some((x) => x.endpointId === r.endpointId && x.download.id === r.download.id))).toBe(false);
      const matches = (await s.ada.get<DownloadHistory>(`${path}?q=DONE&limit=5&offset=5`)).body;
      expect(matches.total).toBe(24);
      expect(matches.entries).toHaveLength(5);
      expect(matches.entries.every((r) => r.download.state === "done")).toBe(true);
      const preview = (await s.ada.get<{ downloads: HostDownload[]; finishedTotal: number }>(`${s.u}/hosts/${endpoint.id}/downloads?preview=1`)).body;
      expect(preview.finishedTotal).toBe(24);
      // The running download-24, then the 20 newest finished ones, download-23 down to download-4.
      expect(preview.downloads.map((d) => d.id)).toEqual(["download-24", ...Array.from({ length: 20 }, (_, k) => `download-${23 - k}`)]);
      // One host that is off doesn't take the others' history with it.
      downloads.mockImplementation(async (_user, id) => { if (id === "shared-fixture") throw new Error("the host didn't answer"); return { downloads: entries }; });
      expect((await s.ada.get<DownloadHistory>(path)).body.total).toBe(24);
      downloads.mockResolvedValue({ downloads: entries });
      const sam = s.client(s.rt.sam.id);
      downloads.mockClear();
      const own = (await sam.get<DownloadHistory>(`/api/u/${s.rt.sam.id}/models/downloads/history`)).body;
      expect(own.total).toBe(24);
      expect(downloads).toHaveBeenCalledTimes(1);
      expect(downloads).toHaveBeenCalledWith(expect.objectContaining({ id: s.rt.sam.id }), endpoint.id);
    } finally { endpoints.mockRestore(); downloads.mockRestore(); }
  });

  it("rejects invalid bounds on each history API", async () => {
    const s = await setup();
    for (const suffix of ["sleep/history", "models/calls/history", "models/downloads/history", "memory/general/wake/history", "memory/journal/history"]) {
      for (const query of ["limit=0", "limit=101", "offset=-1", "offset=1.5", "limit=NaN", `q=${"x".repeat(201)}`]) {
        expect((await s.ada.get(`${s.u}/${suffix}?${query}`)).status).toBe(400);
      }
    }
  });
});
