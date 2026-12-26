import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { regenerable, saveBeforeDiscard, saveBeforeRemove, savedNote } from "../src/workspace.ts";
import { cleanRepos, dirs, git, localTarget, repo, saved } from "./git-repo.ts";

// Work git is about to throw away is saved first, against a real repository.

afterEach(cleanRepos);


describe("saved before discarding", () => {
  it("keeps changed, staged and untracked files, and leaves the tree and index as they were", async () => {
    const d = repo();
    writeFileSync(join(d, "a.txt"), "two\n");
    writeFileSync(join(d, "staged.txt"), "staged\n");
    git(d, "add", "staged.txt");
    writeFileSync(join(d, "new.txt"), "new\n");
    writeFileSync(join(d, "ignored.txt"), "ignored\n");
    const status = git(d, "status", "--porcelain");
    const saves = await saveBeforeDiscard(localTarget(d), ["."]);
    expect(git(d, "status", "--porcelain")).toBe(status);
    const [ref] = saved(d);
    expect(ref).toMatch(/^refs\/lyrica\/saved\/\d{8}T\d{6}Z-[0-9a-f]{7}$/);
    // What the agent is told: the ref, and how to bring the work back.
    expect(saves).toEqual([{ dir: d, ref }]);
    expect(savedNote(saves)).toContain(`git checkout ${ref} -- :/`);
    expect(git(d, "show", `${ref}:a.txt`)).toBe("two");
    expect(git(d, "show", `${ref}:staged.txt`)).toBe("staged");
    expect(git(d, "show", `${ref}:new.txt`)).toBe("new");
    expect(git(d, "ls-tree", "--name-only", ref!)).not.toContain("ignored.txt");
    // What the save is for: after a hard reset and a clean, it brings the work back.
    git(d, "reset", "-q", "--hard");
    git(d, "clean", "-qfd");
    git(d, "checkout", ref!, "--", ".");
    expect(readFileSync(join(d, "new.txt"), "utf8")).toBe("new\n");
  });

  it("saves the whole tree from a subfolder", async () => {
    const d = repo();
    mkdirSync(join(d, "src"));
    writeFileSync(join(d, "a.txt"), "two\n");
    writeFileSync(join(d, "src", "b.txt"), "new\n");
    const saves = await saveBeforeDiscard(localTarget(d), ["src"]);
    const [ref] = saved(d);
    expect(saves).toEqual([{ dir: join(d, "src"), ref }]);
    git(d, "reset", "-q", "--hard");
    git(d, "clean", "-qfd", "src");
    mkdirSync(join(d, "src"), { recursive: true });
    git(join(d, "src"), "checkout", ref!, "--", ":/");
    expect([readFileSync(join(d, "a.txt"), "utf8"), readFileSync(join(d, "src", "b.txt"), "utf8")]).toEqual(["two\n", "new\n"]);
  });

  it("saves nothing in a clean repository or a folder that isn't one", async () => {
    const d = repo();
    expect(await saveBeforeDiscard(localTarget(d), ["."])).toEqual([]);
    expect(saved(d)).toEqual([]);
    const plain = mkdtempSync(join(tmpdir(), "plain-"));
    dirs.push(plain);
    await expect(saveBeforeDiscard(localTarget(plain), ["."])).resolves.toEqual([]);
    // A folder that isn't there can't hold the work git acts on: that save failed, so the command still asks.
    await expect(saveBeforeDiscard(localTarget(plain), ["missing"])).resolves.toEqual([{ dir: join(plain, "missing"), failed: true, missing: true }]);
    expect(savedNote([{ dir: "/x", failed: true, missing: true }])).toBe("");
  });

  it("keep a deleted checkout's unsaved work and unpushed commits in a bundle outside it, which a fresh clone fetches back", async () => {
    const origin = repo();
    const parent = mkdtempSync(join(tmpdir(), "parent-"));
    dirs.push(parent);
    git(parent, "clone", "-q", origin, "work");
    const work = join(parent, "work");
    writeFileSync(join(work, "b.txt"), "committed here only\n");
    git(work, "add", "b.txt");
    git(work, "commit", "-q", "-m", "unpushed");
    writeFileSync(join(work, "a.txt"), "changed\n");
    const bundles = join(parent, "saved");
    const saves = await saveBeforeRemove(localTarget(parent), ["work"], bundles);
    expect(saves).toHaveLength(1);
    expect(saves[0]!.dir).toBe(work);
    expect(saves[0]!.bundle).toMatch(new RegExp(`^${bundles}/work-\\d{8}T\\d{6}Z-\\d+\\.bundle$`));
    rmSync(work, { recursive: true, force: true });
    // Starting over: a fresh clone, then what the note says.
    git(parent, "clone", "-q", origin, "again");
    const again = join(parent, "again");
    git(again, "fetch", "-q", saves[0]!.bundle!, "+refs/heads/*:refs/lyrica/restored/*", "+refs/lyrica/saved/*:refs/lyrica/saved/*");
    expect(git(again, "show", "refs/lyrica/restored/main:b.txt")).toBe("committed here only");
    const [ref] = saved(again);
    git(again, "checkout", ref!, "--", ".");
    expect(readFileSync(join(again, "a.txt"), "utf8")).toBe("changed\n");
    expect(savedNote(saves)).toContain(saves[0]!.bundle!);
  });

  it("keep each of two deleted checkouts of the same name in a bundle of its own", async () => {
    const parent = mkdtempSync(join(tmpdir(), "parent-"));
    dirs.push(parent);
    const target = localTarget(parent), bundles = join(parent, "saved");
    for (const side of ["a", "b"]) {
      mkdirSync(join(parent, side));
      git(parent, "clone", "-q", repo(), `${side}/work`);
      writeFileSync(join(parent, side, "work", "new.txt"), side);
    }
    const saves = await saveBeforeRemove(target, ["a", "b"], bundles);
    expect(saves).toHaveLength(2);
    expect(new Set(saves.map((s) => s.bundle)).size).toBe(2);
  });

  it("keep every stash, a detached commit and earlier saves of a deleted checkout", async () => {
    const parent = mkdtempSync(join(tmpdir(), "parent-"));
    dirs.push(parent);
    const origin = repo(), work = join(parent, "work");
    git(parent, "clone", "-q", origin, "work");
    const stashed = ["one", "two"].map((text) => { writeFileSync(join(work, "a.txt"), text); git(work, "stash", "-q"); return git(work, "rev-parse", "refs/stash"); });
    writeFileSync(join(work, "a.txt"), "earlier");
    const [earlier] = await saveBeforeDiscard(localTarget(work), ["."]);
    git(work, "checkout", "-q", "--", ".");
    git(work, "checkout", "-q", "--detach");
    writeFileSync(join(work, "a.txt"), "loose");
    git(work, "commit", "-qam", "loose");
    const loose = git(work, "rev-parse", "HEAD");
    git(work, "checkout", "-q", "main");
    git(work, "checkout", "-q", loose);
    const [save] = await saveBeforeRemove(localTarget(parent), ["work"], join(parent, "saved"));
    rmSync(work, { recursive: true, force: true });
    git(parent, "clone", "-q", origin, "again");
    const again = join(parent, "again");
    git(again, "fetch", "-q", save!.bundle!, "+refs/lyrica/saved/*:refs/lyrica/saved/*");
    expect(saved(again).sort()).toEqual([earlier!.ref!, `refs/lyrica/saved/head-${loose.slice(0, 7)}`, ...stashed.map((c) => `refs/lyrica/saved/stash-${c.slice(0, 7)}`)].sort());
    git(again, "stash", "apply", "-q", `refs/lyrica/saved/stash-${stashed[0]!.slice(0, 7)}`);
    expect(readFileSync(join(again, "a.txt"), "utf8")).toBe("one");
  });

  it("expand globs and home as the command will, and leave the bundles' own folder out", async () => {
    const parent = mkdtempSync(join(tmpdir(), "parent-"));
    dirs.push(parent);
    mkdirSync(join(parent, "repos"));
    for (const name of ["a b", "c"]) {
      git(parent, "clone", "-q", repo(), `repos/${name}`);
      writeFileSync(join(parent, "repos", name, "a.txt"), "changed\n");
    }
    const names = async (dir: string, bundles: string) => (await saveBeforeRemove(localTarget(parent), [dir], bundles)).map((s) => s.dir);
    const all = [join(parent, "repos", "a b"), join(parent, "repos", "c")];
    expect(await names("repos/*", join(parent, "saved"))).toEqual(all);
    expect(await names("repo[s]/?", join(parent, "saved"))).toEqual([all[1]]);
    expect(await names("*", join(parent, "repos", "saved"))).toEqual([]);
    const home = process.env.HOME;
    process.env.HOME = parent;
    try {
      expect(await names("~/repos/c", join(parent, "saved"))).toEqual([all[1]]);
      // The home folder holds the bundles, so nothing is said to be saved in what the command deletes.
      for (const dir of ["~", "~/", "~/."]) expect(await names(dir, join(parent, "saved"))).toEqual([]);
    } finally { process.env.HOME = home; }
  });

  it("say so when a bundle can't be made, or the folder can't be told", async () => {
    const d = repo();
    writeFileSync(join(d, "a.txt"), "changed\n");
    const saves = await saveBeforeRemove(localTarget(d), ["."], "/dev/null/saved");
    expect(saves).toEqual([{ dir: d, failed: true }]);
    // A line too long for one script never runs it.
    const many = Array.from({ length: 6000 }, (_, i) => `a-long-folder-name-${i}`);
    expect(await saveBeforeRemove(localTarget(d), many, "/dev/null/saved")).toEqual([{ dir: "a-long-folder-name-0 and 5999 more", failed: true }]);
    expect(savedNote([...saves, { dir: "$DIR", unknown: true }])).toBe(`[The uncommitted work in ${d} couldn't be saved before this ran.]\n[Nothing in $DIR was saved before this ran, because the folder it names couldn't be told.]`);
  });

  it("bundle nothing for a clean, pushed checkout or a folder with none", async () => {
    const origin = repo();
    const parent = mkdtempSync(join(tmpdir(), "parent-"));
    dirs.push(parent);
    git(parent, "clone", "-q", origin, "work");
    expect(await saveBeforeRemove(localTarget(parent), ["work", "missing"], join(parent, "saved"))).toEqual([]);
    // Deleting the folder the bundles would go to saves nothing, rather than a bundle that goes with it.
    writeFileSync(join(parent, "work", "a.txt"), "changed\n");
    expect(await saveBeforeRemove(localTarget(parent), ["."], join(parent, "saved"))).toEqual([]);
  });
});

describe("build output the thread made", () => {
  it("is a git-ignored folder in the thread's own folder that git tracks nothing in", async () => {
    const d = repo();
    writeFileSync(join(d, ".gitignore"), "node_modules/\n/dist\nlinked\n");
    mkdirSync(join(d, "node_modules", "pkg"), { recursive: true });
    mkdirSync(join(d, "dist"));
    mkdirSync(join(d, "build"));
    writeFileSync(join(d, "build", "x.sh"), "echo\n");
    git(d, "add", ".");
    git(d, "commit", "-q", "-m", "build");
    const t = localTarget(d);
    expect(await regenerable(t, ["node_modules", "./dist/"], [d])).toBe(true);
    // Nothing there to delete, in a folder that is there.
    expect(await regenerable(t, ["coverage"], [d])).toBe(true);
    // Tracked, outside the thread's folder, a folder of its own repository, or behind a link: no.
    expect(await regenerable(t, ["build"], [d])).toBe(false);
    expect(await regenerable(t, ["node_modules", "build"], [d])).toBe(false);
    expect(await regenerable(t, ["node_modules"], ["/workspace"])).toBe(false);
    expect(await regenerable(t, ["nowhere/dist"], [d])).toBe(false);
    git(join(d, "dist"), "init", "-q");
    expect(await regenerable(t, ["dist"], [d])).toBe(false);
    symlinkSync(join(d, "build"), join(d, "linked"));
    expect(await regenerable(t, ["linked"], [d])).toBe(false);
    // A build-output name that links to a folder git ignores: with a trailing slash, rm would empty that folder.
    mkdirSync(join(d, "data", "keep"), { recursive: true });
    writeFileSync(join(d, ".gitignore"), "node_modules\n/dist\nlinked\ndata/\n");
    rmSync(join(d, "node_modules"), { recursive: true });
    symlinkSync(join(d, "data"), join(d, "node_modules"));
    expect(await regenerable(t, ["node_modules/"], [d])).toBe(false);
    expect(await regenerable(t, ["node_modules//"], [d])).toBe(false);
    expect(await regenerable(t, ["node_modules"], [d])).toBe(false);
    // Not in a git checkout at all: nothing says it is output.
    const plain = mkdtempSync(join(tmpdir(), "plain-"));
    dirs.push(plain);
    mkdirSync(join(plain, "dist"));
    expect(await regenerable(localTarget(plain), ["dist"], [plain])).toBe(false);
  });
});
