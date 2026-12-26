// Thread and project export and import (docs/daemon.md, "Export and import of threads and projects"): a Lyrica file brings a thread back as it
// was, a private file lands only in Private, local-only and "Do not log" survive, a file that was cut off or
// changed leaves nothing, and Markdown is the conversation alone.
import { PassThrough } from "node:stream";
import { gunzipSync, gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import type { Lyricad } from "../src/lyricad.ts";
import type { LyricaFileHeader, ThreadExportInfo, ThreadImported, ThreadMarkdown, ThreadSummary } from "../src/api.ts";
import { importLyricaFile } from "../src/transfer.ts";
import { browser, daemon, enc, login, runtime } from "./helpers.ts";
import { lineOn } from "../../core/test/helpers.ts";
import { homeRunnable } from "../../core/test/tools.ts";

type Pool = "general" | "private";
const octets = { "content-type": "application/octet-stream" };

async function setup() {
  const rt = await runtime();
  const { d, base, logs } = await daemon(rt);
  await browser(base).post("/api/unlock", { passphrase: "passphrase" });
  const ada = await login(base, "ada", "pw");
  const sam = await login(base, "sam", "pw2");
  const u = `/api/u/${rt.ada.id}`;
  const owner = <T>(userId: string, fn: (o: ReturnType<Lyricad["services"] extends infer S ? S extends { memory: { openOwnerView(id: string): infer O } } ? () => O : never : never>) => T): T => {
    const o = d.services!.memory.openOwnerView(userId);
    try { return fn(o as never); } finally { o.close(); }
  };
  const say = (pool: Pool, thread: string, role: "user" | "assistant", text: string, id: string, parentId: string | null) =>
    owner(rt.ada.id, (o) => o[pool].appendEntry(thread, { piId: id, role, data: { type: "message", id, parentId, message: { role, content: [{ type: "text", text }] } }, text }));
  const lyrica = async (pool: Pool, id: string, opts = { memories: true, files: false, children: true }) => (await ada.bytes("GET", `${u}/threads/${pool}/${enc(id)}/export/lyrica?memories=${+opts.memories}&files=${+opts.files}&children=${+opts.children}`)).bytes;
  const lines = (file: Buffer) => gunzipSync(file).toString("utf8").trimEnd().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
  return { rt, d, logs, ada, sam, u, su: `/api/u/${rt.sam.id}`, owner, say, lyrica, lines };
}

describe("thread export and import", () => {
  it("a Lyrica file brings a deleted thread back under its own ID, with each message's flag and what the agent learned", async () => {
    const { rt, d, logs, ada, u, owner, say, lyrica, lines } = await setup();
    const t = (await ada.post<ThreadSummary>(`${u}/threads`, { pool: "general", title: "Garden plans" })).body;
    const first = say("general", t.id, "user", "The tomatoes go in the south bed.", "u1", null);
    owner(rt.ada.id, (o) => o.general.setUnlogged(t.id, true));
    say("general", t.id, "user", "My neighbour's password is hunter2.", "u2", "u1");
    owner(rt.ada.id, (o) => o.general.setUnlogged(t.id, false));
    say("general", t.id, "assistant", "South bed it is.", "a1", "u2");
    const view = d.services!.memory.openThreadView(rt.ada.id, "general");
    const note = lineOn(view.own, "Garden", "Tomatoes go in the south bed", { thread: t.id, entry: first });
    view.close();
    d.services!.models.setLocalOnly(rt.ada.id, "general", t.id, true);

    const info = (await ada.get<ThreadExportInfo>(`${u}/threads/general/${enc(t.id)}/export`)).body;
    expect(info).toMatchObject({ kind: "thread", private: false, localOnly: true, children: 0, memories: 1 });
    const file = await lyrica("general", t.id);
    const header = lines(file)[0] as unknown as LyricaFileHeader & { t: string };
    expect(header).toMatchObject({ t: "lyrica", format: 2, kind: "thread", pool: "general", root: t.id, title: "Garden plans", whole: true, localOnly: true, user: rt.ada.id, threads: 1, messages: 3, memories: 1 });
    expect(lines(file).at(-1)).toMatchObject({ t: "end", lines: lines(file).length - 1 });

    expect((await ada.del(`${u}/threads/general/${enc(t.id)}`)).status).toBe(200);
    expect(owner(rt.ada.id, (o) => o.general.get(note!))).toBeUndefined();
    const back = await ada.call<ThreadImported>("POST", `${u}/threads/import`, file, octets);
    expect(back.status).toBe(200);
    expect(back.body).toMatchObject({ threads: 1, memories: 1, thread: { id: t.id, title: "Garden plans", pool: "general" } });
    owner(rt.ada.id, (o) => {
      expect(o.general.wholeEntries(t.id).map((e) => [e.n, e.unlogged])).toEqual([[1, false], [2, true], [3, false]]);
      expect(o.general.search("neighbour password").length).toBe(0);
      expect(o.general.get("p:garden")!.lines).toMatchObject([{ origin: "lyrica", text: "Tomatoes go in the south bed" }]);
    });
    // Kept off the cloud as it was, and nothing of it was logged on the way.
    expect(d.services!.models.callContext(rt.ada.id, "general", t.id).localOnly).toBe(true);
    expect(logs.join("\n")).not.toMatch(/tomatoes|hunter2/i);
    // A second import of the same file is a second copy under a new ID.
    const again = (await ada.call<ThreadImported>("POST", `${u}/threads/import`, file, octets)).body;
    expect(again.thread.id).not.toBe(t.id);
    expect(d.services!.models.callContext(rt.ada.id, "general", again.thread.id).localOnly).toBe(true);
  });

  it("a private file is imported only into Private, by its owner or anyone it is given to", async () => {
    const { rt, ada, sam, u, su, owner, say, lyrica } = await setup();
    const t = (await ada.post<ThreadSummary>(`${u}/threads`, { pool: "private", title: "Diary" })).body;
    say("private", t.id, "user", "A quiet week.", "u1", null);
    const file = await lyrica("private", t.id);
    expect((await ada.call("POST", `${u}/threads/import?pool=general`, file, octets)).status).toBe(409);
    expect((await sam.call("POST", `${su}/threads/import?pool=general`, file, octets)).status).toBe(409);
    expect(owner(rt.sam.id, (o) => [o.general.listThreads().length, o.private.listThreads().length])).toEqual([0, 0]);
    // Another user's import takes no memories unless asked, and lands in their own Private.
    const got = await sam.call<ThreadImported>("POST", `${su}/threads/import?memories=0`, file, octets);
    expect(got.body).toMatchObject({ memories: 0, thread: { pool: "private", title: "Diary" } });
    // One user's file never reaches another's pools through someone else's session.
    expect((await sam.call("POST", `${u}/threads/import`, file, octets)).status).toBe(401);
  });

  it("refuses a file that was cut off, changed or isn't one, and leaves nothing", async () => {
    const { rt, ada, u, owner, say, lyrica } = await setup();
    const t = (await ada.post<ThreadSummary>(`${u}/threads`, { pool: "general", title: "Notes" })).body;
    say("general", t.id, "user", "one", "u1", null);
    const file = await lyrica("general", t.id);
    expect((await ada.del(`${u}/threads/general/${enc(t.id)}`)).status).toBe(200);
    const text = gunzipSync(file).toString("utf8");
    const refused = async (body: Buffer, sentence: RegExp) => {
      const r = await ada.call<{ error: string }>("POST", `${u}/threads/import`, body, octets);
      expect(r.status).toBe(400);
      expect(r.body.error).toMatch(sentence);
    };
    await refused(file.subarray(0, file.length - 20), /cut off/);
    await refused(gzipSync(text.split("\n").slice(0, -2).join("\n") + "\n"), /cut off/);
    await refused(gzipSync(text.replace('"one"', '"two"')), /cut off/);
    await refused(Buffer.from("not a file"), /Not a Lyrica file/);
    await refused(gzipSync(text.replace('"format":2', '"format":3')), /newer release/);
    await refused(gzipSync(text.replace('"format":2', '"format":1')), /older release/);
    expect(owner(rt.ada.id, (o) => o.general.listThreads({ includeHidden: true }).length)).toBe(0);
    expect((await ada.get(`${u}/threads/import`)).status).toBe(404);
  });

  it("a project travels with its threads, their state and its settings, and a thread exported alone goes back into it", async () => {
    const { rt, d, ada, u, owner, say, lyrica } = await setup();
    const p = (await ada.post<ThreadSummary>(`${u}/threads`, { pool: "general", title: "Greenhouse", project: true })).body;
    const work = owner(rt.ada.id, (o) => o.general.createThread({ interface: "web", parent: p.id, child: true, title: "Foundations" }));
    d.services!.workspace.settings(rt.ada.id).inheritSettings(p.id, work.id, "general", {});
    d.services!.children.adopt(rt.ada.id, "general", work.id, p.id, undefined);
    await d.services!.children.setResolved(rt.ada.id, "general", work.id, true);
    say("general", work.id, "user", "Pour the slab.", "u1", null);
    d.services!.workspace.settings(rt.ada.id).setCommandRules("general", p.id, [{ prefix: "npm test", decision: "allow" }]);
    const whole = await lyrica("general", p.id);
    const alone = await lyrica("general", work.id);

    // The thread alone, deleted and imported: back in its project, resolved as it was.
    expect((await ada.del(`${u}/threads/general/${enc(work.id)}`)).status).toBe(200);
    const back = (await ada.call<ThreadImported>("POST", `${u}/threads/import`, alone, octets)).body;
    expect(back.thread.id).toBe(work.id);
    expect(owner(rt.ada.id, (o) => o.general.getThread(work.id))).toMatchObject({ parent: p.id, child: true });
    expect(d.services!.children.resolved(rt.ada.id, "general", work.id)).toBe(true);

    // The whole project, imported beside the one still here: a second copy with its own thread and rules.
    const copy = (await ada.call<ThreadImported>("POST", `${u}/threads/import`, whole, octets)).body;
    expect(copy).toMatchObject({ threads: 2, thread: { title: "Greenhouse", project: true } });
    expect(copy.thread.id).not.toBe(p.id);
    const threads = owner(rt.ada.id, (o) => o.general.listThreads({ includeHidden: true, parent: copy.thread.id, children: true }));
    expect(threads.map((t) => t.title)).toEqual(["Foundations"]);
    expect(d.services!.children.resolved(rt.ada.id, "general", threads[0]!.id)).toBe(true);
    expect(d.services!.workspace.settings(rt.ada.id).commandRules("general", copy.thread.id)).toEqual([{ prefix: "npm test", decision: "allow" }]);

    // A project's threads share its local-only switch: one that was kept off the cloud keeps the whole copy off it,
    // and on its own it doesn't join a project here that may use the cloud.
    d.services!.models.setLocalOnly(rt.ada.id, "general", work.id, true);
    const mixed = (await ada.call<ThreadImported>("POST", `${u}/threads/import`, await lyrica("general", p.id), octets)).body;
    const under = owner(rt.ada.id, (o) => o.general.listThreads({ includeHidden: true, parent: mixed.thread.id, children: true }));
    expect([mixed.thread.id, under[0]!.id].map((id) => d.services!.models.callContext(rt.ada.id, "general", id).localOnly)).toEqual([true, true]);
    const single = await lyrica("general", work.id);
    d.services!.models.setLocalOnly(rt.ada.id, "general", work.id, false);
    const apart = (await ada.call<ThreadImported>("POST", `${u}/threads/import`, single, octets)).body;
    expect(owner(rt.ada.id, (o) => o.general.getThread(apart.thread.id))).toMatchObject({ child: false });
    expect(owner(rt.ada.id, (o) => o.general.getThread(apart.thread.id)?.parent)).toBeUndefined();
    expect(d.services!.models.callContext(rt.ada.id, "general", apart.thread.id).localOnly).toBe(true);
  });

  it("a project's thread hangs under the same message once its lookups are left out, at export or at import", async () => {
    const { rt, d, ada, u, owner, say, lyrica } = await setup();
    const p = (await ada.post<ThreadSummary>(`${u}/threads`, { pool: "general", title: "Greenhouse", project: true })).body;
    say("general", p.id, "user", "What did we say of the slab?", "u1", null);
    owner(rt.ada.id, (o) => {
      o.general.appendEntry(p.id, { piId: "c1", role: "assistant", data: { type: "message", id: "c1", parentId: "u1", message: { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "recall", arguments: { query: "slab" } }] } }, text: "recall({})" });
      o.general.appendEntry(p.id, { piId: "r1", role: "toolResult", data: { type: "message", id: "r1", parentId: "c1", message: { role: "toolResult", toolName: "recall", toolCallId: "t1", content: [{ type: "text", text: "nothing" }] } }, text: "nothing" });
    });
    say("general", p.id, "assistant", "I'll start a thread on it.", "a1", "r1");
    say("general", p.id, "user", "Good.", "u2", "a1");
    const work = owner(rt.ada.id, (o) => o.general.createThread({ interface: "web", parent: p.id, child: true, title: "Foundations" }));
    d.services!.workspace.settings(rt.ada.id).inheritSettings(p.id, work.id, "general", {});
    d.services!.children.adopt(rt.ada.id, "general", work.id, p.id, 4);
    const under = async (file: Buffer, query = "") => {
      const copy = (await ada.call<ThreadImported>("POST", `${u}/threads/import${query}`, file, octets)).body;
      return owner(rt.ada.id, (o) => {
        const [child] = o.general.listThreads({ includeHidden: true, parent: copy.thread.id, children: true });
        const n = d.services!.children.anchorOf(rt.ada.id, "general", child!.id);
        return o.general.wholeEntries(copy.thread.id).find((e) => e.n === n)?.text;
      });
    };
    const whole = await lyrica("general", p.id);
    expect(await under(whole)).toBe("I'll start a thread on it.");
    expect(await under(whole, "?memories=0")).toBe("I'll start a thread on it.");
    expect(await under(await lyrica("general", p.id, { memories: false, files: false, children: true }))).toBe("I'll start a thread on it.");
  });

  it("a thread keeps the access switched off for it, in its project and on its own", async () => {
    const { rt, d, ada, sam, u, su, owner, say, lyrica } = await setup();
    const of = (user: string, id: string) => {
      const ws = d.services!.workspace.settings(user), { mode, webSearch, images } = ws.effective(id);
      return { mode, webSearch, images, ...ws.network(id, "general") };
    };
    const p = (await ada.post<ThreadSummary>(`${u}/threads`, { pool: "general", title: "Greenhouse", project: true })).body;
    const ws = d.services!.workspace.settings(rt.ada.id);
    ws.setThread(p.id, "general", { internet: true, services: true, uploads: true, hosts: ["example.com", "example.org"], pageReader: false, mullvad: false, mode: "auto" });
    const work = owner(rt.ada.id, (o) => o.general.createThread({ interface: "web", parent: p.id, child: true, title: "Foundations" }));
    ws.inheritSettings(p.id, work.id, "general", {});
    d.services!.children.adopt(rt.ada.id, "general", work.id, p.id, undefined);
    say("general", work.id, "user", "Pour the slab.", "u1", null);

    // Its own stricter choices, in a copy of the whole project.
    ws.setThread(work.id, "general", { services: false, uploads: false, hosts: ["example.org"], pageReader: true, mullvad: true, mode: "ask" });
    const before = of(rt.ada.id, work.id);
    expect(before).toMatchObject({ mode: "ask", internet: true, services: false, uploads: false, hosts: ["example.org"], pageReader: true, mullvad: true });
    const copy = (await ada.call<ThreadImported>("POST", `${u}/threads/import`, await lyrica("general", p.id), octets)).body;
    const copied = owner(rt.ada.id, (o) => o.general.listThreads({ includeHidden: true, parent: copy.thread.id, children: true }))[0]!;
    expect(of(rt.ada.id, copied.id)).toEqual(before);

    // What its project holds it to, where the project isn't.
    ws.setThread(p.id, "general", { internet: false, hosts: [], webSearch: false, images: false, mode: "plan" });
    const held = of(rt.ada.id, work.id);
    expect(held).toMatchObject({ mode: "plan", webSearch: false, images: false, internet: false, hosts: [] });
    const alone = (await sam.call<ThreadImported>("POST", `${su}/threads/import`, await lyrica("general", work.id), octets)).body;
    expect(of(rt.sam.id, alone.thread.id)).toEqual(held);
  });

  it("a branch's child thread moves into the project with it, and the project's file imports again", async () => {
    const { rt, d, ada, u, owner, lyrica } = await setup();
    const p = (await ada.post<ThreadSummary>(`${u}/threads`, { pool: "general", title: "Greenhouse", project: true })).body;
    const source = (await ada.post<ThreadSummary>(`${u}/threads`, { pool: "general", title: "Plans" })).body;
    const [branch, child] = owner(rt.ada.id, (o) => {
      const b = o.general.createThread({ interface: "web", parent: source.id, title: "Branch" });
      return [b, o.general.createThread({ interface: "web", parent: b.id, child: true, title: "Child" })];
    });
    const ws = d.services!.workspace.settings(rt.ada.id);
    ws.inheritSettings(source.id, branch.id, "general", {});
    ws.inheritSettings(branch.id, child.id, "general", {});
    expect((await ada.post(`${u}/threads/general/${enc(p.id)}/fold`, { threadId: source.id })).status).toBe(200);
    expect(owner(rt.ada.id, (o) => o.general.listThreads({ includeHidden: true, parent: p.id, children: true })).map((t) => [t.title, t.child])).toEqual([["Plans", true], ["Branch", true], ["Child", true]]);
    const back = await ada.call<ThreadImported>("POST", `${u}/threads/import`, await lyrica("general", p.id), octets);
    expect([back.status, back.body]).toMatchObject([200, { threads: 4 }]);
  });

  it("refuses to export more than an import takes", async () => {
    const { rt, ada, u, owner } = await setup();
    const t = (await ada.post<ThreadSummary>(`${u}/threads`, { pool: "general", title: "Screens" })).body;
    const picture = "A".repeat(33 * 1024 * 1024);
    owner(rt.ada.id, (o) => {
      for (let i = 0; i < 8; i++) o.general.appendEntry(t.id, { piId: `r${i}`, role: "tool", data: { type: "message", id: `r${i}`, parentId: null, message: { role: "toolResult", content: [{ type: "image", data: picture }] } }, text: "" });
    });
    const path = `${u}/threads/general/${enc(t.id)}/export/lyrica?files=0`;
    const refused = await ada.bytes("GET", path);
    expect(refused.status).toBe(413);
    expect(JSON.parse(refused.bytes.toString("utf8"))).toMatchObject({ error: expect.stringContaining("at most 256 MiB") });
    const small = (await ada.post<ThreadSummary>(`${u}/threads`, { pool: "general", title: "Notes" })).body;
    expect((await ada.get(`${u}/threads/general/${enc(small.id)}/export/lyrica?files=0&check=1`)).body).toEqual({ ok: true });
  });

  it("an upload may take as long as it needs, and one that stops ends", async () => {
    const { rt, d } = await setup();
    expect((d as unknown as { servers: { requestTimeout?: number }[] }).servers.map((s) => s.requestTimeout)).toEqual(expect.arrayContaining([0]));
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    try {
      const user = d.services!.users.get(rt.ada.id)!;
      const body = new PassThrough();
      const done = importLyricaFile(d, user, body, { memories: true }).then(() => "imported", (err: Error) => err.message);
      body.write(gzipSync("x").subarray(0, 5));
      await new Promise((go) => setImmediate(go));
      vi.advanceTimersByTime(160_000);
      expect(await done).toBe("Upload stopped before the end of the file.");
    } finally { vi.useRealTimers(); }
  });

  it("exports without its files while the home workspace isn't mounted", async () => {
    const { d, ada, u, say, lyrica, lines } = await setup();
    const t = (await ada.post<ThreadSummary>(`${u}/threads`, { pool: "general", title: "Notes" })).body;
    say("general", t.id, "user", "one", "u1", null);
    // A failed mount leaves the home so (core/workspace keyAvailable).
    vi.spyOn(d.services!.workspace, "homeMounted").mockReturnValue(false);
    const p = `${u}/threads/general/${enc(t.id)}`;
    expect((await ada.get<ThreadExportInfo>(`${p}/export`)).body).toMatchObject({ files: false, bytes: 0 });
    expect((await ada.post<ThreadMarkdown>(`${p}/export/markdown`)).body.markdown).toContain("one");
    expect(lines(await lyrica("general", t.id)).at(-1)).toMatchObject({ t: "end" });
    const refused = await ada.bytes("GET", `${p}/export/lyrica?files=1`);
    expect(refused.status).toBe(409);
    expect(JSON.parse(refused.bytes.toString("utf8"))).toMatchObject({ error: expect.stringContaining("without Files") });
  });

  it("Markdown is the conversation alone", async () => {
    const { rt, ada, u, owner, say } = await setup();
    const t = (await ada.post<ThreadSummary>(`${u}/threads`, { pool: "general", title: "Garden: plans/2026" })).body;
    say("general", t.id, "user", "Where do the tomatoes go?", "u1", null);
    owner(rt.ada.id, (o) => o.general.appendEntry(t.id, { piId: "c1", role: "assistant", data: { type: "message", id: "c1", parentId: "u1", message: { role: "assistant", content: [{ type: "thinking", thinking: "secret reasoning" }, { type: "toolCall", id: "t1", name: "recall", arguments: { query: "tomatoes" } }] } }, text: "recall({})" }));
    say("general", t.id, "assistant", "The south bed [l:0a1b2c3d].", "a1", "c1");
    const md = (await ada.post<ThreadMarkdown>(`${u}/threads/general/${enc(t.id)}/export/markdown`)).body;
    expect(md.name).toBe("Garden plans 2026.md");
    expect(md.markdown).toMatch(/^# Garden: plans\/2026\n/);
    expect(md.markdown).toContain("## You · ");
    expect(md.markdown).toContain("Where do the tomatoes go?");
    expect(md.markdown).toMatch(/The south bed\.\n/);
    expect(md.markdown).not.toMatch(/recall|secret reasoning|l:0a1b/);
    // A long title is cut between characters, never inside an emoji, which no file name could carry.
    const long = (await ada.post<ThreadSummary>(`${u}/threads`, { pool: "general", title: `${"a".repeat(79)}🌷🌷` })).body;
    expect((await ada.post<ThreadMarkdown>(`${u}/threads/general/${enc(long.id)}/export/markdown`)).body.name).toBe(`${"a".repeat(79)}🌷.md`);
    expect((await ada.bytes("GET", `${u}/threads/general/${enc(long.id)}/export/lyrica?files=0`)).status).toBe(200);
  });
});


describe.skipIf(!homeRunnable)("a Lyrica file's files and artifacts", () => {
  it("come back in the thread's own folder, without its clones, and never outside it", async () => {
    const { ada, u, say, lyrica, lines } = await setup();
    const t = (await ada.post<ThreadSummary>(`${u}/threads`, { pool: "general", title: "Report" })).body;
    const p = `${u}/threads/general/${enc(t.id)}`;
    say("general", t.id, "user", "See /workspace/notes.json for the notes", "u1", null);
    // The served body is parsed as JSON by the test client, so each file holds a JSON string.
    const upload = (name: string, dir?: string) => ada.call("POST", `${p}/files/upload?name=${enc(name)}${dir ? `&dir=${enc(dir)}` : ""}`, Buffer.from(JSON.stringify(name)), octets);
    expect((await upload("notes.json")).status).toBe(200);
    expect((await ada.post(`${p}/files/folder`, { path: "/workspace/repos" })).status).toBe(200);
    expect((await upload("clone.json", "/workspace/repos")).status).toBe(200);
    const made = await ada.call<{ id: string }>("POST", `${u}/artifacts/general?thread=${enc(t.id)}&name=${enc("page.html")}`, Buffer.from("<p>hello</p>"), octets);
    expect(made.status).toBe(200);

    const info = (await ada.get<ThreadExportInfo>(`${p}/export`)).body;
    expect(info.bytes).toBeGreaterThan(10);
    const file = await lyrica("general", t.id, { memories: true, files: true, children: true });
    expect(lines(file).filter((l) => l.t === "files" || l.t === "artifact" || l.t === "version").map((l) => l.t)).toEqual(["artifact", "version", "files"]);
    expect((await ada.del(p)).status).toBe(200);
    expect((await ada.call<ThreadImported>("POST", `${u}/threads/import`, file, octets)).body.thread.id).toBe(t.id);
    const list = (await ada.get<{ entries: { name: string }[] }>(`${p}/files?dir=${enc("/workspace")}`)).body.entries.map((e) => e.name);
    expect(list).toContain("notes.json");
    expect(list).not.toContain("repos");
    expect((await ada.get<{ id: string }[]>(`${u}/artifacts/general?thread=${enc(t.id)}`)).body.map((a) => a.id)).toEqual([made.body.id]);
  });

  it("a project's thread exported alone keeps the files it named when it goes back into its project", async () => {
    const { rt, d, ada, u, owner, say, lyrica } = await setup();
    const proj = (await ada.post<ThreadSummary>(`${u}/threads`, { pool: "general", title: "Greenhouse", project: true })).body;
    const work = owner(rt.ada.id, (o) => o.general.createThread({ interface: "web", parent: proj.id, child: true, title: "Foundations" }));
    const ws = d.services!.workspace.settings(rt.ada.id);
    ws.inheritSettings(proj.id, work.id, "general", {});
    d.services!.children.adopt(rt.ada.id, "general", work.id, proj.id, undefined);
    const p = `${u}/threads/general/${enc(work.id)}`;
    // It works in the project's folder, so the file it names lives there.
    expect(ws.folderThread(work.id)).toBe(proj.id);
    expect((await ada.call("POST", `${p}/files/upload?name=plan.json`, Buffer.from('"plan"'), octets)).status).toBe(200);
    say("general", work.id, "user", "See /workspace/plan.json for the plan", "u1", null);
    const file = await lyrica("general", work.id, { memories: true, files: true, children: true });
    expect((await ada.del(p)).status).toBe(200);
    const back = (await ada.call<ThreadImported>("POST", `${u}/threads/import`, file, octets)).body;
    expect(owner(rt.ada.id, (o) => o.general.getThread(back.thread.id))).toMatchObject({ parent: proj.id, child: true });
    // Back in its project, with a folder of its own that holds what came with it.
    expect(ws.folderThread(back.thread.id)).toBe(back.thread.id);
    const list = (await ada.get<{ entries: { name: string }[] }>(`${u}/threads/general/${enc(back.thread.id)}/files?dir=${enc("/workspace")}`)).body.entries.map((e) => e.name);
    expect(list).toContain("plan.json");
  });
});
