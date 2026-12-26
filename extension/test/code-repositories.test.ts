import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ExecutionTarget } from "@lyrica/core";
import { checkoutsOf, codeRepositories, hasRepository, repoRules, RULES_HEADING, RULES_PER_REPO } from "../src/code-repositories.ts";

/** Runs argv on this machine, as the sandbox would in the thread's folders. */
const local = { run: async (argv: string[]) => {
  const r = spawnSync(argv[0]!, argv.slice(1));
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
} } as unknown as ExecutionTarget;

function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "rules-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  execFileSync("git", ["init", "-q", dir]);
  execFileSync("git", ["-C", dir, "add", "-A"]);
  return dir;
}

describe("code repository context", () => {
  it("reads branch and ten subjects against origin’s base in one command, the path an argument, never script", async () => {
    // A real repository with an origin whose HEAD is main, and a branch two commits past it.
    const origin = repo({ "a.txt": "a" });
    execFileSync("git", ["-C", origin, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "First"]);
    const dir = join(mkdtempSync(join(tmpdir(), "status-")), "a;echo unsafe");
    execFileSync("git", ["clone", "-q", origin, dir]);
    execFileSync("git", ["-C", dir, "checkout", "-qb", "feature/fix"]);
    for (const subject of ["Add check", "Fix addition"]) execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", subject]);
    const calls: string[][] = [];
    const target = { run: async (argv: string[]) => { calls.push(argv); return (local.run as (a: string[]) => unknown)(argv); } } as unknown as ExecutionTarget;
    const context = await codeRepositories(target, [{ name: "garden/controller", path: dir }], ["garden/controller PR #4: tests: passed"]);
    expect(context).toMatch(/^garden\/controller: feature\/fix \(base origin\/(main|master)\)\nFix addition\nAdd check\ngarden\/controller PR #4: tests: passed$/);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.at(-1)).toBe(dir);
    // The base branch renamed on origin, and fetched: origin/HEAD still names the old one here.
    const old = execFileSync("git", ["-C", dir, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"]).toString().trim();
    const now = old === "origin/main" ? "origin/master" : "origin/main";
    execFileSync("git", ["-C", dir, "update-ref", `refs/remotes/${now}`, old]);
    execFileSync("git", ["-C", dir, "update-ref", "-d", `refs/remotes/${old}`]);
    expect(await codeRepositories(target, [{ name: "garden/controller", path: dir }])).toBe(`garden/controller: feature/fix (base ${now})\nFix addition\nAdd check`);
    expect(await codeRepositories(target, [])).toBeUndefined();
  });
  it("says a folder that isn't a repository is unavailable", async () => {
    expect(await codeRepositories(local, [{ name: "garden/controller", path: mkdtempSync(join(tmpdir(), "plain-")) }])).toBe("garden/controller: repository status unavailable");
  });
  it("reports an unavailable clone without blocking a turn", async () => {
    const target = { run: async () => { throw new Error("missing"); } } as unknown as ExecutionTarget;
    expect(await codeRepositories(target, [{ name: "garden/controller", path: "/missing" }])).toBe("garden/controller: repository status unavailable");
  });
});

describe("repository rules in code turns", () => {
  it("reads AGENTS.md from each checkout once, and lists nested ones", async () => {
    const a = repo({ "AGENTS.md": "Run npm test before committing.\n", "web/AGENTS.md": "Use the design tokens.\n", "src/x.ts": "" });
    mkdirSync(join(a, "src", "deep"), { recursive: true });
    const rules = await repoRules(local, [a, join(a, "src")]);
    expect(rules).toContain(RULES_HEADING);
    expect(rules).toContain(`<repository path="${a}" file="AGENTS.md">\nRun npm test before committing.`);
    expect(rules).toContain("Nested instructions (read the one for a folder before working in it): web/AGENTS.md");
    // The same repository through a subfolder isn't read twice.
    expect(rules!.split("<repository ").length).toBe(2);
  });

  it("reads a repository's instructions again only when its HEAD or instruction files change, with a cache", async () => {
    const a = repo({ "AGENTS.md": "Run npm test before committing.\n", "web/AGENTS.md": "Use the design tokens.\n" });
    const calls: string[][] = [];
    const target = { run: async (argv: string[]) => { calls.push(argv); return (local.run as (x: string[]) => unknown)(argv); } } as unknown as ExecutionTarget;
    const cache = new Map();
    const first = await repoRules(target, [a], cache);
    const read = calls.length;
    expect(read).toBeGreaterThan(1);
    expect(await repoRules(target, [a], cache)).toBe(first);
    expect(calls.length - read).toBe(1);
    // An edit to AGENTS.md (a later mtime) is read again, committed or not.
    writeFileSync(join(a, "AGENTS.md"), "Run the linter too.\n");
    execFileSync("touch", ["-d", "2099-01-01", join(a, "AGENTS.md")]);
    expect(await repoRules(target, [a], cache)).toContain("Run the linter too.");
  });

  it("falls back to CLAUDE.md and expands its @ lines inside the repository only", async () => {
    const b = repo({ "CLAUDE.md": "@docs/rules.md\n@../outside.md\nKeep diffs small.\n", "docs/rules.md": "Tabs, not spaces." });
    const rules = await repoRules(local, [b]);
    expect(rules).toContain('file="CLAUDE.md"');
    expect(rules).toContain("Tabs, not spaces.\n@../outside.md\nKeep diffs small.");
  });

  it("cuts a long file at a line end, naming where the rest is, and skips what isn't a repository", async () => {
    const c = repo({ "AGENTS.md": "rule line\n".repeat(2000) });
    const rules = await repoRules(local, ["/nonexistent", c]);
    expect(rules).toContain(`… (cut here: read the rest in ${c}/AGENTS.md)`);
    expect(rules!.length).toBeLessThan(RULES_PER_REPO + 1000);
    expect(await repoRules(local, ["/nonexistent"])).toBeUndefined();
    expect(await repoRules(local, [repo({ "README.md": "hi" })])).toBeUndefined();
  });

  it("finds a thread's checkouts: worktrees over the folders they replace, clones, writable grants", () => {
    const s = { grants: [{ path: "/srv/game", writable: true }, { path: "/srv/site", writable: true }, { path: "/srv/docs", writable: false }],
      threadWork: { worktrees: [{ repo: "/srv/game", path: "/workspace/worktrees/game" }] } };
    expect(checkoutsOf(s, [{ path: "/workspace/repos/lyrica" }])).toEqual(["/workspace/worktrees/game", "/workspace/repos/lyrica", "/srv/site"]);
  });
});

describe("hasRepository", () => {
  it("finds a writable folder in a work tree, a clone or a worktree, and builds the target only for a folder to look at", async () => {
    const dir = repo({ "README.md": "x" });
    const unbuilt = () => { throw new Error("the home workspace is not mounted"); };
    expect(await hasRepository(unbuilt, { grants: [{ path: dir, writable: false }] })).toBe(false);
    expect(await hasRepository(unbuilt, { grants: [] }, [{ path: "/workspace/repos/lyrica" }])).toBe(true);
    expect(await hasRepository(() => local, { grants: [{ path: dir, writable: true }] })).toBe(true);
    expect(await hasRepository(() => local, { grants: [{ path: tmpdir(), writable: true }] })).toBe(false);
    // A target that can't be built is the caller's to report, never a quiet "no".
    await expect(hasRepository(unbuilt, { grants: [{ path: dir, writable: true }] })).rejects.toThrow("not mounted");
  });
});
