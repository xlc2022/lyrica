import { chmodSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { MemoryDetail, MemoryHistory, ThreadSummary, UserMap } from "@lyrica/daemon/api";
import { browser, daemon, localModel, login, runtime } from "../../daemon/test/helpers.ts";
import { fakeOpenAI } from "../../core/test/fake-openai.ts";
import { chat } from "../chat.ts";
import { Interrupted, type Io } from "../client.ts";
import { mem, render, unrender } from "../mem.ts";

// `lyrica chat` and `lyrica mem` against a real lyricad over its socket,
// with a scripted terminal (docs/daemon.md, "Terminal clients").

type Answer = string | ((question: string, initial?: string) => string);

/** A terminal that answers from a script; past its end, Ctrl-D. */
function fakeIo(answers: Answer[]) {
  const out: string[] = [], err: string[] = [], asked: string[] = [];
  const io: Io = {
    async ask(question, opts = {}) {
      asked.push(question);
      const a = answers.shift();
      if (a === undefined) throw new Interrupted();
      return typeof a === "function" ? a(question, opts.initial) : a;
    },
    out: (t) => void out.push(t),
    err: (t) => void err.push(t),
    onInterrupt: () => () => {},
  };
  return { io, out, err, asked };
}

async function setup(opts: { clientSocket?: string } = {}) {
  const rt = await runtime();
  const dm = await daemon(rt, opts);
  await browser(dm.base).post("/api/unlock", { passphrase: "passphrase" });
  const ada = await login(dm.base, "ada", "pw");
  return { rt, dm, ada, u: `/api/u/${rt.ada.id}`, socket: dm.d.socketPath! };
}

const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => { const p = join(dir, f); return statSync(p).isDirectory() ? [p, ...files(p)] : [p]; });

/** A page of the user's with one line; the line's ID. */
const addLine = async (s: { ada: { post<T>(path: string, body?: unknown): Promise<{ body: T }> }; u: string }, text: string) =>
  (await s.ada.post<MemoryDetail>(`${s.u}/memory/general/pages`, { title: `Page ${Math.random().toString(36).slice(2, 8)}`, summary: "", text: `- ${text}` })).body.item.lines![0]!.id;

describe("lyrica chat and lyrica mem", () => {
  it("sign in over the group socket with a password, and refuse a wrong one or a missing socket", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lyrica-clients-"));
    const clientSocket = join(dir, "lyricad.sock");
    try {
      const s = await setup({ clientSocket });
      expect(statSync(clientSocket).mode & 0o777).toBe(0o660);
      await addLine(s, "{user} keeps marigold seeds in a tin");
      const ok = fakeIo(["pw"]);
      await mem(["search", "marigold", "--login", "ada"], { socket: clientSocket }, ok.io);
      expect(ok.asked).toEqual(["Password: "]);
      expect(ok.out.join("")).toMatch(/general\/l:\S+ {2}line .*keeps marigold seeds in a tin/);

      await expect(mem(["search", "marigold", "--login", "ada"], { socket: clientSocket }, fakeIo(["wrong"]).io)).rejects.toThrow("wrong login or password");
      await expect(mem(["search", "x"], { socket: join(dir, "missing.sock") }, fakeIo([]).io)).rejects.toThrow("lyricad isn't running");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Root reads any socket, so this needs an ordinary account.
  it.skipIf(process.getuid?.() === 0)("tells an account outside the group how to get in", async () => {
    const s = await setup();
    chmodSync(s.socket, 0o000);
    await expect(mem(["search", "x"], { socket: s.socket }, fakeIo([]).io)).rejects.toThrow("lyrica-clients group");
  });

  it("refuse to start lyricad when the group socket's folder is missing", async () => {
    await expect(daemon(await runtime(), { clientSocket: join(tmpdir(), "no-such-lyrica-clients", "lyricad.sock") })).rejects.toThrow();
  });

  it("keeps terminal threads out of the web's list, and web threads out of the terminal's", async () => {
    const s = await setup();
    const web = (await s.ada.post<ThreadSummary>(`${s.u}/threads`, { pool: "general", title: "Garden" })).body;
    const t = fakeIo(["pw"]);
    await chat(["--login", "ada"], { socket: s.socket }, t.io);
    // No terminal threads yet, so it made one and went to the prompt.
    expect(t.asked).toEqual(["Password: ", "> "]);
    const cli = (await s.ada.get<ThreadSummary[]>(`${s.u}/threads?interface=cli`)).body;
    expect(cli.map((x) => x.id)).toHaveLength(1);
    expect(cli[0]!.id).toMatch(/^cli\//);
    expect((await s.ada.get<ThreadSummary[]>(`${s.u}/threads`)).body.map((x) => x.id)).toEqual([web.id]);

    // Next time it offers that one, not the web's.
    const again = fakeIo(["pw", ""]);
    await chat(["--login", "ada"], { socket: s.socket }, again.io);
    expect(again.err.join("\n")).toContain("1. Untitled");
    expect(again.err.join("\n")).not.toContain("Garden");
  });

  it("says why a message can't start a reply, and gives the prompt back", async () => {
    const s = await setup();
    const model = await fakeOpenAI({ label: "local", models: [{ id: "windowless" }], noContext: true });
    await localModel(s.ada, s.rt.ada.id, model.baseUrl, "windowless");
    const t = fakeIo(["pw", "hello", "/exit"]);
    await chat(["--login", "ada"], { socket: s.socket }, t.io);
    expect(t.asked).toEqual(["Password: ", "> ", "> "]);
    expect(t.err.join("\n")).toContain("Not sent: windowless's context window is unknown.");
  });

  it("sleeps with /sleep, asking first where sleep is manual, and waits for no turn", async () => {
    const s = await setup();
    const model = await fakeOpenAI({ label: "local", models: [{ id: "qwen3.8-27b", meta: { n_ctx: 32768 } }] });
    await localModel(s.ada, s.rt.ada.id, model.baseUrl);
    await s.ada.patch(`${s.u}/sleep/general`, { mode: "manual" });
    const t = fakeIo(["pw", "/sleep", "n", "/sleep", "y", "/exit"]);
    await chat(["--login", "ada"], { socket: s.socket }, t.io);
    const ask = "Sleep now? Tidy, dream and wake for the general memory. [y/N] ";
    expect(t.asked).toEqual(["Password: ", "> ", ask, "> ", ask, "> "]);
    // Nothing to sleep on yet: lyricad's own words.
    expect(t.err.at(-1)).toMatch(/^Sleep (started|can't run now)/);
  });

  it("edits a memory as a new revision, keeping its mention tokens, and leaves no file behind", async () => {
    const s = await setup();
    const id = await addLine(s, "{user} keeps marigold seeds in a tin");
    const home = mkdtempSync(join(tmpdir(), "lyrica-home-")), tmp = mkdtempSync(join(tmpdir(), "lyrica-tmp-"));
    const saved = { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR };
    let seen: string | undefined;
    try {
      process.env.HOME = home; process.env.TMPDIR = tmp;
      const t = fakeIo(["pw", "1", (_q, initial) => { seen = initial; return initial!.replace("a tin", "a jar"); }, "s"]);
      await mem(["edit", id, "--login", "ada"], { socket: s.socket }, t.io);
      expect(seen).toBe("{Ada} keeps marigold seeds in a tin");
      const out = fakeIo(["pw"]);
      await mem(["export", id, "--login", "ada"], { socket: s.socket }, out.io);
      expect(out.out.join("")).toContain("keeps marigold seeds in a jar");
      expect(files(home)).toEqual([]);
      expect(files(tmp)).toEqual([]);
    } finally {
      process.env.HOME = saved.HOME;
      if (saved.TMPDIR === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = saved.TMPDIR;
      rmSync(home, { recursive: true, force: true }); rmSync(tmp, { recursive: true, force: true });
    }
    const path = `${s.u}/memory/general/${encodeURIComponent(id)}`;
    expect((await s.ada.get<MemoryDetail>(path)).body.item.text).toBe(`[[u:${s.rt.ada.id}]] keeps marigold seeds in a jar`);
    const history = (await s.ada.get<MemoryHistory>(`${path}/history`)).body;
    expect(history.entries.map((e) => e.body.text)).toEqual([
      `[[u:${s.rt.ada.id}]] keeps marigold seeds in a jar`,
      `[[u:${s.rt.ada.id}]] keeps marigold seeds in a tin`,
    ]);
  });

  it("leaves a mention as its token when its name couldn't be turned back", () => {
    const user = (displayName: string) => ({ displayName, pronouns: { subj: "they", obj: "them", poss: "their", possPro: "theirs", refl: "themself" } });
    const users = { a: user("Sam"), b: user("sam"), c: user("Ada: gardener"), d: user("Ada") } as unknown as UserMap;
    const text = "[[u:a]] and [[u:c:obj]] met [[u:d:poss-pro]]";
    expect(render(text, users, true)).toBe("[[u:a]] and [[u:c:obj]] met {Ada:poss-pro}");
    expect(unrender(render(text, users, true), users)).toBe(text);
  });

  it("leaves a chat whose reply never comes: when lyricad goes away, or at a second Ctrl-C", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lyrica-stand-in-"));
    const socket = join(dir, "lyricad.sock");
    let events: ServerResponse | undefined, sent = () => {};
    // Takes a message and never answers it.
    const server = createServer((req, res) => {
      if (req.url!.endsWith("/events")) { events = res; res.flushHeaders(); return; }
      if (req.url!.endsWith("/messages")) setTimeout(() => sent(), 10);
      res.end(JSON.stringify(req.url === "/api/login" ? { user: { id: "u" } } : req.url!.includes("interface=cli") ? [] : { id: "cli/x" }));
    });
    await new Promise<void>((r) => server.listen(socket, r));
    try {
      sent = () => events!.destroy();
      await expect(chat(["--login", "ada"], { socket }, fakeIo(["pw", "hello"]).io)).rejects.toThrow("connection to lyricad was lost");
      const t = fakeIo(["pw", "hello"]);
      t.io.onInterrupt = (fn) => { sent = () => { fn(); fn(); }; return () => {}; };
      await chat(["--login", "ada"], { socket }, t.io);
      expect(t.err.filter((l) => l === "Stopping…")).toHaveLength(1);
    } finally {
      server.closeAllConnections();
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("forgets only the memories picked", async () => {
    const s = await setup();
    const add = (text: string) => addLine(s, text);
    const ids = [await add("A quokka lives on the island"), await add("The quokka smiles"), await add("A quokka hops at dusk")];
    const t = fakeIo(["pw", "1 3", "y"]);
    await mem(["forget", "quokka", "--login", "ada"], { socket: s.socket }, t.io);
    // The numbers as the list showed them.
    const listed = t.err.filter((l) => /^ +\d+\. /.test(l)).map((l) => ids.find((id) => l.includes(id))!);
    expect([...listed].sort()).toEqual([...ids].sort());
    const gone = [listed[0]!, listed[2]!], kept = listed[1]!;
    expect(t.err.join("\n")).toContain("Forgot 2.");
    for (const id of gone) expect((await s.ada.get(`${s.u}/memory/general/${encodeURIComponent(id)}`)).status).toBe(404);
    expect((await s.ada.get(`${s.u}/memory/general/${encodeURIComponent(kept)}`)).status).toBe(200);

    // "none" forgets nothing.
    await mem(["forget", "quokka", "--login", "ada"], { socket: s.socket }, fakeIo(["pw", "none"]).io);
    expect((await s.ada.get(`${s.u}/memory/general/${encodeURIComponent(kept)}`)).status).toBe(200);
  });
});
