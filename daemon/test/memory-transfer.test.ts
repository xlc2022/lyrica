import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import type { MemoryDetail, MemoryExport, MemoryImportResult, Skills, SkillsExport, SkillsImportResult } from "../src/api.ts";
import { lineOn } from "../../core/test/helpers.ts";
import { browser, daemon, login, runtime } from "./helpers.ts";

const octets = { "content-type": "application/octet-stream" };
/** Every file under `dir`, for checking nothing plain reached the disk. */
const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => { const p = join(dir, f), st = statSync(p); return st.isDirectory() ? files(p) : st.isFile() ? [p] : []; });

describe("export and import", () => {
  it("hands a pool's memory to the browser only as a Lyrica file of pages, and imports it into the other user's own pool as theirs", async () => {
    const rt = await runtime();
    const dm = await daemon(rt);
    await browser(dm.base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(dm.base, "ada", "pw");
    const sam = await login(dm.base, "sam", "pw2");
    const a = `/api/u/${rt.ada.id}`, s = `/api/u/${rt.sam.id}`;
    const note = (await ada.post<MemoryDetail>(`${a}/memory/private/pages`, { title: "Seeds", summary: "Where the seeds are", text: "- {user} keeps marigold seeds in a tin" })).body;

    const out = await ada.bytes("GET", `${a}/memory/export/lyrica?pool=private`);
    expect(out.status).toBe(200);
    const records = gunzipSync(out.bytes).toString("utf8").trimEnd().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(records[0]).toMatchObject({ t: "lyrica", kind: "memory", pool: "private", memories: 1, pages: 1, threads: 0 });
    expect(records[1]).toMatchObject({ t: "memories", count: 1, markdown: expect.stringContaining("{user} keeps marigold seeds in a tin") });
    expect(records.at(-1)).toMatchObject({ t: "end", lines: 2 });
    // Nobody else's routes, and nothing written or logged.
    expect((await sam.bytes("GET", `${a}/memory/export/lyrica?pool=private`)).status).toBe(401);
    expect(dm.logs.join("\n")).not.toContain("marigold");
    for (const f of files(rt.home)) expect(readFileSync(f).includes("marigold"), f).toBe(false);

    // A private file goes only to Private; a thread's file and a cut one are refused in words.
    expect((await sam.call("POST", `${s}/memory/import?pool=general`, out.bytes, octets)).status).toBe(409);
    expect((await sam.call("POST", `${s}/memory/import`, out.bytes.subarray(0, out.bytes.length - 8), octets)).status).toBe(400);
    expect((await sam.call("POST", `${s}/threads/import`, out.bytes, octets)).status).toBe(400);
    const imported = await sam.call<MemoryImportResult>("POST", `${s}/memory/import`, out.bytes, octets);
    expect(imported.body).toMatchObject({ imported: [{ pool: "private", id: note.item.id }], duplicates: 0 });
    const theirs = (await sam.get<MemoryDetail>(`${s}/memory/private/${encodeURIComponent(note.item.id)}`)).body;
    expect(theirs.item).toMatchObject({ origin: "user", text: `- [[u:${rt.sam.id}]] keeps marigold seeds in a tin` });
    // Again is a duplicate, and Ada's own memory is untouched.
    expect((await sam.call<MemoryImportResult>("POST", `${s}/memory/import`, out.bytes, octets)).body).toMatchObject({ imported: [], duplicates: 1 });
    expect((await ada.get<MemoryDetail>(`${a}/memory/private/${encodeURIComponent(note.item.id)}`)).body.item.text).toBe(`- [[u:${rt.ada.id}]] keeps marigold seeds in a tin`);
    expect(dm.logs.join("\n")).not.toContain("marigold");
    // `lyrica mem export` still prints picked pages as Markdown.
    expect((await ada.post<MemoryExport>(`${a}/memory/export`, { items: [{ pool: "private", id: note.item.id }] })).body).toMatchObject({ count: 1, skipped: 0 });
  });

  it("counts the lines of local-only threads in a memory export before it", async () => {
    const rt = await runtime();
    const dm = await daemon(rt);
    await browser(dm.base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(dm.base, "ada", "pw");
    const a = `/api/u/${rt.ada.id}`;
    const thread = (await ada.post<{ id: string }>(`${a}/threads`, { pool: "general" })).body.id;
    const view = dm.d.services!.memory.openThreadView(rt.ada.id, "general");
    try {
      const said = view.own.appendEntry(thread, { piId: "m1", role: "user", data: { type: "message" }, text: "Seeds." });
      lineOn(view.own, "Seeds", "{user} keeps marigold seeds in a tin", { thread, entry: said });
      lineOn(view.own, "Seeds", "{user} sows in May");
    } finally { view.close(); }
    const info = async (pool: string) => (await ada.get<{ localOnly: number }>(`${a}/memory/export?pool=${pool}`)).body;
    expect(await info("general")).toEqual({ localOnly: 0 });
    dm.d.services!.models.setLocalOnly(rt.ada.id, "general", thread, true);
    expect(await info("general")).toEqual({ localOnly: 1 });
    expect(await info("private")).toEqual({ localOnly: 0 });
  });

  it("exports skills to the browser only, and imports them into the other user's own library as theirs", async () => {
    const rt = await runtime();
    const dm = await daemon(rt);
    await browser(dm.base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(dm.base, "ada", "pw");
    const sam = await login(dm.base, "sam", "pw2");
    const a = `/api/u/${rt.ada.id}`, s = `/api/u/${rt.sam.id}`;
    await ada.post(`${a}/skills`, { name: "seed-saving", description: "When saving seeds.", body: "Dry the marigold heads first.", pool: "private" });
    const out = (await ada.post<SkillsExport>(`${a}/skills/export`, {})).body;
    expect(out).toMatchObject({ count: 1, name: "seed-saving.md" });
    expect(dm.logs.join("\n")).not.toContain("marigold");
    for (const f of files(rt.home)) expect(readFileSync(f).includes("marigold"), f).toBe(false);
    expect((await sam.post<SkillsImportResult>(`${s}/skills/import`, { files: [{ text: out.markdown }] })).body).toMatchObject({ imported: [{ pool: "private", name: "seed-saving" }] });
    expect((await sam.get<Skills>(`${s}/skills`)).body.skills).toMatchObject([{ name: "seed-saving", pool: "private", author: "user", state: "active" }]);
  });
});
