// The changes view's reads (git-changes.ts): a real repository on this machine, git run by argv as the sandbox
// would run it, and what the view shows of it: the branch against its base, each commit, uncommitted work.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { commitFiles, fileSides, fileSidesMany, parseLog, parseNumstat, repositoryChanges, SIDE_LIMIT, WORKING, type ExecutionTarget } from "../src/index.ts";

const local = { name: "sandbox", run: async (argv: string[]) => {
  const r = spawnSync(argv[0]!, argv.slice(1), { maxBuffer: 64 * 1024 * 1024 });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
} } as unknown as ExecutionTarget;

const dir = mkdtempSync(join(tmpdir(), "changes-"));
const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=Ada", "-c", "user.email=ada@example.test", ...args]).toString();
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("the changes a thread made", () => {
  it("reads the branch against its base: commits, the files, uncommitted work, both sides of a file", async () => {
    git("init", "-q", "-b", "main");
    writeFileSync(join(dir, "a.txt"), "one\ntwo\nthree\n");
    writeFileSync(join(dir, "b.txt"), "gone soon\n");
    writeFileSync(join(dir, "c.txt"), "to be moved\n");
    git("add", "-A"); git("commit", "-q", "-m", "Start");
    git("checkout", "-q", "-b", "feature/view");
    writeFileSync(join(dir, "a.txt"), "one\ntwo changed\nthree\n");
    unlinkSync(join(dir, "b.txt"));
    writeFileSync(join(dir, "new.txt"), "fresh\n");
    git("mv", "c.txt", "moved.txt");
    git("add", "-A"); git("commit", "-q", "-m", "Change things");
    writeFileSync(join(dir, "a.txt"), "one\ntwo changed\nthree\nfour\n");
    writeFileSync(join(dir, "untracked.txt"), "not yet\nadded\n");
    writeFileSync(join(dir, "pic.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]));

    const r = await repositoryChanges(local, { name: "garden/controller", path: dir });
    expect(r.branch).toBe("feature/view");
    expect(r.base).toBe("main");
    expect(r.commits.map((c) => c.subject)).toEqual(["Change things"]);
    expect(r.commits[0]!.author).toBe("Ada");
    expect(r.uncommitted).toBe(true);
    expect(r.files.map((f) => [f.path, f.kind, f.added, f.removed])).toEqual([
      ["a.txt", "modified", 2, 1], ["b.txt", "deleted", 0, 1], ["moved.txt", "renamed", 0, 0], ["new.txt", "added", 1, 0],
      ["pic.png", "added", 0, 0], ["untracked.txt", "added", 2, 0],
    ]);
    expect(r.files.find((f) => f.path === "moved.txt")?.oldPath).toBe("c.txt");
    expect(r.files.find((f) => f.path === "pic.png")?.binary).toBe(true);

    const commit = await commitFiles(local, dir, r.commits[0]!.hash);
    expect(commit.map((f) => [f.path, f.kind])).toEqual([["a.txt", "modified"], ["b.txt", "deleted"], ["moved.txt", "renamed"], ["new.txt", "added"]]);
    const working = await commitFiles(local, dir, WORKING);
    expect(working.map((f) => [f.path, f.kind, f.added])).toEqual([["a.txt", "modified", 1], ["pic.png", "added", 0], ["untracked.txt", "added", 2]]);

    expect(await fileSides(local, dir, "a.txt", undefined, "all")).toEqual({ before: "one\ntwo\nthree\n", after: "one\ntwo changed\nthree\nfour\n" });
    expect(await fileSides(local, dir, "a.txt", undefined, WORKING)).toEqual({ before: "one\ntwo changed\nthree\n", after: "one\ntwo changed\nthree\nfour\n" });
    expect(await fileSides(local, dir, "a.txt", undefined, r.commits[0]!.hash)).toEqual({ before: "one\ntwo\nthree\n", after: "one\ntwo changed\nthree\n" });
    expect(await fileSides(local, dir, "b.txt", undefined, "all")).toEqual({ before: "gone soon\n" });
    expect(await fileSides(local, dir, "moved.txt", "c.txt", "all")).toEqual({ before: "to be moved\n", after: "to be moved\n" });
    expect(await fileSides(local, dir, "untracked.txt", undefined, "all")).toEqual({ after: "not yet\nadded\n" });
    expect(await fileSides(local, dir, "pic.png", undefined, "all")).toEqual({ binary: true });
    symlinkSync("a.txt", join(dir, "link.txt"));
    expect(await fileSides(local, dir, "link.txt", undefined, "all")).toEqual({ after: "a.txt\n" });
    await expect(fileSides(local, dir, "../etc/passwd", undefined, "all")).rejects.toThrow("not a path");
    await expect(commitFiles(local, dir, "HEAD; rm -rf /")).rejects.toThrow("not a commit");
  });

  it("reads a pull request's head branch when the checkout sits behind on its base", async () => {
    // A clone on `main` while the pull request's work is on its head branch, in a worktree of the same clone:
    // the checked-out branch reads as nothing against the base, the head branch holds the changes.
    const sub = join(dir, "pull");
    execFileSync("git", ["init", "-q", "-b", "main", sub]);
    const inSub = (...args: string[]) => execFileSync("git", ["-C", sub, "-c", "user.name=Ada", "-c", "user.email=ada@example.test", ...args]).toString();
    writeFileSync(join(sub, "a.txt"), "one\n");
    inSub("add", "-A"); inSub("commit", "-q", "-m", "Start");
    inSub("branch", "feature/sort");
    writeFileSync(join(sub, "a.txt"), "one\ntwo\n"); inSub("add", "-A"); inSub("commit", "-q", "-m", "Merged since");
    execFileSync("git", ["-C", sub, "update-ref", "refs/remotes/origin/main", "HEAD"]);
    inSub("checkout", "-q", "feature/sort");
    writeFileSync(join(sub, "a.txt"), "one\ntwo changed\n");
    writeFileSync(join(sub, "sort.ts"), "export const byName = (a: string, b: string) => a.localeCompare(b);\n");
    inSub("add", "-A"); inSub("commit", "-q", "-m", "The table sorts by its heads");
    inSub("checkout", "-q", "main");
    const sha = inSub("rev-parse", "feature/sort").trim();
    const head = { branch: "feature/sort", sha };

    const empty = await repositoryChanges(local, { name: "garden/controller", path: sub });
    expect(empty.branch).toBe("main");
    expect(empty.files).toEqual([]);
    expect(empty.commits).toEqual([]);

    const pull = await repositoryChanges(local, { name: "garden/controller", path: sub }, head);
    expect(pull.branch).toBe("feature/sort");
    expect(pull.base).toBe("origin/main");
    expect(pull.commits.map((c) => c.subject)).toEqual(["The table sorts by its heads"]);
    expect(pull.uncommitted).toBe(false);
    expect(pull.files.map((f) => [f.path, f.kind, f.added, f.removed])).toEqual([["a.txt", "modified", 1, 0], ["sort.ts", "added", 1, 0]]);

    expect(await fileSides(local, sub, "a.txt", undefined, "all", head)).toEqual({ before: "one\n", after: "one\ntwo changed\n" });
    expect(await fileSidesMany(local, sub, [{ path: "a.txt" }, { path: "sort.ts" }], "all", head)).toEqual([
      { before: "one\n", after: "one\ntwo changed\n" },
      { after: "export const byName = (a: string, b: string) => a.localeCompare(b);\n" },
    ]);
    // The working tree stays the checked-out branch's: "all" reads the head branch, WORKING still reads the
    // local commit and the working tree, even with the pull request's head branch off the checkout.
    writeFileSync(join(sub, "a.txt"), "one\ntwo\nlocal edit\n");
    expect(await fileSides(local, sub, "a.txt", undefined, "all", head)).toEqual({ before: "one\n", after: "one\ntwo changed\n" });
    expect(await fileSides(local, sub, "a.txt", undefined, WORKING, head)).toEqual({ before: "one\ntwo\n", after: "one\ntwo\nlocal edit\n" });
    // A head branch the checkout is on, or one that isn't there, reads as before.
    writeFileSync(join(sub, "a.txt"), "one\ntwo\n");
    const onHead = await repositoryChanges(local, { name: "garden/controller", path: sub }, { branch: "main", sha });
    expect(onHead.branch).toBe("main");
    expect(onHead.files).toEqual([]);
    const absent = await repositoryChanges(local, { name: "garden/controller", path: sub }, { branch: "feature/elsewhere", sha: "0".repeat(40) });
    expect(absent.branch).toBe("main");
    expect(absent.files).toEqual([]);
    // Pushed and left: the local branch is gone, origin's copy of it is read, then the head commit itself.
    inSub("update-ref", "refs/remotes/origin/feature/sort", sha);
    inSub("branch", "-D", "-q", "feature/sort");
    const pushed = await repositoryChanges(local, { name: "garden/controller", path: sub }, head);
    expect([pushed.branch, pushed.files.length]).toEqual(["feature/sort", 2]);
    inSub("update-ref", "-d", "refs/remotes/origin/feature/sort");
    const bySha = await repositoryChanges(local, { name: "garden/controller", path: sub }, head);
    expect([bySha.branch, bySha.files.length, bySha.commits.length]).toEqual(["feature/sort", 2, 1]);
    expect(await fileSides(local, sub, "sort.ts", undefined, "all", head)).toEqual({ after: "export const byName = (a: string, b: string) => a.localeCompare(b);\n" });

    // Merged with a merge commit and origin's main fetched: the head is in the base, so against origin's main it reads
    // as nothing. With the base the pull request was opened against, it still reads as its changes.
    const openedOn = inSub("rev-parse", "main").trim();
    inSub("merge", "-q", "--no-ff", "-X", "theirs", "-m", "Merge the sort", sha);
    inSub("update-ref", "refs/remotes/origin/main", "HEAD");
    expect((await repositoryChanges(local, { name: "garden/controller", path: sub }, head)).files).toEqual([]);
    const merged = await repositoryChanges(local, { name: "garden/controller", path: sub }, { ...head, base: openedOn });
    expect([merged.branch, merged.files.map((f) => [f.path, f.added, f.removed]), merged.commits.map((c) => c.subject)])
      .toEqual(["feature/sort", [["a.txt", 1, 0], ["sort.ts", 1, 0]], ["The table sorts by its heads"]]);
    expect(await fileSides(local, sub, "a.txt", undefined, "all", { ...head, base: openedOn })).toEqual({ before: "one\n", after: "one\ntwo changed\n" });
    // The checkout on the merged head branch reads the same; one on another branch never borrows the pull request's base.
    inSub("checkout", "-q", "-b", "feature/sort", sha);
    const onBranch = await repositoryChanges(local, { name: "garden/controller", path: sub }, { ...head, base: openedOn });
    expect(onBranch.files.map((f) => f.path)).toEqual(["a.txt", "sort.ts"]);
    expect(await fileSides(local, sub, "a.txt", undefined, "all", { ...head, base: openedOn })).toEqual({ before: "one\n", after: "one\ntwo changed\n" });
    inSub("checkout", "-q", "main");
    expect((await repositoryChanges(local, { name: "garden/controller", path: sub }, { branch: "feature/other", sha: "0".repeat(40), base: openedOn })).files).toEqual([]);
  });

  it("reads a checkout's changes and several files' sides in two sandbox runs, not one per git command", async () => {
    const sub = join(dir, "batch");
    execFileSync("git", ["init", "-q", "-b", "main", sub]);
    const inSub = (...args: string[]) => execFileSync("git", ["-C", sub, "-c", "user.name=Ada", "-c", "user.email=ada@example.test", ...args]).toString();
    writeFileSync(join(sub, "a.txt"), "one\ntwo\n");
    writeFileSync(join(sub, "old.txt"), "old\n");
    inSub("add", "-A"); inSub("commit", "-q", "-m", "Start");
    inSub("checkout", "-q", "-b", "feature/batch");
    writeFileSync(join(sub, "a.txt"), "one\ntwo changed\nthree\n");
    writeFileSync(join(sub, "new.txt"), "fresh\n");
    writeFileSync(join(sub, "pic.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]));
    inSub("mv", "old.txt", "moved.txt");
    inSub("add", "-A"); inSub("commit", "-q", "-m", "Batch");
    let runs = 0;
    const counting = { name: "sandbox", run: async (argv: string[]) => {
      runs++;
      const r = spawnSync(argv[0]!, argv.slice(1), { maxBuffer: 64 * 1024 * 1024 });
      return { code: r.status, stdout: r.stdout, stderr: r.stderr };
    } } as unknown as ExecutionTarget;

    const changes = await repositoryChanges(counting, { name: "garden/controller", path: sub });
    expect(runs).toBe(2);
    expect(changes.files.map((f) => [f.path, f.kind, f.added, f.removed])).toEqual([
      ["a.txt", "modified", 2, 1], ["moved.txt", "renamed", 0, 0], ["new.txt", "added", 1, 0], ["pic.png", "added", 0, 0],
    ]);
    runs = 0;
    const sides = await fileSidesMany(counting, sub, [{ path: "a.txt" }, { path: "moved.txt", oldPath: "old.txt" }, { path: "new.txt" }, { path: "pic.png" }], "all");
    expect(runs).toBe(2);
    expect(sides).toEqual([
      { before: "one\ntwo\n", after: "one\ntwo changed\nthree\n" },
      { before: "old\n", after: "old\n" },
      { after: "fresh\n" },
      { binary: true },
    ]);
    runs = 0;
    expect(await fileSidesMany(counting, sub, [{ path: "a.txt" }], changes.commits[0]!.hash)).toEqual([{ before: "one\ntwo\n", after: "one\ntwo changed\nthree\n" }]);
    expect(runs).toBe(1);
  });

  it("reads no more of a huge file than it takes to say so, and leaves the repository's index alone", async () => {
    const big = join(dir, "big");
    execFileSync("git", ["init", "-q", "-b", "main", big]);
    const inBig = (...args: string[]) => execFileSync("git", ["-C", big, "-c", "user.name=Ada", "-c", "user.email=ada@example.test", ...args]).toString();
    writeFileSync(join(big, "run.log"), "line\n".repeat(1_000_000));
    writeFileSync(join(big, "data.bin"), Buffer.alloc(2_000_000));
    writeFileSync(join(big, "a.txt"), "one\n");
    inBig("add", "-A"); inBig("commit", "-q", "-m", "Start");
    writeFileSync(join(big, "run.log"), "more\n".repeat(1_000_000));
    let bytes = 0;
    const counted = { name: "sandbox", run: async (argv: string[], o: never) => { const r = await local.run!(argv, o); bytes += r.stdout.length; return r; } } as unknown as ExecutionTarget;
    expect(await fileSidesMany(counted, big, [{ path: "run.log" }, { path: "data.bin" }, { path: "a.txt" }], WORKING))
      .toEqual([{ tooLarge: true }, { binary: true }, { before: "one\n", after: "one\n" }]);
    expect(bytes).toBeLessThan(5 * SIDE_LIMIT);
    // A file touched and unchanged: git status would write that to the index, under the lock the agent's own git needs.
    utimesSync(join(big, "a.txt"), new Date(), new Date(Date.now() - 60_000));
    const index = readFileSync(join(big, ".git", "index"));
    await repositoryChanges(local, { name: "big", path: big });
    expect(readFileSync(join(big, ".git", "index")).equals(index)).toBe(true);
  });

  it("reads a renamed main branch's copies against the new name, and a repository with no commit yet", async () => {
    const root = mkdtempSync(join(tmpdir(), "changes-"));
    const at = (repo: string, ...args: string[]) => execFileSync("git", ["-C", join(root, repo), "-c", "user.name=Ada", "-c", "user.email=ada@example.test", ...args], { stdio: "pipe" }).toString();
    try {
      execFileSync("git", ["init", "-q", "-b", "master", join(root, "origin")]);
      writeFileSync(join(root, "origin", "a.txt"), "one\n");
      at("origin", "add", "-A"); at("origin", "commit", "-q", "-m", "Start");
      execFileSync("git", ["clone", "-q", join(root, "origin"), join(root, "copy")], { stdio: "pipe" });
      at("copy", "checkout", "-q", "-b", "work");
      writeFileSync(join(root, "copy", "b.txt"), "two\n");
      at("copy", "add", "-A"); at("copy", "commit", "-q", "-m", "Mine");
      at("origin", "branch", "-m", "master", "main");
      at("copy", "update-ref", "-d", "refs/remotes/origin/master");
      at("copy", "fetch", "-q", "origin", "main:refs/remotes/origin/main");
      const copy = await repositoryChanges(local, { name: "copy", path: join(root, "copy") });
      expect([copy.base, copy.commits.map((c) => c.subject), copy.files.map((f) => f.path)]).toEqual(["origin/main", ["Mine"], ["b.txt"]]);

      execFileSync("git", ["init", "-q", "-b", "main", join(root, "new")]);
      writeFileSync(join(root, "new", "staged.txt"), "in\n");
      at("new", "add", "-A");
      writeFileSync(join(root, "new", "loose.txt"), "out\n");
      const fresh = await repositoryChanges(local, { name: "new", path: join(root, "new") });
      expect([fresh.commits, fresh.uncommitted]).toEqual([[], true]);
      for (const files of [fresh.files, await commitFiles(local, join(root, "new"), WORKING)]) {
        expect(files.map((f) => [f.path, f.kind, f.added])).toEqual([["loose.txt", "added", 1], ["staged.txt", "added", 1]]);
      }
      expect(await fileSides(local, join(root, "new"), "staged.txt", undefined, "all")).toEqual({ after: "in\n" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("parses numstat with renames and binaries, and the log format", () => {
    expect(parseNumstat(["3\t1\ta.txt", "-\t-\tpic.png", "0\t0\t", "old/c.txt", "new/c.txt", ""].join("\0"))).toEqual([
      { path: "a.txt", kind: "modified", added: 3, removed: 1 },
      { path: "pic.png", kind: "modified", added: 0, removed: 0, binary: true },
      { path: "new/c.txt", oldPath: "old/c.txt", kind: "renamed", added: 0, removed: 0 },
    ]);
    expect(parseLog("abc\x1fFix it\x1fAda\x1f2026-10-22T01:00:00+00:00\x1e\ndef\x1fStart\x1fSam\x1f2026-10-21T01:00:00+00:00\x1e\n")).toEqual([
      { hash: "abc", subject: "Fix it", author: "Ada", at: "2026-10-22T01:00:00+00:00" },
      { hash: "def", subject: "Start", author: "Sam", at: "2026-10-21T01:00:00+00:00" },
    ]);
  });
});
