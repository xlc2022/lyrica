// The Files panel's routes, over a stand-in for the sandboxed operations
// (core/test/sandbox.test.ts covers those where bubblewrap runs): shapes,
// refusals, who may reach a thread's files, and the served bytes and zip.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { FilesRefused, Workspace, type ByteRange, type Sandbox, type ThreadFiles } from "@lyrica/core";
import { VIEW_LIMIT } from "../src/file-view.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FileListing, ThreadSummary, UploadResponse } from "../src/api.ts";
import { browser, daemon, login, runtime } from "./helpers.ts";

afterEach(() => { vi.restoreAllMocks(); });

const enc = encodeURIComponent;

/** A panel over an in-memory folder, with the real refusals. */
function fakeFiles() {
  const calls: unknown[][] = [];
  const entry = (path: string, kind: "file" | "folder" = "file") => ({ name: path.split("/").pop()!, path, kind, size: 3, modified: "2026-10-11T20:00:00.000Z" });
  const files = {
    roots: () => [{ path: "/workspace", writable: true, kind: "thread" as const }, { path: "/srv/docs", writable: false, kind: "grant" as const }],
    list: async (dir: string) => {
      calls.push(["list", dir]);
      if (dir.startsWith("/etc")) throw new FilesRefused(`${dir} is outside this thread's folders`);
      return { entries: [entry(`${dir}/notes`, "folder"), entry(`${dir}/a.txt`)], more: false };
    },
    search: async (root: string, q: string) => ({ entries: q ? [entry(`${root}/${q}.txt`)] : [], more: false }),
    images: async () => [{ ...entry("/workspace/uploads/cat.png"), source: "uploaded" as const }],
    videos: async () => [{ ...entry("/workspace/videos/fox.mp4"), source: "made" as const }],
    read: async (path: string, range?: { start: number; end?: number }) => {
      if (path === "/workspace/missing") throw new Error("/workspace/missing is not a file");
      if (range && range.start >= 5) throw new RangeError("the range is outside the file");
      if (range) return { stream: Readable.from([Buffer.from("hello".slice(range.start, (range.end ?? 4) + 1))]), size: 5, type: "video/mp4" };
      return { stream: Readable.from([Buffer.from("hel"), Buffer.from("lo")]), size: 5, type: "text/plain; charset=utf-8" };
    },
    upload: async (dir: string, name: string, bytes: Buffer) => {
      calls.push(["upload", dir, name, bytes.toString()]);
      if (!dir.startsWith("/workspace")) throw new FilesRefused(`${dir} is read-only in this thread`);
      return `${dir}/${name}`;
    },
    mkdir: async (path: string) => { calls.push(["mkdir", path]); },
    rename: async (from: string, to: string) => { calls.push(["rename", from, to]); if (to.endsWith("taken")) throw new Error(`${to} is already there`); return { from, to }; },
    remove: async (paths: string[]) => { calls.push(["remove", paths]); },
    copy: async (paths: string[], dir: string) => {
      calls.push(["copy", paths, dir]);
      if (!dir.startsWith("/workspace")) throw new FilesRefused(`${dir} is read-only in this thread`);
      return paths.map((p) => `${dir}/${p.split("/").pop()}`);
    },
    thumb: async (path: string) => (path.startsWith("/workspace/") ? { bytes: Buffer.from("tiny"), type: "image/png" } : undefined),
    zip: async (paths: string[]) => {
      calls.push(["zip", paths]);
      return { stream: Readable.from([Buffer.from("PK\u0003\u0004zipbytes")]), bytes: 12, files: 1 };
    },
  };
  vi.spyOn(Workspace.prototype, "files").mockReturnValue(files as unknown as ThreadFiles);
  return { files, calls };
}

async function setup() {
  const rt = await runtime();
  const dm = await daemon(rt);
  await browser(dm.base).post("/api/unlock", { passphrase: "passphrase" });
  const ada = await login(dm.base, "ada", "pw");
  const thread = (await ada.post<ThreadSummary>(`/api/u/${rt.ada.id}/threads`, { pool: "general", title: "seeds" })).body;
  const path = `/api/u/${rt.ada.id}/threads/general/${enc(thread.id)}/files`;
  return { rt, ...dm, ada, thread, path };
}

describe("the Files panel's routes", () => {
  it("lists a folder with the roots, searches, and lists images and videos", async () => {
    const { ada, path } = await setup();
    const { calls } = fakeFiles();
    const list = await ada.get<FileListing>(path);
    expect(list.status).toBe(200);
    expect(list.body.roots.map((r) => r.path)).toEqual(["/workspace", "/srv/docs"]);
    expect(list.body.dir).toBe("/workspace");
    expect(list.body.entries.map((e) => e.name)).toEqual(["notes", "a.txt"]);
    expect((await ada.get<FileListing>(`${path}?dir=${enc("/srv/docs")}`)).body.dir).toBe("/srv/docs");
    expect(calls).toEqual([["list", "/workspace"], ["list", "/srv/docs"]]);
    expect((await ada.get<{ entries: { path: string }[] }>(`${path}/search?root=${enc("/workspace")}&q=plan`)).body.entries[0]!.path).toBe("/workspace/plan.txt");
    expect((await ada.get<{ source: string }[]>(`${path}/images`)).body[0]!.source).toBe("uploaded");
    expect((await ada.get<{ path: string; source: string }[]>(`${path}/videos`)).body[0]).toMatchObject({ path: "/workspace/videos/fox.mp4", source: "made" });
  });

  it("refuses a path outside the thread's folders and a change in a read-only grant with 403, and a failed change with 400", async () => {
    const { ada, path } = await setup();
    fakeFiles();
    expect((await ada.get(`${path}?dir=${enc("/etc")}`)).status).toBe(403);
    const up = await ada.call<UploadResponse>("POST", `${path}/upload?dir=${enc("/srv/docs")}&name=x.txt`, Buffer.from("x"), { "content-type": "application/octet-stream" });
    expect(up.status).toBe(403);
    expect((await ada.post(`${path}/rename`, { from: "/workspace/a", to: "/workspace/taken" })).status).toBe(400);
    expect((await ada.post(`${path}/delete`, { paths: "not a list" })).status).toBe(400);
  });

  it("uploads into a folder, makes folders, renames and deletes", async () => {
    const { ada, path } = await setup();
    const { calls } = fakeFiles();
    const up = await ada.call<UploadResponse>("POST", `${path}/upload?dir=${enc("/workspace/notes")}&name=plan.md`, Buffer.from("# plan"), { "content-type": "application/octet-stream" });
    expect(up.body).toEqual({ path: "/workspace/notes/plan.md" });
    expect((await ada.post(`${path}/folder`, { path: "/workspace/out" })).body).toEqual({ ok: true });
    expect((await ada.post(`${path}/rename`, { from: "/workspace/a.txt", to: "/workspace/b.txt" })).body).toEqual({ ok: true });
    expect((await ada.post(`${path}/delete`, { paths: ["/workspace/b.txt", "/workspace/out"] })).body).toEqual({ ok: true });
    expect(calls).toEqual([
      ["upload", "/workspace/notes", "plan.md", "# plan"], ["mkdir", "/workspace/out"],
      ["rename", "/workspace/a.txt", "/workspace/b.txt"], ["remove", ["/workspace/b.txt", "/workspace/out"]],
    ]);
  });

  it("copies files into a folder, and refuses a read-only one", async () => {
    const { ada, path } = await setup();
    const { calls } = fakeFiles();
    expect((await ada.post(`${path}/copy`, { paths: ["/srv/docs/a.txt"], dir: "/workspace/notes" })).body).toEqual({ paths: ["/workspace/notes/a.txt"] });
    expect((await ada.post(`${path}/copy`, { paths: ["/workspace/a.txt"], dir: "/srv/docs" })).status).toBe(403);
    expect((await ada.post(`${path}/copy`, { paths: [], dir: "/workspace" })).status).toBe(400);
    expect(calls).toEqual([["copy", ["/srv/docs/a.txt"], "/workspace/notes"], ["copy", ["/workspace/a.txt"], "/srv/docs"]]);
  });

  it("rewrites the stored mentions of a renamed file in the thread and its family, and leaves other threads and similar names alone", async () => {
    const { ada, d, rt, thread, path } = await setup();
    fakeFiles();
    const view = d.services!.memory.openThreadView(rt.ada.id, "general");
    let other = "";
    try {
      const said = "Here: /workspace/uploads/cat.png, and [the same](uploads/cat.png). Not /workspace/uploads/cat.png.bak.";
      view.own.appendEntry(thread.id, { piId: "u1", role: "user", data: { type: "message", message: { role: "user", content: said } }, text: said });
      const call = { type: "toolCall", id: "c1", name: "bash", arguments: { command: "file /workspace/uploads/cat.png" } };
      view.own.appendEntry(thread.id, { piId: "a1", role: "assistant", text: `bash(${JSON.stringify(call.arguments)})`,
        data: { type: "message", message: { role: "assistant", content: [{ type: "thinking", thinking: "/workspace/uploads/cat.png", thinkingSignature: "sig" }, call] } } });
      view.own.setDraft(thread.id, "/workspace/uploads/cat.png\nlook");
      view.own.artifacts.publish({ thread: thread.id, path: "/workspace/uploads/cat.png", kind: "html", bytes: Buffer.from("one"), author: "lyrica" });
      other = view.own.createThread({ interface: "web", title: "elsewhere" }).id;
      view.own.appendEntry(other, { piId: "o1", role: "user", data: { type: "message", message: { role: "user", content: "/workspace/uploads/cat.png" } }, text: "/workspace/uploads/cat.png" });
    } finally { view.close(); }
    expect((await ada.post(`${path}/rename`, { from: "/workspace/uploads/cat.png", to: "/workspace/uploads/tabby.png" })).body).toEqual({ ok: true });
    const after = d.services!.memory.openThreadView(rt.ada.id, "general");
    try {
      const [user, reply] = after.own.loadEntries(thread.id) as { message: { content: unknown } }[];
      expect(user!.message.content).toBe("Here: /workspace/uploads/tabby.png, and [the same](uploads/tabby.png). Not /workspace/uploads/cat.png.bak.");
      // The agent's tool call follows the file; its reasoning is left word for word (a provider checks it against its signature).
      expect(reply!.message.content).toEqual([{ type: "thinking", thinking: "/workspace/uploads/cat.png", thinkingSignature: "sig" },
        { type: "toolCall", id: "c1", name: "bash", arguments: { command: "file /workspace/uploads/tabby.png" } }]);
      expect(after.own.draft(thread.id)?.text).toBe("/workspace/uploads/tabby.png\nlook");
      // What was published from it is published from the new path next: a version, not a second artifact.
      expect(after.own.artifacts.publish({ thread: thread.id, path: "/workspace/uploads/tabby.png", kind: "html", bytes: Buffer.from("two"), author: "lyrica" })).toMatchObject({ created: false, artifact: { version: 2 } });
      // Memories wait for sleep: the rename is kept for the thread that names it.
      expect(after.own.pendingRenames()).toBeGreaterThan(0);
      // Another thread's /workspace is another folder.
      expect((after.own.loadEntries(other)[0] as { message: { content: string } }).message.content).toBe("/workspace/uploads/cat.png");
    } finally { after.close(); }
    // Search finds the new name.
    expect((await ada.get<{ snippet: string }[]>(`/api/u/${rt.ada.id}/memory/search?kinds=entry&q=tabby`)).body.length).toBeGreaterThan(0);
  });

  it("serves a file's bytes with its type, inline or as a download, never to be run, and streams a zip", async () => {
    const { ada, base, path } = await setup();
    fakeFiles();
    const get = (p: string) => fetch(base + p, { headers: { cookie: ada.cookie! } });
    const res = await get(`${path}/content?path=${enc("/workspace/a.txt")}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(res.headers.get("content-length")).toBe("5");
    expect(res.headers.get("content-disposition")).toBe("inline; filename*=UTF-8''a.txt");
    expect(res.headers.get("content-security-policy")).toContain("sandbox");
    expect(await res.text()).toBe("hello");
    const thumb = await get(`${path}/thumb?path=${enc("/workspace/uploads/cat.png")}`);
    expect(thumb.status).toBe(200);
    expect(thumb.headers.get("content-type")).toBe("image/png");
    expect(thumb.headers.get("content-security-policy")).toContain("sandbox");
    expect(await thumb.text()).toBe("tiny");
    expect((await get(`${path}/thumb?path=${enc("/srv/docs/cat.png")}`)).status).toBe(404);
    const down = await get(`${path}/content?path=${enc("/workspace/a.txt")}&download=1`);
    expect(down.headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''a.txt");
    expect((await get(`${path}/content?path=${enc("/workspace/missing")}`)).status).toBe(400);
    // A clip opened from Files seeks with one byte range, as on `…/file`.
    const part = await fetch(`${base}${path}/content?path=${enc("/workspace/videos/a.mp4")}`, { headers: { cookie: ada.cookie!, range: "bytes=1-3" } });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe("bytes 1-3/5");
    expect(part.headers.get("content-length")).toBe("3");
    expect(await part.text()).toBe("ell");
    expect((await fetch(`${base}${path}/content?path=${enc("/workspace/videos/a.mp4")}`, { headers: { cookie: ada.cookie!, range: "bytes=9-" } })).status).toBe(416);

    const zip = await fetch(`${base}${path}/zip`, {
      method: "POST", headers: { cookie: ada.cookie!, origin: base, "content-type": "application/json" }, body: JSON.stringify({ paths: ["/workspace/notes"] }),
    });
    expect(zip.status).toBe(200);
    expect(zip.headers.get("content-type")).toBe("application/zip");
    expect(zip.headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''notes.zip");
    expect([zip.headers.get("content-length"), zip.headers.get("x-zip-files")]).toEqual(["12", "1"]);
    expect(Buffer.from(await zip.arrayBuffer()).toString()).toBe("PK\u0003\u0004zipbytes");
  });

  it("serves HTML as a sandboxed page with its console bridge, SVG with nothing run, and only a real PDF", async () => {
    const { ada, base, path } = await setup();
    const { files } = fakeFiles();
    const bodies: Record<string, string> = {
      "/workspace/site/index.html": "<!DOCTYPE html><html><body><script>console.log(1)</script></body></html>",
      "/workspace/bare.htm": "<p>hi</p>",
      "/workspace/logo.svg": "<svg xmlns=\"http://www.w3.org/2000/svg\"/>",
      "/workspace/paper.pdf": "%PDF-1.7 rest",
      "/workspace/fake.pdf": "<script>alert(1)</script>",
    };
    files.read = async (p: string) => ({ stream: Readable.from([Buffer.from(bodies[p] ?? "")]), size: Buffer.byteLength(bodies[p] ?? ""), type: "text/plain; charset=utf-8" });
    const get = (p: string) => fetch(`${base}${path}/view?path=${enc(p)}`, { headers: { cookie: ada.cookie! } });

    const html = await get("/workspace/site/index.html");
    expect(html.status).toBe(200);
    expect(html.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const csp = html.headers.get("content-security-policy")!;
    // An opaque origin: never allow-same-origin, top navigation or forms.
    expect(csp).toMatch(/^sandbox allow-scripts allow-popups;/);
    expect(csp).not.toContain("allow-same-origin");
    expect(csp).not.toContain("allow-top-navigation");
    expect(csp).toContain("frame-ancestors 'self'");
    expect(html.headers.get("x-frame-options")).toBeNull();
    const text = await html.text();
    expect(text.startsWith("<!DOCTYPE html><script>")).toBe(true);
    expect(text).toContain("lyricaConsole");
    expect(text.endsWith("<script>console.log(1)</script></body></html>")).toBe(true);
    expect((await (await get("/workspace/bare.htm")).text())).toMatch(/^<script>.*<\/script><p>hi<\/p>$/s);

    const svg = await get("/workspace/logo.svg");
    expect(svg.headers.get("content-type")).toBe("image/svg+xml");
    expect(svg.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(svg.headers.get("content-security-policy")).toContain("sandbox");
    expect(await svg.text()).toBe(bodies["/workspace/logo.svg"]);

    const pdf = await get("/workspace/paper.pdf");
    expect(pdf.headers.get("content-type")).toBe("application/pdf");
    expect(pdf.headers.get("content-security-policy")).toBe("frame-ancestors 'self'");
    expect((await get("/workspace/fake.pdf")).status).toBe(415);
    expect((await get("/workspace/a.txt")).status).toBe(415);
  });

  it("streams a PDF of any size, a range at a time, and says why it refused in a frame it may show in", async () => {
    const { ada, base, path } = await setup();
    const { files } = fakeFiles();
    // Past the 16 MiB an HTML page may have: a large PDF was refused, and the refusal couldn't show in the frame.
    const big = Buffer.alloc(VIEW_LIMIT + 1024, 0x20);
    big.write("%PDF-1.7\n", 0, "latin1");
    big.write("%%EOF", big.length - 5, "latin1");
    const bodies: Record<string, Buffer> = { "/workspace/big.pdf": big, "/workspace/big.html": Buffer.alloc(VIEW_LIMIT + 1, 0x20) };
    files.read = async (p: string, range?: ByteRange) => {
      const body = bodies[p];
      if (!body) throw new Error(`${p} is not a file`);
      const part = range ? body.subarray(range.start, (range.end ?? body.length - 1) + 1) : body;
      return { stream: Readable.from([part]), size: body.length, type: "application/octet-stream" };
    };
    const get = (p: string, headers: Record<string, string> = {}) => fetch(`${base}${path}/view?path=${enc(p)}`, { headers: { cookie: ada.cookie!, ...headers } });

    const whole = await get("/workspace/big.pdf");
    expect(whole.status).toBe(200);
    expect(whole.headers.get("content-type")).toBe("application/pdf");
    expect(whole.headers.get("content-security-policy")).toBe("frame-ancestors 'self'");
    expect(whole.headers.get("x-frame-options")).toBeNull();
    expect(whole.headers.get("accept-ranges")).toBe("bytes");
    expect(Buffer.from(await whole.arrayBuffer()).equals(big)).toBe(true);

    const tail = await get("/workspace/big.pdf", { range: `bytes=${big.length - 5}-` });
    expect(tail.status).toBe(206);
    expect(tail.headers.get("content-range")).toBe(`bytes ${big.length - 5}-${big.length - 1}/${big.length}`);
    expect(await tail.text()).toBe("%%EOF");

    for (const [p, status] of [["/workspace/big.html", 413], ["/workspace/gone.pdf", 400]] as const) {
      const refused = await get(p);
      expect(refused.status).toBe(status);
      expect(refused.headers.get("content-security-policy")).toBe("default-src 'none'; frame-ancestors 'self'");
      expect(refused.headers.get("x-frame-options")).toBe("SAMEORIGIN");
      expect((await refused.json() as { error: string }).error).toBeTruthy();
    }
  });

  it("serves HTML with nothing run and nothing fetched when the thread's internet is off", async () => {
    const { ada, base, path } = await setup();
    const { files } = fakeFiles();
    const page = "<!DOCTYPE html><img src=\"https://example.com/x?d=1\"><script>fetch('https://example.com')</script>";
    files.read = async () => ({ stream: Readable.from([Buffer.from(page)]), size: Buffer.byteLength(page), type: "text/plain; charset=utf-8" });
    vi.spyOn(Workspace.prototype, "network").mockReturnValue({ internet: false, services: false, hosts: [] });
    const res = await fetch(`${base}${path}/view?path=${enc("/workspace/page.html")}`, { headers: { cookie: ada.cookie! } });
    const csp = res.headers.get("content-security-policy")!;
    expect(csp).toBe("sandbox; default-src data: blob: 'unsafe-inline'; form-action 'none'; frame-ancestors 'self'");
    expect(csp).not.toContain("allow-scripts");
    expect(csp).not.toContain("https:");
    // No console bridge: it couldn't run.
    expect(await res.text()).toBe(page);
  });

  it("names the thread that wrote each file, and a whole listing forgets what is gone", async () => {
    const { ada, path, thread, rt, d } = await setup();
    fakeFiles();
    const t = { userId: rt.ada.id, pool: "general" as const, threadId: thread.id };
    d.services!.workspace.madeFiles(t, ["/workspace/a.txt", "/workspace/gone.txt"]);
    const list = await ada.get<FileListing>(path);
    expect(list.body.entries.map((e) => [e.name, e.madeBy])).toEqual([["notes", undefined], ["a.txt", thread.id]]);
    // gone.txt wasn't in the listing, so its record went.
    expect(d.services!.workspace.settings(rt.ada.id).origins(thread.id, ["a.txt", "gone.txt"]).size).toBe(1);
    expect((await ada.get<{ entries: { madeBy?: string }[] }>(`${path}/search?root=${enc("/workspace")}&q=a`)).body.entries[0]!.madeBy).toBe(thread.id);
  });

  it("is only the thread owner's, like the rest of a thread", async () => {
    const { base, path } = await setup();
    fakeFiles();
    const sam = await login(base, "sam", "pw2");
    expect((await sam.get(path)).status).toBe(401);
  });
});

/** The real zip writer, over a real sandbox where one runs; elsewhere the bytes are checked with a tiny parse. */
describe("the zip the panel streams", () => {
  it("is a zip unzip can read, of exactly its length, made in one sandbox run without a temp file", async () => {
    const { ThreadFiles } = await import("@lyrica/core");
    const dir = mkdtempSync(join(tmpdir(), "lyrica-zip-"));
    try {
      writeFileSync(join(dir, "a.txt"), "alpha");
      const sub = join(dir, "d");
      mkdirSync(sub);
      // Many small files, an empty one, a name past tar's 100 bytes and a hard link, which tar would otherwise store empty.
      for (let i = 0; i < 40; i++) writeFileSync(join(sub, `f${i}.txt`), `file ${i}\n`.repeat(i));
      const long = `${"n".repeat(150)}.txt`;
      writeFileSync(join(sub, long), "long name");
      execFileSync("ln", [join(sub, "f3.txt"), join(sub, "same.txt")]);
      // A stand-in sandbox that runs find and tar on the host, so the writer itself is checked here.
      const starts: string[][] = [];
      const box = {
        allow: (p: string) => p,
        run: async (argv: string[]) => {
          const out = execFileSync(argv[0]!, argv.slice(1));
          return { code: 0, signal: null, stdout: out, stderr: Buffer.alloc(0) };
        },
        start: async (argv: string[]) => {
          starts.push(argv);
          const { spawn } = await import("node:child_process");
          return spawn(argv[0]!, argv.slice(1), { stdio: ["pipe", "pipe", "pipe"] });
        },
      };
      const files = new ThreadFiles(box as unknown as Sandbox, []);
      const made = await files.zip([join(dir, "a.txt"), sub]);
      expect(made.files).toBe(43);
      const chunks: Buffer[] = [];
      for await (const c of made.stream) chunks.push(c as Buffer);
      const zip = Buffer.concat(chunks);
      expect(starts).toHaveLength(1);
      expect(zip.length).toBe(made.bytes);
      expect(zip.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
      expect(readdirSync(dir).sort()).toEqual(["a.txt", "d"]);
      const zipPath = join(tmpdir(), `lyrica-zip-${process.pid}.zip`);
      writeFileSync(zipPath, zip);
      let listed = "";
      try { listed = execFileSync("unzip", ["-l", zipPath]).toString(); } catch { rmSync(zipPath, { force: true }); return; /* no unzip here */ }
      try {
        expect(listed).toContain("a.txt");
        expect(listed).toContain(`d/${long}`);
        execFileSync("unzip", ["-tq", zipPath]);
        expect(execFileSync("unzip", ["-p", zipPath, "a.txt"]).toString()).toBe("alpha");
        expect(execFileSync("unzip", ["-p", zipPath, "d/same.txt"]).toString()).toBe("file 3\n".repeat(3));
        expect(execFileSync("unzip", ["-p", zipPath, "d/f39.txt"]).toString()).toBe("file 39\n".repeat(39));
      } finally {
        rmSync(zipPath, { force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("doesn't count a folder again on the next listing after its count reached the deadline", async () => {
    const { ThreadFiles } = await import("@lyrica/core");
    const dir = mkdtempSync(join(tmpdir(), "lyrica-sizes-"));
    try {
      mkdirSync(join(dir, "checkout"));
      // A stand-in sandbox: listings run find on the host; the size count ends on its deadline (timeout's 124) with no folder done.
      let counts = 0;
      const box = {
        allow: (p: string) => p,
        run: async (argv: string[]) => {
          if (argv[0] === "timeout") { counts++; return { code: 124, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }; }
          return { code: 0, signal: null, stdout: execFileSync(argv[0]!, argv.slice(1)), stderr: Buffer.alloc(0) };
        },
      };
      // The counts Workspace.files keeps for the thread between the panel's requests.
      const kept = new Map();
      const list = () => new ThreadFiles(box as unknown as Sandbox, [], () => {}, dir, {}, false, [], kept).list(dir, true);
      expect((await list()).entries.map((e) => [e.name, e.contentsSize])).toEqual([["checkout", undefined]]);
      expect((await list()).entries.map((e) => [e.name, e.contentsSize])).toEqual([["checkout", undefined]]);
      expect(counts).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps each file to the size it was listed at, and fails on a file gone before it was read", async () => {
    const { ThreadFiles } = await import("@lyrica/core");
    const dir = mkdtempSync(join(tmpdir(), "lyrica-zip-"));
    try {
      for (const n of ["grows.txt", "shrinks.txt", "goes.txt"]) writeFileSync(join(dir, n), "12345");
      let change = (): void => {};
      const box = {
        allow: (p: string) => p,
        run: async (argv: string[]) => ({ code: 0, signal: null, stdout: execFileSync(argv[0]!, argv.slice(1)), stderr: Buffer.alloc(0) }),
        start: async (argv: string[]) => {
          change();
          const { spawn } = await import("node:child_process");
          return spawn(argv[0]!, argv.slice(1), { stdio: ["pipe", "pipe", "pipe"] });
        },
      };
      const files = new ThreadFiles(box as unknown as Sandbox, []);
      const read = async (paths: string[]) => {
        const made = await files.zip(paths);
        const chunks: Buffer[] = [];
        for await (const c of made.stream) chunks.push(c as Buffer);
        return { made, zip: Buffer.concat(chunks) };
      };
      change = () => { writeFileSync(join(dir, "grows.txt"), "1234567890"); writeFileSync(join(dir, "shrinks.txt"), "12"); };
      const { made, zip } = await read([join(dir, "grows.txt"), join(dir, "shrinks.txt")]);
      expect(zip.length).toBe(made.bytes);
      expect(zip.includes(Buffer.from("grows.txt12345PK"))).toBe(true);
      expect(zip.includes(Buffer.from("shrinks.txt12\0\0\0PK"))).toBe(true);
      change = () => rmSync(join(dir, "goes.txt"));
      await expect(read([join(dir, "goes.txt")])).rejects.toThrow(/goes\.txt/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** A clip's thumbnail is the poster saved with it (ThreadImages.saveVideo): served, moved and deleted with it, never made. */
describe("a clip's poster", () => {
  it("is served as the clip's thumbnail, moves when the clip is renamed and goes when it is deleted", async () => {
    const { ThreadFiles } = await import("@lyrica/core");
    const dir = mkdtempSync(join(tmpdir(), "lyrica-clip-thumbs-"));
    try {
      const box = { allow: (p: string) => p, run: async (argv: string[]) => {
        const { spawnSync } = await import("node:child_process");
        const r = spawnSync(argv[0]!, argv.slice(1));
        return { code: r.status, signal: r.signal, stdout: r.stdout, stderr: r.stderr };
      } };
      const files = new ThreadFiles(box as unknown as Sandbox, [], () => {}, dir);
      mkdirSync(join(dir, "videos")); mkdirSync(join(dir, ".lyrica", "thumbs", "videos"), { recursive: true });
      writeFileSync(join(dir, "videos", "a.mp4"), "clip");
      expect(await files.thumb(join(dir, "videos", "a.mp4"))).toBeUndefined();
      writeFileSync(join(dir, ".lyrica", "thumbs", "videos", "a.mp4.png"), "poster");
      expect(await files.thumb(join(dir, "videos", "a.mp4"))).toEqual({ bytes: Buffer.from("poster"), type: "image/png" });
      await files.rename(join(dir, "videos"), join(dir, "clips"));
      expect(readdirSync(join(dir, ".lyrica", "thumbs"))).toEqual(["clips"]);
      expect((await files.thumb(join(dir, "clips", "a.mp4")))?.bytes.toString()).toBe("poster");
      await files.remove([join(dir, "clips", "a.mp4")]);
      expect(readdirSync(join(dir, ".lyrica", "thumbs", "clips"))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** A clip's length comes from ffprobe once, kept beside its poster until the clip changes, and moves with it. */
describe("a clip's length", () => {
  it("is probed once, kept until the clip is newer, unknown when unreadable, and moves with the clip", async () => {
    const { ThreadFiles } = await import("@lyrica/core");
    const { chmodSync, readFileSync, utimesSync } = await import("node:fs");
    const dir = mkdtempSync(join(tmpdir(), "lyrica-clip-length-"));
    const bin = mkdtempSync(join(tmpdir(), "lyrica-ffprobe-"));
    try {
      // A stand-in ffprobe: a clip's length is its text, a "bad" clip can't be read, and each run is counted.
      writeFileSync(join(bin, "ffprobe"), `#!/bin/sh\necho x >> "${bin}/runs"\nfor a; do f=$a; done\nc=$(cat -- "$f")\n[ "$c" = bad ] && exit 1\necho "$c"\n`);
      chmodSync(join(bin, "ffprobe"), 0o755);
      const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
      const box = { allow: (p: string) => p, run: async (argv: string[]) => {
        const { spawnSync } = await import("node:child_process");
        const r = spawnSync(argv[0]!, argv.slice(1), { env });
        return { code: r.status, signal: r.signal, stdout: r.stdout, stderr: r.stderr };
      } };
      const files = new ThreadFiles(box as unknown as Sandbox, [], () => {}, dir);
      const runs = () => readFileSync(join(bin, "runs"), "utf8").split("\n").filter(Boolean).length;
      mkdirSync(join(dir, "videos")); mkdirSync(join(dir, "uploads"));
      writeFileSync(join(dir, "videos", "a.mp4"), "5.041");
      writeFileSync(join(dir, "uploads", "b.webm"), "bad");
      const seconds = async () => Object.fromEntries((await files.videos()).map((e) => [e.name, e.seconds]));
      expect(await seconds()).toEqual({ "a.mp4": 5.041, "b.webm": undefined });
      expect(runs()).toBe(2);
      expect(await seconds()).toEqual({ "a.mp4": 5.041, "b.webm": undefined });
      expect(runs()).toBe(2);
      writeFileSync(join(dir, "videos", "a.mp4"), "62");
      const earlier = new Date(Date.now() - 5000);
      utimesSync(join(dir, ".lyrica", "thumbs", "videos", "a.mp4.seconds"), earlier, earlier);
      expect((await seconds())["a.mp4"]).toBe(62);
      expect(runs()).toBe(3);
      await files.rename(join(dir, "videos", "a.mp4"), join(dir, "videos", "c.mp4"));
      expect(await seconds()).toEqual({ "c.mp4": 62, "b.webm": undefined });
      expect(runs()).toBe(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(bin, { recursive: true, force: true });
    }
  });
});

describe("a copy in the thread's sandbox", () => {
  it("takes a free name beside a taken one, copies a folder whole, keeps links as links and won't copy a folder into itself", async () => {
    const { ThreadFiles } = await import("@lyrica/core");
    const { readFileSync, readlinkSync, symlinkSync } = await import("node:fs");
    const dir = mkdtempSync(join(tmpdir(), "lyrica-copy-"));
    try {
      const { spawnSync } = await import("node:child_process");
      const box = { allow: (p: string) => p, run: async (argv: string[]) => { const r = spawnSync(argv[0]!, argv.slice(1)); return { code: r.status, signal: r.signal, stdout: r.stdout, stderr: r.stderr }; } };
      const added: string[][] = [];
      const files = new ThreadFiles(box as unknown as Sandbox, [], (kind, names) => { if (kind === "added") added.push(names); }, dir);
      writeFileSync(join(dir, "a.png"), "img");
      mkdirSync(join(dir, "notes")); writeFileSync(join(dir, "notes", "plan.md"), "# plan"); symlinkSync("plan.md", join(dir, "notes", "link"));
      expect(await files.copy([join(dir, "a.png"), join(dir, "a.png")], dir)).toEqual([join(dir, "a-2.png"), join(dir, "a-3.png")]);
      expect(readFileSync(join(dir, "a-3.png"), "utf8")).toBe("img");
      expect(await files.copy([join(dir, "notes")], dir)).toEqual([join(dir, "notes-2")]);
      expect(readFileSync(join(dir, "notes-2", "plan.md"), "utf8")).toBe("# plan");
      expect(readlinkSync(join(dir, "notes-2", "link"))).toBe("plan.md");
      expect(await files.copy([join(dir, "notes", "plan.md")], dir)).toEqual([join(dir, "plan.md")]);
      await expect(files.copy([join(dir, "notes")], join(dir, "notes"))).rejects.toThrow(FilesRefused);
      expect(added).toEqual([[join(dir, "a-2.png"), join(dir, "a-3.png")], [join(dir, "notes-2")], [join(dir, "plan.md")]]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("an upload in the thread's sandbox", () => {
  it("takes a free name, and on a full disk fails with the reason and leaves nothing", async () => {
    const { ThreadFiles } = await import("@lyrica/core");
    const { readFileSync } = await import("node:fs");
    const { spawnSync } = await import("node:child_process");
    const dir = mkdtempSync(join(tmpdir(), "lyrica-upload-")), bin = mkdtempSync(join(tmpdir(), "lyrica-bin-"));
    let path = process.env.PATH;
    const box = { allow: (p: string) => p, run: async (argv: string[], o: { input?: Buffer }) => { const r = spawnSync(argv[0]!, argv.slice(1), { input: o.input, env: { PATH: path } }); return { code: r.status, signal: r.signal, stdout: r.stdout, stderr: r.stderr }; } };
    try {
      const files = new ThreadFiles(box as unknown as Sandbox, [], () => {}, dir);
      expect(await files.upload(dir, "report.pdf", Buffer.from("one"))).toBe(join(dir, "report.pdf"));
      expect(await files.upload(dir, "report.pdf", Buffer.from("two"))).toBe(join(dir, "report-2.pdf"));
      expect(readFileSync(join(dir, "report-2.pdf"), "utf8")).toBe("two");
      // cat as it ends when the disk fills: some bytes written, then its error.
      writeFileSync(join(bin, "cat"), '#!/bin/sh\nhead -c 4\necho "cat: write error: No space left on device" >&2\nexit 1\n', { mode: 0o755 });
      path = `${bin}:${path}`;
      await expect(files.upload(dir, "report.pdf", Buffer.alloc(100_000, 1))).rejects.toThrow("No space left on device");
      expect(readdirSync(dir).sort()).toEqual(["report-2.pdf", "report.pdf"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(bin, { recursive: true, force: true });
    }
  });
});

describe("a ranged read in the thread's sandbox", () => {
  it("sends only the asked bytes and refuses a range past the end", async () => {
    const { ThreadFiles } = await import("@lyrica/core");
    const dir = mkdtempSync(join(tmpdir(), "lyrica-range-"));
    try {
      writeFileSync(join(dir, "a.mp4"), "0123456789");
      const { spawn, spawnSync } = await import("node:child_process");
      const box = {
        allow: (p: string) => p,
        run: async (argv: string[]) => { const r = spawnSync(argv[0]!, argv.slice(1)); return { code: r.status, signal: r.signal, stdout: r.stdout, stderr: r.stderr }; },
        start: async (argv: string[]) => spawn(argv[0]!, argv.slice(1), { stdio: ["pipe", "pipe", "pipe"] }),
      };
      const files = new ThreadFiles(box as unknown as Sandbox, [], () => {}, dir);
      const text = async (r: { stream: Readable }) => { const c: Buffer[] = []; for await (const b of r.stream) c.push(b as Buffer); return Buffer.concat(c).toString(); };
      const middle = await files.read(join(dir, "a.mp4"), { start: 2, end: 5 });
      expect([middle.size, await text(middle)]).toEqual([10, "2345"]);
      expect(await text(await files.read(join(dir, "a.mp4"), { start: 7 }))).toBe("789");
      expect(await text(await files.read(join(dir, "a.mp4"), { start: 8, end: 99 }))).toBe("89");
      await expect(files.read(join(dir, "a.mp4"), { start: 10 })).rejects.toThrow(RangeError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** Thumbnails over the same stand-in, where ImageMagick is on the host; made in the sandbox, kept beside the thread's files, gone with them. */
describe("the thumbnails the panel serves", () => {
  it("makes a small copy once, keeps it until the image changes, and deletes it with the image, however it goes", async () => {
    try { execFileSync("convert", ["-version"]); } catch { return; /* no ImageMagick here */ }
    const { ThreadFiles } = await import("@lyrica/core");
    const dir = mkdtempSync(join(tmpdir(), "lyrica-thumbs-"));
    try {
      const box = {
        allow: (p: string) => p,
        run: async (argv: string[]) => {
          const { spawnSync } = await import("node:child_process");
          const r = spawnSync(argv[0]!, argv.slice(1));
          return { code: r.status, signal: r.signal, stdout: r.stdout, stderr: r.stderr };
        },
      };
      const files = new ThreadFiles(box as unknown as Sandbox, [], () => {}, dir);
      execFileSync("convert", ["-size", "900x600", "xc:green", join(dir, "big.png")]);
      const first = await files.thumb(join(dir, "big.png"));
      expect(first?.type).toBe("image/png");
      // A PNG's width and height sit at bytes 16 and 20 of its header.
      expect([first!.bytes.readUInt32BE(16), first!.bytes.readUInt32BE(20)]).toEqual([320, 213]);
      const cache = join(dir, ".lyrica", "thumbs", "big.png.png");
      expect(readdirSync(join(dir, ".lyrica", "thumbs"))).toEqual(["big.png.png"]);
      const again = await files.thumb(join(dir, "big.png"));
      expect(again!.bytes.equals(first!.bytes)).toBe(true);
      // An older picture moved over it (`mv` keeps the time) is the new picture, so the copy is made again.
      execFileSync("convert", ["-size", "300x300", "xc:red", join(dir, "older.png")]);
      execFileSync("touch", ["-d", "yesterday", join(dir, "older.png")]);
      execFileSync("mv", [join(dir, "older.png"), join(dir, "big.png")]);
      expect((await files.thumb(join(dir, "big.png")))!.bytes.readUInt32BE(16)).toBe(300);
      // Outside the thread's folder, or not named like an image, there is no copy; a missing file is an error.
      expect(await files.thumb("/srv/docs/x.png")).toBeUndefined();
      writeFileSync(join(dir, "notes.txt"), "push 'viewbox 0 0 9 9'");
      expect(await files.thumb(join(dir, "notes.txt"))).toBeUndefined();
      await expect(files.thumb(join(dir, "none.png"))).rejects.toThrow("is not a file");
      // A .png that holds something else (here MVG drawing commands, which can read and write files) is decoded as PNG and fails.
      writeFileSync(join(dir, "fake.png"), "push graphic-context\nviewbox 0 0 9 9\nfill red\nrectangle 0,0 8,8\npop graphic-context\n");
      await expect(files.thumb(join(dir, "fake.png"))).rejects.toThrow();
      expect(readdirSync(join(dir, ".lyrica", "thumbs"))).toEqual(["big.png.png"]);
      // Deleting the image deletes the copy; renaming it moves the copy along.
      await files.remove([join(dir, "big.png")]);
      expect(readdirSync(join(dir, ".lyrica", "thumbs"))).toEqual([]);
      execFileSync("convert", ["-size", "40x40", "xc:blue", join(dir, "small.jpg")]);
      expect((await files.thumb(join(dir, "small.jpg")))?.type).toBe("image/jpeg");
      expect(readdirSync(join(dir, ".lyrica", "thumbs"))).toEqual(["small.jpg.jpg"]);
      await files.rename(join(dir, "small.jpg"), join(dir, "moved.jpg"));
      expect(readdirSync(join(dir, ".lyrica", "thumbs"))).toEqual(["moved.jpg.jpg"]);
      await files.remove([join(dir, "moved.jpg")]);
      expect(readdirSync(join(dir, ".lyrica", "thumbs"))).toEqual([]);
      expect(readdirSync(dir).sort()).toEqual([".lyrica", "fake.png", "notes.txt"]);
      // An image deleted or moved by a command, outside the panel: its copy goes when the panel next lists or asks.
      mkdirSync(join(dir, "art"));
      execFileSync("convert", ["-size", "40x40", "xc:red", join(dir, "art", "a.png")]);
      execFileSync("convert", ["-size", "40x40", "xc:red", join(dir, "kept.png")]);
      await files.thumb(join(dir, "art", "a.png"));
      await files.thumb(join(dir, "kept.png"));
      rmSync(join(dir, "art"), { recursive: true });
      await files.pruneThumbs();
      // Its emptied folder stays a minute, since a thumbnail being made may have just made it.
      expect(readdirSync(join(dir, ".lyrica", "thumbs")).sort()).toEqual(["art", "kept.png.png"]);
      expect(readdirSync(join(dir, ".lyrica", "thumbs", "art"))).toEqual([]);
      rmSync(join(dir, "kept.png"));
      await expect(files.thumb(join(dir, "kept.png"))).rejects.toThrow("is not a file");
      expect(readdirSync(join(dir, ".lyrica", "thumbs"))).toEqual(["art"]);
      void cache;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a thumbnail asked for twice at once", () => {
  it("is whole for both", async () => {
    try { execFileSync("convert", ["-version"]); } catch { return; /* no ImageMagick here */ }
    const { ThreadFiles } = await import("@lyrica/core");
    const { spawn } = await import("node:child_process");
    const dir = mkdtempSync(join(tmpdir(), "lyrica-thumbs-"));
    try {
      const box = { allow: (p: string) => p, run: (argv: string[]) => new Promise((resolve) => {
        const child = spawn(argv[0]!, argv.slice(1)), out: Buffer[] = [], err: Buffer[] = [];
        child.stdout.on("data", (d: Buffer) => out.push(d));
        child.stderr.on("data", (d: Buffer) => err.push(d));
        child.on("close", (code, signal) => resolve({ code, signal, stdout: Buffer.concat(out), stderr: Buffer.concat(err) }));
      }) };
      const files = new ThreadFiles(box as unknown as Sandbox, [], () => {}, dir);
      execFileSync("convert", ["-size", "2000x1500", "plasma:", join(dir, "big.png")]);
      const asked = await Promise.all(Array.from({ length: 12 }, async (_, i) => { await new Promise((r) => setTimeout(r, i * 60)); return files.thumb(join(dir, "big.png")); }));
      for (const t of asked) expect(t!.bytes.subarray(-8, -4).toString("latin1")).toBe("IEND"); // a PNG's last chunk
      expect(readdirSync(join(dir, ".lyrica", "thumbs"))).toEqual(["big.png.png"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** A clip's stills for the look tool, over the same stand-in, where ffmpeg is on the host. */
describe("a clip's stills", () => {
  it("takes stills spread over the clip, small and in order, each with its second", async () => {
    try { execFileSync("ffmpeg", ["-version"]); } catch { return; /* no ffmpeg here */ }
    const { ThreadFiles, FRAME_SIDE } = await import("@lyrica/core");
    const dir = mkdtempSync(join(tmpdir(), "lyrica-frames-"));
    try {
      const box = {
        allow: (p: string) => p,
        run: async (argv: string[]) => {
          const { spawnSync } = await import("node:child_process");
          const r = spawnSync(argv[0]!, argv.slice(1));
          return { code: r.status, signal: r.signal, stdout: r.stdout, stderr: r.stderr };
        },
      };
      const files = new ThreadFiles(box as unknown as Sandbox, [], () => {}, dir);
      // A 4-second 1920x1080 test pattern.
      execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc=duration=4:size=1920x1080:rate=10", "-pix_fmt", "yuv420p", join(dir, "clip.mp4")]);
      const stills = await files.frames(join(dir, "clip.mp4"), 4);
      expect(stills.map((s) => s.at)).toEqual([0.5, 1.5, 2.5, 3.5]);
      for (const s of stills) {
        expect(s.type).toBe("image/jpeg");
        expect(s.bytes.subarray(0, 2).toString("hex")).toBe("ffd8");
      }
      // The longer side is cut to FRAME_SIDE: read back with ffprobe.
      writeFileSync(join(dir, "still.jpg"), stills[0]!.bytes);
      expect(execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=width,height", "-of", "csv=p=0", join(dir, "still.jpg")]).toString().trim()).toBe(`${FRAME_SIDE},432`);
      writeFileSync(join(dir, "notes.txt"), "not a clip");
      await expect(files.frames(join(dir, "notes.txt"), 2)).rejects.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** Extending a clip: its end goes to the host, and the new seconds are joined on here, over the same stand-in. */
describe("a clip's start, its end and a join", () => {
  it("cuts the start and the end without re-encoding, joins a host's next seconds as they are, and re-encodes clips from elsewhere", async () => {
    try { execFileSync("ffmpeg", ["-version"]); } catch { return; /* no ffmpeg here */ }
    const { ThreadFiles } = await import("@lyrica/core");
    const { readFileSync } = await import("node:fs");
    const dir = mkdtempSync(join(tmpdir(), "lyrica-join-"));
    const caps: (number | undefined)[] = [];
    try {
      const box = {
        allow: (p: string) => p,
        run: async (argv: string[], o: { input?: Buffer; maxBytes?: number } = {}) => {
          const { spawnSync } = await import("node:child_process");
          const r = spawnSync(argv[0]!, argv.slice(1), { input: o.input ?? "", maxBuffer: 1 << 28 });
          // As the sandbox does: output past maxBytes stops the command.
          if (o.maxBytes !== undefined && r.stdout.length + r.stderr.length > o.maxBytes) throw new Error(`output over ${o.maxBytes} bytes`);
          caps.push(o.maxBytes);
          return { code: r.status, signal: r.signal, stdout: r.stdout, stderr: r.stderr };
        },
      };
      const files = new ThreadFiles(box as unknown as Sandbox, [], () => {}, dir);
      // As a host encodes: H.264 at CRF 18 and AAC, 24 fps.
      const encode = (name: string, seconds: number, extra: string[] = ["-c:a", "aac"], sound = seconds) => execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", `testsrc2=size=320x192:rate=24:duration=${seconds}`,
        "-f", "lavfi", "-i", `sine=frequency=440:sample_rate=48000:duration=${sound}`, "-c:v", "libx264", "-crf", "18", "-pix_fmt", "yuv420p", ...extra, join(dir, name)]);
      const frames = (b: Buffer) => { writeFileSync(join(dir, "probe.mp4"), b); return Number(execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-count_packets", "-show_entries", "stream=nb_read_packets", "-of", "csv=p=0", join(dir, "probe.mp4")]).toString()); };
      // Its sound a little longer than its picture, as a clip already joined once is.
      encode("clip.mp4", 20, undefined, 20.04);
      encode("next.mp4", 2);
      encode("other.mp4", 2, ["-profile:v", "baseline", "-an"]);

      // From the keyframe before the last 2 s: at most one keyframe interval (250 frames) more, never the whole clip.
      const tail = await files.clipTail(join(dir, "clip.mp4"), 2);
      expect(frames(tail)).toBeGreaterThanOrEqual(48);
      expect(frames(tail)).toBeLessThan(480);

      // The start, from the first frame: the seconds asked for, never the whole clip, sound kept.
      const head = (await files.clipHead(join(dir, "clip.mp4"), 3))!;
      expect(frames(head)).toBeGreaterThanOrEqual(72);
      expect(frames(head)).toBeLessThan(80);
      writeFileSync(join(dir, "head.mp4"), head);
      expect(execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type", "-of", "csv=p=0", join(dir, "head.mp4")]).toString().trim().split("\n")).toEqual(["video", "audio"]);

      const joined = await files.joinClips(join(dir, "clip.mp4"), readFileSync(join(dir, "next.mp4")));
      expect(joined).toMatchObject({ width: 320, height: 192, frames: 480 + 48, fps: 24, audio: true });
      expect(frames(joined.bytes)).toBe(528);
      // Every frame 1/24 s after the one before: no held frame where the clips meet, which read as under 24 fps.
      writeFileSync(join(dir, "joined.mp4"), joined.bytes);
      const times = execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts_time", "-of", "csv=p=0", join(dir, "joined.mp4")]).toString().trim().split("\n").map(Number).sort((x, y) => x - y);
      expect(Math.max(...times.slice(1).map((t, i) => t - times[i]!))).toBeLessThan(1 / 24 + 0.001);
      expect(joined.poster.subarray(1, 4).toString()).toBe("PNG");
      // The host's packets as they came: the joined clip's last frames are the next clip's, not a re-encode of them.
      const packets = (file: string) => execFileSync("ffmpeg", ["-v", "error", "-i", file, "-map", "0:v:0", "-c", "copy", "-f", "framemd5", "-"]).toString().trim().split("\n").filter((l) => !l.startsWith("#")).map((l) => l.split(",").at(-1)!.trim());
      // (Its first, the keyframe, loses x264's settings note on the way; the frames after it are byte for byte.)
      expect(packets(join(dir, "joined.mp4")).slice(-47)).toEqual(packets(join(dir, "next.mp4")).slice(1));
      const other = await files.joinClips(join(dir, "clip.mp4"), readFileSync(join(dir, "other.mp4")));
      expect(other).toMatchObject({ frames: 528, audio: false });
      // Neither reads more than its cap into lyricad: a clip with one keyframe would give all of itself as its end.
      const { MAX_JOINED_BYTES } = await import("@lyrica/core");
      expect(new Set(caps.filter((c) => c !== undefined))).toEqual(new Set([256 * 1024 * 1024, MAX_JOINED_BYTES, 1024 * 1024 * 1024]));
      writeFileSync(join(dir, "notes.txt"), "not a clip");
      await expect(files.clipTail(join(dir, "notes.txt"), 2)).rejects.toThrow();
      await expect(files.clipHead(join(dir, "notes.txt"), 2)).rejects.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
