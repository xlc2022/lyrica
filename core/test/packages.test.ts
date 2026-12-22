import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CLEAN_SCRIPT, cleanupReason, TRIM_SCRIPT } from "../src/workspace/packages.ts";
import { CLONE_SCRIPT } from "../src/workspace/index.ts";
import { SETUP_SCRIPT } from "../src/workspace/setup.ts";

// The scripts run here with plain sh, not in the sandbox: what they remove doesn't depend on bwrap. The folders stand
// in for a thread's: `home` is its HOME, `home/repos` its clones, as a clone run and an install leave them.
let dir: string, home: string, repos: string, bin: string;
const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", ["-c", "user.name=Ada", "-c", "user.email=ada@example.com", ...args], { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout;
};
const clean = (withHome = true) => {
  const r = spawnSync("sh", ["-c", CLEAN_SCRIPT, "sh", repos, withHome ? home : ""], { encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
/** A clone of a repository with a lockfile, its packages installed as SETUP_SCRIPT installs them, with a fake npm. */
const installed = (name: string) => {
  const c = join(repos, name);
  mkdirSync(c, { recursive: true });
  git(c, "init", "-q");
  writeFileSync(join(c, "package-lock.json"), "{}");
  writeFileSync(join(c, "README.md"), "hi\n");
  git(c, "add", ".");
  git(c, "commit", "-qm", "first");
  const r = spawnSync("sh", ["-c", SETUP_SCRIPT, "sh", c, "", ""], { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home }, encoding: "utf8" });
  expect(r.status).toBe(0);
  return c;
};

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "packages-")));
  home = join(dir, "home");
  repos = join(home, "repos");
  bin = join(dir, "bin");
  mkdirSync(repos, { recursive: true });
  mkdirSync(bin);
  // npm ci: the top node_modules, a workspace's, and its cache in HOME; each run is recorded.
  writeFileSync(join(bin, "npm"), `#!/bin/sh\necho "npm $*" >> ${join(dir, "runs")}\nmkdir -p node_modules/a web/node_modules/b "$HOME/.npm/_cacache" && echo x > node_modules/a/index.js\n`);
  chmodSync(join(bin, "npm"), 0o755);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("removing a thread's packages", () => {
  it("removes what the install made and keeps the clone, its uncommitted work, its stash and its ignored files", () => {
    const c = installed("lyrica");
    writeFileSync(join(c, "README.md"), "stashed\n");
    git(c, "stash", "-q");
    writeFileSync(join(c, "draft.md"), "not committed\n");
    writeFileSync(join(c, ".env.local"), "kept\n");
    writeFileSync(join(c, ".git", "info", "exclude"), `${readFileSync(join(c, ".git", "info", "exclude"), "utf8")}.env.local\n`);
    mkdirSync(join(c, ".venv", "bin"), { recursive: true });
    mkdirSync(join(home, ".cache", "pip"), { recursive: true });
    mkdirSync(join(home, ".cache", "notes"), { recursive: true });

    const r = clean();
    expect(r).toMatchObject({ code: 0, out: "lyrica-clean 5\n" });
    expect(existsSync(join(c, "node_modules"))).toBe(false);
    expect(existsSync(join(c, "web", "node_modules"))).toBe(false);
    expect(existsSync(join(c, ".venv"))).toBe(false);
    expect(existsSync(join(c, ".git", "lyrica-setup"))).toBe(false);
    expect(existsSync(join(home, ".npm"))).toBe(false);
    expect(existsSync(join(home, ".cache", "pip"))).toBe(false);
    // What isn't a package cache stays, and so does the work.
    expect(existsSync(join(home, ".cache", "notes"))).toBe(true);
    expect(readFileSync(join(c, "draft.md"), "utf8")).toBe("not committed\n");
    expect(readFileSync(join(c, ".env.local"), "utf8")).toBe("kept\n");
    expect(git(c, "stash", "list")).toMatch(/stash@\{0\}/);
    expect(git(c, "log", "--oneline")).toMatch(/first/);
  });

  it("keeps a node_modules git tracks, a clone without the install marker, and what a symlink points at", () => {
    const c = installed("vendored");
    mkdirSync(join(c, "vendor", "node_modules", "kept"), { recursive: true });
    writeFileSync(join(c, "vendor", "node_modules", "kept", "index.js"), "tracked\n");
    git(c, "add", "-f", "vendor");
    git(c, "commit", "-qm", "vendor");
    // A clone the harness never installed in: its packages are the agent's own work.
    const own = join(repos, "own");
    mkdirSync(join(own, ".git"), { recursive: true });
    mkdirSync(join(own, "node_modules", "x"), { recursive: true });
    // A link to a folder elsewhere, named like a clone and like a cache.
    const outside = join(dir, "outside");
    mkdirSync(join(outside, ".git"), { recursive: true });
    writeFileSync(join(outside, ".git", "lyrica-setup"), "x\n");
    mkdirSync(join(outside, "node_modules"));
    symlinkSync(outside, join(repos, "linked"));
    mkdirSync(join(dir, "cache"));
    symlinkSync(join(dir, "cache"), join(home, ".cache"));
    mkdirSync(join(dir, "cache", "uv"));

    expect(clean()).toMatchObject({ code: 0, out: "lyrica-clean 3\n" });
    expect(readFileSync(join(c, "vendor", "node_modules", "kept", "index.js"), "utf8")).toBe("tracked\n");
    expect(existsSync(join(c, "node_modules"))).toBe(false);
    expect(existsSync(join(own, "node_modules", "x"))).toBe(true);
    expect(existsSync(join(outside, "node_modules"))).toBe(true);
    expect(existsSync(join(dir, "cache", "uv"))).toBe(true);
  });

  it("never reads a folder whose name holds a newline as two folders", () => {
    const c = installed("lyrica");
    // `data\nx/node_modules` would read, line by line, as `data` and `x/node_modules`.
    mkdirSync(join(c, "data", "precious"), { recursive: true });
    writeFileSync(join(c, "data", "precious", "work.txt"), "untracked work\n");
    mkdirSync(join(c, "data\nx", "node_modules"), { recursive: true });
    mkdirSync(join(home, "x", "node_modules"), { recursive: true });
    expect(clean(false)).toMatchObject({ code: 0, out: "lyrica-clean 3\n" });
    expect(readFileSync(join(c, "data", "precious", "work.txt"), "utf8")).toBe("untracked work\n");
    expect(existsSync(join(c, "data\nx", "node_modules"))).toBe(false);
    expect(existsSync(join(home, "x", "node_modules"))).toBe(true);
  });

  it("leaves HOME alone when the thread works in its parent's folder", () => {
    installed("lyrica");
    expect(clean(false)).toMatchObject({ code: 0, out: "lyrica-clean 2\n" });
    expect(existsSync(join(home, ".npm"))).toBe(true);
  });

  it("installs again at the next turn's clone run", () => {
    const c = installed("lyrica");
    expect(readFileSync(join(dir, "runs"), "utf8").trim().split("\n")).toHaveLength(1);
    // Without the cleanup, the same install is current and nothing runs.
    spawnSync("sh", ["-c", SETUP_SCRIPT, "sh", c, "", ""], { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home } });
    expect(readFileSync(join(dir, "runs"), "utf8").trim().split("\n")).toHaveLength(1);
    clean();
    const r = spawnSync("sh", ["-c", SETUP_SCRIPT, "sh", c, "", ""], { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home }, encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(readFileSync(join(dir, "runs"), "utf8").trim().split("\n")).toHaveLength(2);
    expect(existsSync(join(c, "node_modules", "a", "index.js"))).toBe(true);
    expect(existsSync(join(c, ".git", "lyrica-setup"))).toBe(true);
  });
});

describe("the download cache's limit", () => {
  const trim = (limitKib: number) => spawnSync("sh", ["-c", TRIM_SCRIPT, "sh", join(dir, "cache"), String(limitKib)], { encoding: "utf8" });
  it("empties the cache past its limit and keeps it under", () => {
    mkdirSync(join(dir, "cache", "npm", "_cacache"), { recursive: true });
    writeFileSync(join(dir, "cache", "npm", "_cacache", "blob"), Buffer.alloc(64 * 1024));
    expect(trim(1024)).toMatchObject({ status: 0, stdout: "" });
    expect(existsSync(join(dir, "cache", "npm", "_cacache", "blob"))).toBe(true);
    expect(trim(8)).toMatchObject({ status: 0, stdout: "lyrica-cache emptied\n" });
    expect(readdirSync(join(dir, "cache"))).toEqual([]);
  });
});

describe("a cleanup's reason", () => {
  it("is the system's words for the error, never the path", () => {
    expect(cleanupReason(1, "rm: cannot remove '/workspace/repos/secret-plan/node_modules/x': Permission denied\n")).toBe("Permission denied");
    expect(cleanupReason(2, "something odd about /workspace/x\n")).toBe("exit code 2");
  });
});

describe("a thread's clone", () => {
  it("starts again after one cut short, and then only fetches", () => {
    const origin = join(dir, "origin"), clone = join(dir, "clones", "garden");
    mkdirSync(origin, { recursive: true });
    git(origin, "init", "-q");
    writeFileSync(join(origin, "README.md"), "hi\n");
    git(origin, "add", "."); git(origin, "commit", "-qm", "first");
    const run = (path = process.env.PATH!) => spawnSync("sh", ["-c", CLONE_SCRIPT, "sh", clone, origin], { env: { PATH: path, HOME: dir }, encoding: "utf8" });
    // A git killed in the middle of its clone, as the time limit kills it: its .git is there and no file.
    const killed = join(dir, "killed");
    mkdirSync(killed);
    writeFileSync(join(killed, "git"), '#!/bin/sh\nfor last; do :; done\nmkdir -p "$last/.git"\nkill -9 $PPID\n');
    chmodSync(join(killed, "git"), 0o755);
    expect(run(`${killed}:${process.env.PATH}`).signal).toBe("SIGKILL");
    expect(run().status).toBe(0);
    expect(readdirSync(clone).sort()).toEqual([".git", "README.md"]);
    expect(readdirSync(join(dir, "clones"))).toEqual(["garden"]);
    writeFileSync(join(clone, "README.md"), "changed\n");
    expect(run().status).toBe(0);
    expect(readFileSync(join(clone, "README.md"), "utf8")).toBe("changed\n");
    // One an earlier lyricad left cut short, in place: a .git that then only fetched, with no branch and no file.
    rmSync(clone, { recursive: true });
    mkdirSync(clone);
    git(clone, "init", "-q"); git(clone, "remote", "add", "origin", origin); git(clone, "fetch", "-q", "origin");
    expect(run().status).toBe(0);
    expect(readdirSync(clone).sort()).toEqual([".git", "README.md"]);
    // A clone whose files are all deleted has a branch and an index: it is left as it is.
    rmSync(join(clone, "README.md"));
    expect(run().status).toBe(0);
    expect(readdirSync(clone)).toEqual([".git"]);
    writeFileSync(join(clone, "README.md"), "hi\n");
    // Something else in the way stays, and git says so.
    rmSync(join(clone, ".git"), { recursive: true });
    const refused = run();
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain("already exists and is not an empty directory");
    expect(readdirSync(clone)).toEqual(["README.md"]);
  });
});
