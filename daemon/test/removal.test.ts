import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FileChanges, Users, type ExecutionTarget, type ToolOps } from "@lyrica/core";
import { recording } from "@lyrica/extension";
import { freshKeyring, profile } from "../../core/test/helpers.ts";
import { applyRemoval, removalPlan, type Entry, type RemovalContext } from "../src/removal.ts";
import { emptyHome, forgetFiles, forgetWorktree, sweepRunWorktrees, sweepSubagentShares } from "../src/sweep.ts";

/** Stands in for the sandbox: the same operations, on the host, in a temp folder. Paths are host paths. */
function localTarget(cwd: string): ExecutionTarget {
  const ops: ToolOps = {
    read: { readFile: (p) => readFile(p), access: async () => {}, detectImageMimeType: async () => null },
    write: { writeFile: (p, c) => writeFile(p, c), mkdir: async (d) => { mkdirSync(d, { recursive: true }); } },
    edit: { readFile: (p) => readFile(p), writeFile: (p, c) => writeFile(p, c), access: async () => {} },
    bash: {
      exec: (command, dir, { onData }) => new Promise((resolve) => {
        const child = spawn("bash", ["-c", command], { cwd: dir });
        child.stdout.on("data", onData);
        child.stderr.on("data", onData);
        child.on("close", (code) => resolve({ exitCode: code }));
      }),
    },
  };
  return { name: "sandbox", cwd: async () => cwd, home: async () => cwd, ops: () => ops, folders: () => [cwd] };
}

async function setup() {
  const keyring = await freshKeyring();
  const users = new Users(keyring);
  const ada = await users.createUser("ada", "pw", profile("Ada"), { admin: true });
  await users.authenticate("ada", "pw");
  const root = mkdtempSync(join(tmpdir(), "lyrica-removal-"));
  const home = join(root, "home");
  const ws = join(root, "ws");
  mkdirSync(home);
  mkdirSync(ws);
  const changes = new FileChanges(() => users.userDb(ada.id), () => home);
  const target = localTarget(ws);
  /** Runs a write through the recording wrapper, as the agent's write tool would in tool call `call`. */
  const write = (call: string, path: string, text: string) =>
    recording(target, target.ops().write, call, (c) => changes.record("general", "web/t", c)).writeFile(path, text);
  const ctx = (removed: Entry[], extra: Partial<RemovalContext> = {}): RemovalContext => ({
    pool: "general", thread: "web/t", removed, subagents: [], threads: [], pins: 0, uploadsKept: new Set(), changes, target,
    targetOf: (name) => (name === "sandbox" ? target : undefined), grants: [{ path: ws, writable: true }], ...extra,
  });
  return { home, ws, changes, target, write, ctx };
}

/** The agent's reply with the given tool calls, as Pi stores it. */
const reply = (n: number, ...calls: { id: string; name: string; args: unknown }[]): Entry => ({
  n, data: { type: "message", message: { role: "assistant", content: calls.map((c) => ({ type: "toolCall", id: c.id, name: c.name, arguments: c.args })) } },
});
const said = (n: number, text: string): Entry => ({ n, data: { type: "message", message: { role: "user", content: text } } });

describe("removing turns that changed files", () => {
  it("deletes what they made, puts back what they changed, and keeps what changed since", async () => {
    const { ws, write, ctx, target, changes } = await setup();
    const made = join(ws, "made.txt");
    const changed = join(ws, "changed.txt");
    const since = join(ws, "since.txt");
    writeFileSync(changed, "original\n");
    writeFileSync(since, "before\n");
    await write("c1", made, "new file");
    await write("c1", changed, "first edit");
    await write("c2", changed, "second edit");
    await write("c2", since, "hers");
    writeFileSync(since, "someone else's\n");
    await write("kept", join(ws, "other.txt"), "from a turn that stays");

    const plan = await removalPlan(ctx([reply(5, { id: "c1", name: "write", args: {} }), reply(7, { id: "c2", name: "edit", args: {} })]));
    expect(plan.files.map(({ path, action, reason, ticked }) => ({ path, action, reason, ticked }))).toEqual([
      { path: made, action: "delete", reason: undefined, ticked: true },
      { path: changed, action: "restore", reason: undefined, ticked: true },
      { path: since, action: "keep", reason: "changed since", ticked: false },
    ]);

    expect(await applyRemoval(plan, ctx([]), changes, new Set())).toEqual({ files: 2, branches: 0 });
    expect(existsSync(made)).toBe(false);
    expect(readFileSync(changed, "utf8")).toBe("original\n");
    expect(readFileSync(since, "utf8")).toBe("someone else's\n");
    expect(readFileSync(join(ws, "other.txt"), "utf8")).toBe("from a turn that stays");
    // Settled: the removed turns' records and snapshots are gone.
    expect(changes.forCalls("general", "web/t", ["c1", "c2"])).toEqual([]);
  });

  it("puts back what a file held before the earliest change, a subagent's or the agent's", async () => {
    const { ws, ctx, target, changes } = await setup();
    const shared = join(ws, "shared.txt");
    writeFileSync(shared, "original\n");
    // The agent's subagent changes it first, then the agent does.
    await recording(target, target.ops().write, "s1", (c) => changes.record("general", "web/sub", c)).writeFile(shared, "subagent's");
    await new Promise((r) => setTimeout(r, 5));
    await recording(target, target.ops().write, "c1", (c) => changes.record("general", "web/t", c)).writeFile(shared, "hers");
    const plan = await removalPlan(ctx([reply(3, { id: "c1", name: "write", args: {} })], { subagents: [{ thread: "web/sub", entries: [] }] }));
    await applyRemoval(plan, ctx([]), changes, new Set());
    expect(readFileSync(shared, "utf8")).toBe("original\n");
  });

    it("leaves an unticked item as it is", async () => {
    const { ws, write, ctx, target, changes } = await setup();
    const made = join(ws, "made.txt");
    await write("c1", made, "new file");
    const plan = await removalPlan(ctx([reply(3, { id: "c1", name: "write", args: {} })]));
    await applyRemoval(plan, ctx([]), changes, new Set([plan.files[0]!.id]));
    expect(readFileSync(made, "utf8")).toBe("new file");
  });

  it("puts back a file's bytes exactly, and never records one it couldn't read", async () => {
    const { ws, write, ctx, target, changes } = await setup();
    const bin = join(ws, "data.bin");
    const bytes = Buffer.from([0, 255, 128, 10, 13, 0xc3, 0x28]);
    writeFileSync(bin, bytes);
    await write("c1", bin, "text now");
    await applyRemoval(await removalPlan(ctx([reply(2, { id: "c1", name: "write", args: {} })])), ctx([]), changes, new Set());
    expect(readFileSync(bin)).toEqual(bytes);

    // A file that exists but can't be read (a directory stands in) can't be put back, so it isn't recorded.
    const unreadable = join(ws, "dir");
    mkdirSync(unreadable);
    await write("c2", unreadable, "x").catch(() => {});
    expect(changes.forCalls("general", "web/t", ["c2"])).toEqual([]);
  });

  it("deletes uploads only the removed messages mention", async () => {
    const { ws, ctx, target, changes } = await setup();
    mkdirSync(join(ws, "uploads"));
    for (const f of ["a.png", "b.png"]) writeFileSync(join(ws, "uploads", f), f);
    const plan = await removalPlan(ctx([said(4, `see ${ws}/uploads/a.png and ${ws}/uploads/b.png, and ${ws}/uploads/gone.png`)], { uploadsKept: new Set([`${ws}/uploads/b.png`]) }));
    expect(plan.files).toEqual([{ id: expect.any(String), path: `${ws}/uploads/a.png`, action: "delete", reason: "upload", ticked: true }]);
    await applyRemoval(plan, ctx([]), changes, new Set());
    expect(readdirSync(join(ws, "uploads"))).toEqual(["b.png"]);
    // Punctuation after a path isn't part of it.
    expect((await removalPlan(ctx([said(5, `here: ${ws}/uploads/b.png.`)]))).files.map((f) => f.path)).toEqual([`${ws}/uploads/b.png`]);
    // A project chat's uploads are in its shared/ folder.
    mkdirSync(join(ws, "shared", "uploads"), { recursive: true });
    writeFileSync(join(ws, "shared", "uploads", "c.png"), "c");
    expect((await removalPlan(ctx([said(6, `see ${ws}/shared/uploads/c.png`)]))).files.map((f) => f.path)).toEqual([`${ws}/shared/uploads/c.png`]);
  });

  it("lists branches the removed commands made: without commits ticked, with commits not", async () => {
    const { ws, ctx, target, changes } = await setup();
    const git = (...args: string[]) => execFileSync("git", ["-C", ws, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "first");
    git("branch", "empty");
    git("checkout", "-q", "-b", "busy");
    git("commit", "-q", "--allow-empty", "-m", "work");
    git("checkout", "-q", "main");

    const removed = [reply(9,
      { id: "b1", name: "bash", args: { command: "git checkout -b empty && git checkout main" } },
      { id: "b2", name: "bash", args: { command: `cd ${ws} && git switch -c busy` } },
      { id: "b3", name: "bash", args: { command: "ls" } },
    )];
    const plan = await removalPlan(ctx(removed));
    expect(plan.branches.map(({ branch, commits, ticked }) => ({ branch, commits, ticked }))).toEqual([
      { branch: "empty", commits: false, ticked: true },
      { branch: "busy", commits: true, ticked: false },
    ]);
    expect(plan.commands).toHaveLength(3);
    expect(await applyRemoval(plan, ctx([]), changes, new Set())).toEqual({ files: 0, branches: 1 });
    expect(git("branch", "--format=%(refname:short)").toString().trim().split("\n").sort()).toEqual(["busy", "main"]);
  });

  it("says what it can't reach when the thread's home is locked", async () => {
    const { ws, write, ctx } = await setup();
    await write("c1", join(ws, "made.txt"), "x");
    const plan = await removalPlan(ctx([reply(2, { id: "c1", name: "write", args: {} })], { target: undefined }));
    expect(plan.files).toEqual([expect.objectContaining({ action: "keep", reason: "unreachable", ticked: false })]);
  });
});

describe("the sweep of change records", () => {
  it("removes records and snapshots older than its cutoff, and snapshots no record names", async () => {
    const { home, ws, write, changes } = await setup();
    writeFileSync(join(ws, "f.txt"), "old");
    await write("c1", join(ws, "f.txt"), "new");
    const stray = join(home, "snapshots", "0".repeat(32));
    writeFileSync(stray, "x");
    utimesSync(stray, new Date(Date.now() - 3600_000), new Date(Date.now() - 3600_000));
    expect(changes.sweep(new Date(Date.now() - 864e5))).toEqual({ records: 0, snapshots: 1 });
    expect(changes.sweep(new Date(Date.now() + 1000))).toEqual({ records: 1, snapshots: 0 });
    expect(readdirSync(join(home, "snapshots"))).toEqual([]);
  });

  it("takes a forgotten thread's records, snapshots and folders at once, and leaves other threads' alone", async () => {
    const { home, ws, write, changes } = await setup();
    writeFileSync(join(ws, "f.txt"), "before");
    await write("c1", join(ws, "f.txt"), "after");
    for (const dir of ["threads/web%2Ft/docs", "claude/web%2Ft", "threads/web%2Fu/shared/web%2Ft", "threads/web%2Fu/shared/notes", "tmp/web%2Ft", "browser/web%2Ft/Default"]) mkdirSync(join(home, dir), { recursive: true });
    writeFileSync(join(home, "threads/web%2Ft/docs/notes.md"), "x");
    expect(readdirSync(join(home, "snapshots"))).toHaveLength(1);

    // Its folder, its Claude Code folder, its lasting /tmp, its browser profile and its own part of its family's /shared.
    expect(await forgetFiles(home, changes, "general", ["web/t"], [], () => false)).toBe(5);
    expect(readdirSync(join(home, "threads/web%2Fu/shared"))).toEqual(["notes"]);
    expect(readdirSync(join(home, "tmp"))).toEqual([]);
    expect(readdirSync(join(home, "browser"))).toEqual([]);
    // A `shared` a thread made a link is never followed.
    const outside = mkdtempSync(join(tmpdir(), "lyrica-outside-"));
    mkdirSync(join(outside, "web%2Fv"));
    mkdirSync(join(home, "threads/web%2Fw"));
    symlinkSync(outside, join(home, "threads/web%2Fw/shared"));
    await forgetFiles(home, changes, "general", ["web/v"], [], () => false);
    expect(existsSync(join(outside, "web%2Fv"))).toBe(true);
    rmSync(outside, { recursive: true, force: true });
    expect(changes.forThreads("general", ["web/t"])).toEqual([]);
    expect(readdirSync(join(home, "snapshots"))).toEqual([]);
    expect(readdirSync(join(home, "threads"))).toEqual(["web%2Fu", "web%2Fw"]);
    expect(readdirSync(join(home, "claude"))).toEqual([]);
  });

  it("takes the empty parts of /shared made for subagents, and keeps one with files, a thread's own and a linked shared", () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "lyrica-sub-shares-")));
    try {
      for (const dir of ["threads/web%2Fp/shared/web%2Fs1", "threads/web%2Fp/shared/web%2Fs2", "threads/web%2Fp/shared/web%2Ft", "threads/web%2Fp/shared/uploads"]) mkdirSync(join(home, dir), { recursive: true });
      writeFileSync(join(home, "threads/web%2Fp/shared/web%2Fs2/notes.md"), "x");
      const outside = mkdtempSync(join(tmpdir(), "lyrica-outside-"));
      mkdirSync(join(outside, "web%2Fs3"));
      mkdirSync(join(home, "threads/web%2Fq"));
      symlinkSync(outside, join(home, "threads/web%2Fq/shared"));
      expect(sweepSubagentShares(home, (id) => id.startsWith("web/s"))).toBe(1);
      expect(readdirSync(join(home, "threads/web%2Fp/shared")).sort()).toEqual(["uploads", "web%2Fs2", "web%2Ft"]);
      expect(existsSync(join(outside, "web%2Fs3"))).toBe(true);
      rmSync(outside, { recursive: true, force: true });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("sweeps old run worktrees from a thread's own folder, and never from where a link it made points", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "lyrica-run-trees-")));
    try {
      const thread = join(root, "thread"), linked = join(root, "linked"), outside = join(root, "outside");
      const old = new Date(Date.now() - 864e5);
      for (const dir of [join(thread, "worktrees/d1-0"), join(thread, "worktrees/d2-0"), join(outside, "photos-2024")]) { mkdirSync(dir, { recursive: true }); utimesSync(dir, old, old); }
      mkdirSync(linked);
      symlinkSync(outside, join(linked, "worktrees"));
      symlinkSync(join(outside, "photos-2024"), join(thread, "worktrees/d3-0"));
      const since = new Date(Date.now() - 3600_000);
      expect(await sweepRunWorktrees(thread, since, new Set(["d2"]), [])).toBe(1);
      expect(readdirSync(join(thread, "worktrees")).sort()).toEqual(["d2-0", "d3-0"]);
      expect(await sweepRunWorktrees(linked, since, new Set(), [])).toBe(0);
      expect(existsSync(join(outside, "photos-2024"))).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("empties a wiped home's folders, browser profiles and its pools' Nix stores, read-only store paths included", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "lyrica-wipe-home-")));
    try {
      const path = join(home, "nix", "general", "store", "00000000000000000000000000000000-source");
      mkdirSync(join(path, "src"), { recursive: true });
      writeFileSync(join(path, "src", "notes.md"), "a thread's file, copied in by a flake build");
      mkdirSync(join(home, "nix", "private", "var", "nix"), { recursive: true });
      for (const dir of [join(path, "src"), path, join(home, "nix", "general", "store")]) chmodSync(dir, 0o555);
      mkdirSync(join(home, "threads", "web%2Ft"), { recursive: true });
      mkdirSync(join(home, "claude", "web%2Ft"), { recursive: true });
      mkdirSync(join(home, "browser", "web%2Ft"), { recursive: true });
      writeFileSync(join(home, "browser", "web%2Ft", "Cookies"), "a login");
      await emptyHome(home, []);
      for (const dir of ["threads", "claude", "browser", "nix"]) expect(readdirSync(join(home, dir))).toEqual([]);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it("removes a forgotten thread's own worktree, and git's record of it, keeping the branch", async () => {
    const { home, ws, changes } = await setup();
    const repo = join(ws, "repo"); mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
    git("init", "-q");
    git("-c", "user.name=Example", "-c", "user.email=example@example.invalid", "commit", "-q", "--allow-empty", "-m", "initial");
    const tree = join(home, "threads", "web%2Ft", "worktrees", "repo");
    git("worktree", "add", "-q", "-b", "lyrica/example/part", tree);
    writeFileSync(join(tree, "unfinished.ts"), "export const unfinished = true;\n");
    expect(await forgetFiles(home, changes, "general", ["web/t"], [repo], () => false)).toBe(1);
    expect(existsSync(join(home, "threads", "web%2Ft"))).toBe(false);
    expect(git("worktree", "list")).not.toContain(tree);
    expect(git("branch", "--list", "lyrica/example/part")).toContain("lyrica/example/part");
  });

  it("keeps a forgotten thread's folder while a thread in the other pool has the same id", async () => {
    const { home, changes } = await setup();
    mkdirSync(join(home, "threads/web%2Ft"), { recursive: true });
    expect(await forgetFiles(home, changes, "general", ["web/t"], [], (id) => id === "web/t")).toBe(0);
    expect(readdirSync(join(home, "threads"))).toEqual(["web%2Ft"]);
  });

  it("forgets git's record of a worktree it removes, so its branch can be deleted, and only in a folder the user may grant", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "lyrica-prune-")));
    const repo = join(root, "src", "lyrica");
    mkdirSync(repo, { recursive: true });
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "first");
    const run = join(root, "home", "threads", "t", "worktrees", "r1-1");
    mkdirSync(run, { recursive: true });
    git("worktree", "add", "-q", "-b", "lyrica/r1-1", join(run, "lyrica"));

    // Outside the folders the user may grant: left alone.
    expect(forgetWorktree(join(run, "lyrica"), [join(root, "elsewhere")])).toBe(false);
    expect(forgetWorktree(join(run, "lyrica"), [join(root, "src")])).toBe(true);
    rmSync(run, { recursive: true, force: true });
    git("branch", "-D", "lyrica/r1-1");
    expect(git("branch", "--list", "lyrica/*")).toBe("");
  });
});
