// Deleting a thread (docs/memory.md, "Deletion"; principle 1): nothing of it is
// left in user.db or its pool, whatever table a later change adds.
import { connect } from "node:net";
import { describe, expect, it, vi } from "vitest";
import type { Borrowed, Db } from "@lyrica/core";
import { lineOn } from "../../core/test/helpers.ts";
import { fakeOpenAI } from "../../core/test/fake-openai.ts";
import type { ThreadEvent, ThreadSummary } from "../src/api.ts";
import { browser, daemon, enc, localModel, login, runtime } from "./helpers.ts";

/** Every table and column of `db` that still holds `needle`, as `table.column`. */
function holding(db: Borrowed, needle: string): string[] {
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map((r) => r.name);
  return tables.flatMap((t) => (db.prepare(`SELECT name FROM pragma_table_info('${t}')`).all() as { name: string }[])
    .filter(({ name }) => (db.prepare(`SELECT count(*) AS n FROM "${t}" WHERE instr(CAST("${name}" AS TEXT), ?) > 0`).get(needle) as { n: number }).n > 0)
    .map(({ name }) => `${t}.${name}`));
}

describe("deleting a thread", () => {
  it("writes nothing more to a view of it that no longer reads", async () => {
    const rt = await runtime();
    const { base, d } = await daemon(rt);
    await browser(base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(base, "ada", "pw");
    const thread = (await ada.post<ThreadSummary>(`/api/u/${rt.ada.id}/threads`, { pool: "general" })).body;
    const path = `/api/u/${rt.ada.id}/threads/general/${enc(thread.id)}`;
    const errors: string[] = [];
    const caught = (err: NodeJS.ErrnoException) => { errors.push(err.code ?? err.message); };
    process.on("uncaughtException", caught);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { hostname, port } = new URL(base);
    const phone = connect(Number(port), hostname);
    try {
      phone.on("error", () => {});
      await new Promise<void>((resolve) => { phone.once("data", () => { phone.pause(); resolve(); }); phone.write(`GET ${path}/events HTTP/1.1\r\nHost: ${new URL(base).host}\r\nCookie: ${ada.cookie}\r\n\r\n`); });
      const hosted = d.services!.host.get(rt.ada.id, "general", thread.id);
      for (let i = 0; i < 90; i++) hosted.publish({ type: "received", text: "x".repeat(100_000) });
      expect((await ada.del(path)).status).toBe(200);
      vi.advanceTimersByTime(60_000);
      await new Promise((resolve) => setImmediate(resolve));
      expect(errors).toEqual([]);
    } finally { phone.destroy(); vi.useRealTimers(); process.off("uncaughtException", caught); }
  });

  it("leaves no row naming it in user.db or its pool", async () => {
    const rt = await runtime();
    const { base, d } = await daemon(rt);
    await browser(base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(base, "ada", "pw");
    const model = await fakeOpenAI({ label: "local", models: [{ id: "qwen3.8-27b" }] });
    await localModel(ada, rt.ada.id, model.baseUrl);
    const u = `/api/u/${rt.ada.id}`;
    const thread = (await ada.post<ThreadSummary>(`${u}/threads`, { pool: "general", title: "Miso the cat" })).body;
    const path = `${u}/threads/general/${enc(thread.id)}`;
    // A turn, its settings, a pin, a note from the Files panel and a held approval: rows in both databases.
    model.reply({ text: "Hello, Ada." });
    const stream = ada.events(`${path}/events`);
    await stream.ready;
    await ada.post(`${path}/messages`, { text: "my cat Miso is ill" });
    await stream.until((e: ThreadEvent) => e.type === "turn_end");
    stream.close();
    expect((await ada.call("PATCH", `${path}/settings`, { code: true })).status).toBe(200);
    await ada.put(`${path}/pin`, {});
    const settings = d.services!.workspace.settings(rt.ada.id);
    settings.noteFiles(thread.id, "added", ["notes/miso.md"]);
    settings.grantHeld(thread.id, "bash:ls");
    // The agent's write record, while the home isn't mounted: the record goes at once, a snapshot at the sweep.
    d.services!.workspace.changes(rt.ada.id).record("general", thread.id, { toolCall: "c1", target: "sandbox", path: "/workspace/miso.md", before: undefined, after: "x" });

    const userDb = () => d.services!.users.userDb(rt.ada.id);
    const poolDb = () => {
      const o = d.services!.memory.openOwnerView(rt.ada.id);
      return { db: (o.general as unknown as { db: Db }).db, close: () => o.close() };
    };
    const before = userDb();
    const p = poolDb();
    try {
      expect(holding(before, thread.id).length).toBeGreaterThan(3);
      expect(holding(p.db, thread.id)).toContain("entries.thread");
    } finally { p.close(); }

    expect((await ada.del(path)).status).toBe(200);
    const after = userDb();
    const q = poolDb();
    try {
      expect(holding(after, thread.id)).toEqual([]);
      expect(holding(q.db, thread.id)).toEqual([]);
      expect(holding(q.db, "Miso")).toEqual([]);
      expect(holding(q.db, "miso")).toEqual([]);
    } finally { q.close(); }
  });

  it("keeps a deleted local-only thread's words from cloud models while memory holds any, and forgets the switch otherwise", async () => {
    const rt = await runtime();
    const { base, d } = await daemon(rt);
    await browser(base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(base, "ada", "pw");
    const { models, memory } = d.services!;
    const make = async (text: string) => {
      const { id } = (await ada.post<ThreadSummary>(`/api/u/${rt.ada.id}/threads`, { pool: "general" })).body;
      models.setLocalOnly(rt.ada.id, "general", id, true);
      const view = memory.openThreadView(rt.ada.id, "general");
      try {
        const entry = view.own.appendEntry(id, { piId: "a1", role: "user", data: { type: "message" }, text });
        return { id, line: lineOn(view.own, text, text, { thread: id, entry }) };
      } finally { view.close(); }
    };
    const kept = await make("The settlement is 90,000"), gone = await make("The lawyer is Kit");
    expect((await ada.call("DELETE", `/api/u/${rt.ada.id}/threads/general/${enc(kept.id)}`, { keepMemories: true })).status).toBe(200);
    expect((await ada.call("DELETE", `/api/u/${rt.ada.id}/threads/general/${enc(gone.id)}`, {})).status).toBe(200);
    expect(models.localOnlyThreads(rt.ada.id)).toEqual([kept.id]);
    const view = memory.openThreadView(rt.ada.id, "general");
    try {
      expect(view.own.get(kept.line)).toBeDefined();
      expect(view.own.unembedded("cloud", 10, models.localOnlyThreads(rt.ada.id))).toEqual([]);
    } finally { view.close(); }
  });

  it("sweeps the settings an older release left for threads that are gone, and keeps a live thread's", async () => {
    const rt = await runtime();
    const { base, d } = await daemon(rt);
    await browser(base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(base, "ada", "pw");
    const thread = (await ada.post<ThreadSummary>(`/api/u/${rt.ada.id}/threads`, { pool: "general" })).body;
    const settings = d.services!.workspace.settings(rt.ada.id);
    settings.setThread("web/gone", "general", { webSearch: false });
    settings.noteFiles("web/gone", "added", ["a.md"]);
    expect((await d.sweepUser(rt.ada.id)).records).toBe(2);
    const db = d.services!.users.userDb(rt.ada.id);
    expect(holding(db, "web/gone")).toEqual([]);
    expect(holding(db, thread.id)).toEqual(["thread_workspaces.thread_id"]);
  });
});
