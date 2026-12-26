import { execFile, execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir, userInfo } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { openEncrypted } from "@lyrica/core";

// The updater's scripts (daemon/deploy/updater) against a temporary prefix,
// as an unprivileged user: a local git remote, a stand-in build and smoke
// test, a fake systemctl, and a fake lyricad answering on update.sock.

const UPDATER = fileURLToPath(new URL("../deploy/updater", import.meta.url));
const UNITS = ["lyricad.service", "lyrica-caddy.service", "lyrica-tailscaled.service", "lyrica-update.service", "lyrica-update.path", "lyrica-rollback.service", "lyrica-probation.service"];
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const c of cleanup.splice(0).reverse()) await c(); });

type Schema = { self: number; user: number; pool: number };
const S = (self: number, user: number, pool: number): Schema => ({ self, user, pool });

async function world(nix = false) {
  const root = mkdtempSync(join(tmpdir(), "lyrica-updater-"));
  // Releases are read-only: writable again first, for a non-root run.
  cleanup.push(() => { execFileSync("chmod", ["-R", "u+w", root]); rmSync(root, { recursive: true, force: true }); });
  const d = (p: string) => { mkdirSync(join(root, p), { recursive: true }); return join(root, p); };
  const prefix = d("opt"), state = d("state"), update = d("update"), snapshots = d("snapshots"), fake = d("fake"), origin = join(root, "origin.git");

  const systemd = d("systemd");
  for (const unit of UNITS) writeFileSync(join(systemd, unit), "installed unit\n");

  // systemctl: lyricad's state in a file, every call logged.
  writeFileSync(join(fake, "systemctl"), `#!/usr/bin/env bash
echo "$*" >>"${fake}/calls"
case "$1" in
  is-active) cat "${fake}/lyricad" 2>/dev/null || echo inactive ;;
  stop) echo inactive >"${fake}/lyricad" ;;
  start) echo active >"${fake}/lyricad" ;;
  show) echo 4242 ;;
esac
`);
  // The build: RELEASE.json's version comes from \`node bin/lyrica version --json\`; here, schema.json in the commit.
  writeFileSync(join(fake, "node"), `#!/usr/bin/env bash\n[ "$1" = -p ] && exec cat "${fake}/abi"\njq -c '{version: "0.1.0", build: "x", schema: .schema, minReader: .minReader}' schema.json\n`);
  writeFileSync(join(fake, "build"), "#!/usr/bin/env bash\ntouch \"$1/built\"\n");
  for (const f of ["systemctl", "node", "build"]) chmodSync(join(fake, f), 0o755);
  writeFileSync(join(fake, "abi"), "127\n");
  writeFileSync(join(fake, "lyricad"), "active\n");

  // The data: two databases, and the update socket's fake lyricad.
  mkdirSync(join(state, "users", "u1"), { recursive: true });
  writeFileSync(join(state, "self.db"), "self v0");
  writeFileSync(join(state, "users", "u1", "user.db"), "user v0");
  const lyricad = { busy: [] as unknown[], drains: 0, undrains: 0 };
  const server: Server = createServer((req, res) => {
    const json = (b: unknown) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(b)); };
    if (req.url === "/health") {
      const broken = existsSync(join(prefix, "current", "BROKEN"));
      return json({ commit: "x", locked: false, checks: [{ name: "databases", ok: true }, { name: "web", ok: !broken }] });
    }
    if (req.url === "/drain") { lyricad.drains++; return json({ busy: lyricad.busy }); }
    if (req.url === "/undrain") { lyricad.undrains++; return json({ ok: true }); }
    res.statusCode = 404; res.end();
  });
  await new Promise<void>((r) => server.listen(join(state, "update.sock"), r));
  cleanup.push(() => new Promise<void>((r) => server.close(() => r())));

  // The repository: main, and update tags on it.
  const git = (...args: string[]) => execFileSync("git", args, { cwd: join(root, "work"), stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
  mkdirSync(join(root, "work"));
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com"); git("config", "user.name", "T");
  execFileSync("git", ["init", "-q", "--bare", origin]);
  git("remote", "add", "origin", origin);
  execFileSync("git", ["init", "-q", "--bare", join(prefix, "repo.git")]);
  execFileSync("git", ["--git-dir", join(prefix, "repo.git"), "remote", "add", "origin", origin]);
  mkdirSync(join(root, "work", "daemon", "deploy"), { recursive: true });
  for (const unit of UNITS) writeFileSync(join(root, "work", "daemon", "deploy", unit), "installed unit\n");
  const release = (name: string, schema: Schema, minReader: Schema, o: { broken?: boolean; branch?: string; lightweight?: boolean } = {}) => {
    if (o.branch) git("checkout", "-q", "-B", o.branch);
    writeFileSync(join(root, "work", "schema.json"), JSON.stringify({ schema, minReader }));
    if (o.broken) writeFileSync(join(root, "work", "BROKEN"), ""); else rmSync(join(root, "work", "BROKEN"), { force: true });
    git("add", "-A"); git("commit", "-q", "--allow-empty", "-m", name);
    if (o.lightweight) git("tag", `update/${name}`); else git("tag", "-a", `update/${name}`, "-m", `Update ${name}: what it changes`);
    git("push", "-q", "origin", o.branch ?? "main", "--tags");
    if (o.branch) git("checkout", "-q", "main");
    return git("rev-parse", "HEAD" + (o.branch ? `@{0}` : ""));
  };

  const env: NodeJS.ProcessEnv = {
    ...process.env, PATH: `${fake}:${process.env.PATH}`, LYRICA_TEST: "1", LYRICA_USER: userInfo().username, LYRICA_BUILD_USER: userInfo().username,
    LYRICA_UPDATER_LIB: UPDATER, LYRICA_UPDATER_BIN: UPDATER, LYRICA_PREFIX: prefix, LYRICA_STATE: state, LYRICA_UPDATE_DIR: update,
    LYRICA_SNAPSHOTS: snapshots, LYRICA_SYSTEMCTL: join(fake, "systemctl"), LYRICA_NIX: nix ? "1" : "", LYRICA_SYSTEMD_DIR: systemd, LYRICA_PROFILE: join(root, "profile"), LYRICA_NODE: join(fake, "node"),
    LYRICA_UPDATE_BUILD: join(fake, "build"), LYRICA_UPDATE_SMOKE: "true", LYRICA_DRAIN_POLL: "1", LYRICA_DRAIN_SECONDS: "2",
    LYRICA_PROBATION_SECONDS: "0", LYRICA_PROBATION_POLL: "1",
  };
  if (nix) {
    const pkg = d("package");
    mkdirSync(join(pkg, "bin"));
    writeFileSync(join(pkg, "bin", "lyrica"), `#!/bin/bash\necho '${JSON.stringify({ version: "0.1.0", schema: S(1, 1, 1), minReader: S(1, 1, 1) })}'\n`);
    chmodSync(join(pkg, "bin", "lyrica"), 0o755);
    writeFileSync(join(fake, "nix"), `#!/bin/bash\necho '${pkg}'\n`);
    writeFileSync(join(fake, "nix-store"), "#!/bin/bash\nexit 0\n");
    writeFileSync(join(fake, "nix-env"), "#!/bin/bash\nln -sfn \"$4\" \"$2\"\n");
    for (const f of ["nix", "nix-store", "nix-env"]) chmodSync(join(fake, f), 0o755);
  }
  const run = (script: string, ...args: string[]) => new Promise<{ code: number; out: string; err: string }>((resolve) => {
    execFile(join(UPDATER, script), args, { env, timeout: 60_000 }, (err, out, errOut) => resolve({ code: err ? (err as { code?: number }).code ?? 1 : 0, out, err: errOut }));
  });
  const json = (f: string) => JSON.parse(readFileSync(join(update, f), "utf8"));
  const current = () => readlinkSync(join(prefix, "current")).replace("releases/", "");
  const calls = () => (existsSync(join(fake, "calls")) ? readFileSync(join(fake, "calls"), "utf8").trim().split("\n") : []);
  return { root, prefix, state, update, snapshots, fake, systemd, lyricad, release, run, json, current, calls, git, env };
}

describe("lyrica-update", () => {
  it("reports changed and missing installed units without rewriting them, and clears the report when they match", async () => {
    const w = await world();
    writeFileSync(join(w.root, "work", "daemon", "deploy", "lyricad.service"), "new confinement\n");
    rmSync(join(w.systemd, "lyrica-update.path"));
    w.release("changed", S(1, 1, 1), S(1, 1, 1));
    expect((await w.run("lyrica-update", "--tag", "update/changed")).code).toBe(0);
    expect(w.json("state.json").unitsStale).toEqual(["lyricad.service", "lyrica-update.path"]);
    expect(readFileSync(join(w.systemd, "lyricad.service"), "utf8")).toBe("installed unit\n");
    expect(existsSync(join(w.systemd, "lyrica-update.path"))).toBe(false);

    writeFileSync(join(w.systemd, "lyricad.service"), "new confinement\n");
    writeFileSync(join(w.systemd, "lyrica-update.path"), "installed unit\n");
    w.release("matching", S(1, 1, 1), S(1, 1, 1));
    expect((await w.run("lyrica-update", "--tag", "update/matching")).code).toBe(0);
    expect(w.json("state.json")).not.toHaveProperty("unitsStale");
  });

  it("clears the stale-unit report when install.sh installs the units", async () => {
    const w = await world();
    writeFileSync(join(w.root, "work", "daemon", "deploy", "lyricad.service"), "new confinement\n");
    w.release("changed", S(1, 1, 1), S(1, 1, 1));
    expect((await w.run("lyrica-update", "--tag", "update/changed")).code).toBe(0);
    expect(w.json("state.json").unitsStale).toEqual(["lyricad.service"]);
    // install.sh calls this right after installing the units.
    execFileSync("bash", ["-c", `. "${UPDATER}/common.sh"; clear_units_stale`], { env: { ...process.env, LYRICA_UPDATE_DIR: w.update, LYRICA_STATE: w.state, LYRICA_PREFIX: w.prefix } });
    expect(w.json("state.json")).not.toHaveProperty("unitsStale");
    expect(w.json("state.json").state).toBeDefined();
  });

  it("records no stale-unit report when updating in Nix mode", async () => {
    const w = await world(true);
    rmSync(w.systemd, { recursive: true });
    w.release("nix", S(1, 1, 1), S(1, 1, 1));
    expect((await w.run("lyrica-update", "--tag", "update/nix")).code).toBe(0);
    expect(w.json("state.json")).not.toHaveProperty("unitsStale");
  });

  it("installs a tagged release on main through drain, snapshot, switch and probation, and a release that fails its checks rolls back to the old one", async () => {
    const w = await world();
    const a = w.release("a", S(1, 1, 1), S(1, 1, 1));
    const first = await w.run("lyrica-update", "--tag", "update/a");
    expect(first.err).toContain("passed probation");
    expect(w.current()).toBe(a);
    expect(w.json("state.json")).toMatchObject({ state: "idle", note: { tag: "update/a", commit: a, message: expect.stringContaining("Update a") } });
    expect(existsSync(join(w.prefix, "releases", a, "built"))).toBe(true);
    expect(w.json("releases.json")).toMatchObject({ current: a, minReader: S(1, 1, 1), releases: [{ commit: a, tag: "update/a", version: "a", schema: S(1, 1, 1) }] });
    expect(w.calls()).toEqual(expect.arrayContaining(["stop lyricad", "start lyricad"]));
    expect(w.json("releases.json").snapshots).toHaveLength(1);
    // Administration's step list: each state it went through, in order, all ended.
    const steps = w.json("state.json").steps as { step: string; started: string; ended?: string; failed?: boolean }[];
    expect(steps.map((s) => s.step)).toEqual(["fetching", "building", "testing", "draining", "switching", "probation"]);
    expect(steps.every((s) => s.ended && !s.failed)).toBe(true);

    const b = w.release("b", S(1, 1, 1), S(1, 1, 1), { broken: true });
    const second = await w.run("lyrica-update", "--tag", "update/b");
    expect(second.code).not.toBe(0);
    expect(second.err).toContain("probation failed: web");
    expect(w.current()).toBe(a);
    const after = w.json("state.json");
    expect(after).toMatchObject({ state: "failed", lastRollback: { from: b, to: a, automatic: true, check: "web" } });
    expect(after.lastRollback.restoredFrom).toBeUndefined();
    expect(after.steps.at(-1)).toMatchObject({ step: "probation", failed: true, ended: expect.any(String) });
    expect(after.tag).toBe("update/b");
    expect(existsSync(join(w.update, "probation.json"))).toBe(false);
    // Logs name commits, tags and checks: no update note text, no data.
    expect(second.err).not.toContain("what it changes");
  });

  it("refuses a tag that isn't annotated or whose commit isn't on main, changing nothing", async () => {
    const w = await world();
    const a = w.release("a", S(1, 1, 1), S(1, 1, 1));
    await w.run("lyrica-update", "--tag", "update/a");
    w.release("side", S(1, 1, 1), S(1, 1, 1), { branch: "side" });
    expect((await w.run("lyrica-update", "--tag", "update/side")).err).toContain("not on main");
    w.release("light", S(1, 1, 1), S(1, 1, 1), { lightweight: true });
    expect((await w.run("lyrica-update", "--tag", "update/light")).err).toContain("not an annotated update tag");
    expect(w.current()).toBe(a);
    expect(w.json("state.json")).toMatchObject({ state: "failed" });
  });

  it("waits for a running turn while draining, then gives up cleanly: undrained, lyricad never stopped, nothing switched", async () => {
    const w = await world();
    const a = w.release("a", S(1, 1, 1), S(1, 1, 1));
    await w.run("lyrica-update", "--tag", "update/a");
    const stops = w.calls().filter((c) => c === "stop lyricad").length;
    w.lyricad.busy = [{ kind: "turn", userId: "u1", pool: "general", threadId: "web/x" }];
    w.release("b", S(1, 1, 1), S(1, 1, 1));
    const r = await w.run("lyrica-update", "--tag", "update/b");
    expect(r.err).toContain("gave up");
    expect(w.lyricad.drains).toBeGreaterThan(2);
    expect(w.lyricad.undrains).toBe(1);
    expect(w.calls().filter((c) => c === "stop lyricad").length).toBe(stops);
    expect(w.current()).toBe(a);
    expect(w.json("state.json")).toMatchObject({ state: "failed", error: "drain timed out" });
    expect(w.json("state.json").steps.map((s: { step: string; failed?: boolean }) => `${s.step}${s.failed ? " failed" : ""}`))
      .toEqual(["fetching", "building", "testing", "draining failed"]);
  });

  it("keeps a failed build's last lines for Administration, and a check drops the last update's steps", async () => {
    const w = await world();
    writeFileSync(join(w.fake, "build"), "#!/usr/bin/env bash\nfor i in $(seq 1 60); do echo \"npm line $i\"; done\necho 'npm error: no space left' >&2\nexit 1\n");
    w.release("a", S(1, 1, 1), S(1, 1, 1));
    expect((await w.run("lyrica-update", "--tag", "update/a")).code).not.toBe(0);
    const failed = w.json("state.json");
    expect(failed).toMatchObject({ state: "failed", error: "build", steps: [{ step: "fetching" }, { step: "building", failed: true }] });
    expect(failed.output).toContain("npm error: no space left");
    expect(failed.output).not.toContain("npm line 1\n");
    expect(failed.output.split("\n").length).toBeLessThanOrEqual(40);
    // What it had built is gone, so a full disk has its room back.
    expect(readdirSync(join(w.prefix, "build"))).toEqual([]);
    expect((await w.run("lyrica-update", "--check")).code).toBe(0);
    expect(w.json("state.json")).toMatchObject({ state: "idle" });
    expect(w.json("state.json").steps).toBeUndefined();
    expect(w.json("state.json").output).toBeUndefined();
  });

  it("installs the latest merge, a commit on main with no tag, labelled main; refuses one off main or not named in full", async () => {
    const w = await world();
    const a = w.release("a", S(1, 1, 1), S(1, 1, 1));
    await w.run("lyrica-update", "--tag", "update/a");
    // A merge after the tag: main's head, its title from the merge commit's body.
    w.git("commit", "-q", "--allow-empty", "-m", "Merge pull request #900 from someone/branch", "-m", "Updates: install the latest merge");
    w.git("push", "-q", "origin", "main");
    const head = w.git("rev-parse", "HEAD");
    expect((await w.run("lyrica-update", "--check")).code).toBe(0);
    expect(w.json("state.json").latest).toMatchObject({ commit: head, title: "#900 Updates: install the latest merge", at: expect.any(String) });
    expect(w.json("state.json").note).toMatchObject({ tag: "update/a", commit: a });
    // A tag taken back takes its note along, and one put again brings it back.
    w.git("push", "-q", "origin", ":refs/tags/update/a");
    expect((await w.run("lyrica-update", "--check")).code).toBe(0);
    expect(w.json("state.json").note).toBeUndefined();
    w.git("push", "-q", "origin", "refs/tags/update/a");
    expect((await w.run("lyrica-update", "--check")).code).toBe(0);
    expect(w.json("state.json").note).toMatchObject({ tag: "update/a", commit: a });

    mkdirSync(join(w.state, "updates"));
    writeFileSync(join(w.state, "updates", "request.json"), JSON.stringify({ action: "update", commit: head }));
    const r = await w.run("lyrica-update", "--request");
    expect(r.err).toContain("passed probation");
    expect(w.current()).toBe(head);
    expect(w.json("state.json")).toMatchObject({ state: "idle" });
    expect(w.json("state.json").steps.map((s: { step: string }) => s.step)).toEqual(["fetching", "building", "testing", "draining", "switching", "probation"]);
    expect(w.json("releases.json").releases).toEqual(expect.arrayContaining([expect.objectContaining({ commit: head, tag: "main", version: `main-${head.slice(0, 12)}` })]));
    expect(readFileSync(join(w.update, "notes", `${head}.txt`), "utf8").trim()).toBe("#900 Updates: install the latest merge");
    expect(w.json("releases.json").snapshots.length).toBeGreaterThan(0);
    // Running past update/a, its note is no update any more; a check doesn't bring it back.
    expect(w.json("state.json").note).toBeUndefined();
    expect((await w.run("lyrica-update", "--check")).code).toBe(0);
    expect(w.json("state.json").note).toBeUndefined();

    // A commit that isn't on main, or a short one, changes nothing.
    w.git("checkout", "-q", "-b", "side");
    w.git("commit", "-q", "--allow-empty", "-m", "side");
    w.git("push", "-q", "origin", "side");
    const side = w.git("rev-parse", "HEAD");
    w.git("checkout", "-q", "main");
    expect((await w.run("lyrica-update", "--commit", side)).err).toContain("not on main");
    expect((await w.run("lyrica-update", "--commit", head.slice(0, 12))).err).toContain("a full commit on main");
    expect(w.current()).toBe(head);
  });

  it("gives up on a fetch that hangs, and fails a run that is killed, so no step stays running", async () => {
    const w = await world();
    w.release("a", S(1, 1, 1), S(1, 1, 1));
    // A fetch that never answers: git stalls until the updater's limit cuts it off.
    const real = execFileSync("bash", ["-c", "command -v git"]).toString().trim();
    writeFileSync(join(w.fake, "git"), `#!/usr/bin/env bash\nfor a; do [ "$a" = fetch ] && exec sleep 30; done\nexec ${real} "$@"\n`);
    chmodSync(join(w.fake, "git"), 0o755);
    w.env.LYRICA_FETCH_SECONDS = "1";
    const started = Date.now();
    expect((await w.run("lyrica-update", "--check")).code).not.toBe(0);
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(w.json("state.json")).toMatchObject({ state: "failed", error: "fetch" });
    expect(w.json("state.json").output).toContain("Timed out after 1 s");
    rmSync(join(w.fake, "git"));

    // Killed while building: the build step fails instead of running on the card for good.
    writeFileSync(join(w.fake, "build"), "#!/usr/bin/env bash\nkill -TERM $PPID\n");
    expect((await w.run("lyrica-update", "--tag", "update/a")).code).not.toBe(0);
    expect(w.json("state.json")).toMatchObject({ state: "failed", error: "stopped unexpectedly", tag: "update/a", steps: [{ step: "fetching" }, { step: "building", failed: true }] });
    expect(readdirSync(join(w.prefix, "build"))).toEqual([]);
    // A power loss runs nothing: what it left goes at the next start.
    mkdirSync(join(w.prefix, "build", "update", "src"), { recursive: true });
    expect((await w.run("lyrica-update", "--resume")).code).toBe(0);
    expect(readdirSync(join(w.prefix, "build"))).toEqual([]);
  });

  it("doesn't start a build the disk has no room for, and says so", async () => {
    const w = await world();
    w.release("a", S(1, 1, 1), S(1, 1, 1));
    w.env.LYRICA_BUILD_BYTES = "1000000000000000";
    expect((await w.run("lyrica-update", "--tag", "update/a")).code).not.toBe(0);
    expect(w.json("state.json")).toMatchObject({ state: "failed", error: "build", output: expect.stringContaining("not enough room") });
    // Nor one without a Node.js that runs: the release isn't taken for built.
    delete w.env.LYRICA_BUILD_BYTES;
    writeFileSync(join(w.fake, "node"), "#!/usr/bin/env bash\nexit 1\n");
    expect((await w.run("lyrica-update", "--tag", "update/a")).code).not.toBe(0);
    expect(w.json("state.json")).toMatchObject({ state: "failed", error: "build", output: "node doesn't run" });
  });

  it("builds a kept release again for another version of Node.js, and refuses to roll back to one built for the old", async () => {
    const w = await world();
    const a = w.release("a", S(1, 1, 1), S(1, 1, 1));
    await w.run("lyrica-update", "--tag", "update/a");
    const b = w.release("b", S(1, 1, 1), S(1, 1, 1));
    await w.run("lyrica-update", "--tag", "update/b");
    writeFileSync(join(w.fake, "abi"), "137\n");
    const back = await w.run("lyrica-rollback", "--yes");
    expect(back.code).not.toBe(0);
    expect(back.err).toContain("was built for another major version of Node.js");
    expect(w.current()).toBe(b);
    expect((await w.run("lyrica-update", "--tag", "update/a")).code).toBe(0);
    expect(w.current()).toBe(a);
    expect(JSON.parse(readFileSync(join(w.prefix, "current", "RELEASE.json"), "utf8"))).toMatchObject({ commit: a, node: "137" });
    expect(readdirSync(join(w.prefix, "releases")).sort()).toEqual([a, b].sort());
  });

  it("offers a rollback only to releases that ran: one that failed its smoke test isn't kept, and its folder goes with the next update", async () => {
    const w = await world();
    const a = w.release("a", S(1, 1, 1), S(1, 1, 1));
    await w.run("lyrica-update", "--tag", "update/a");
    const b = w.release("b", S(1, 1, 1), S(1, 1, 1));
    w.env.LYRICA_UPDATE_SMOKE = "false";
    expect((await w.run("lyrica-update", "--tag", "update/b")).err).toContain("failed: smoke test");
    expect(w.json("releases.json").releases.map((r: { commit: string }) => r.commit)).toEqual([a]);
    expect((await w.run("lyrica-rollback", "--yes", b)).err).toContain("no single kept release");
    w.env.LYRICA_UPDATE_SMOKE = "true";
    const c = w.release("c", S(1, 1, 1), S(1, 1, 1));
    await w.run("lyrica-update", "--tag", "update/c");
    expect(readdirSync(join(w.prefix, "releases")).sort()).toEqual([a, c].sort());
  });

  it("takes a request lyricad wrote, and refuses a request that is a link", async () => {
    const w = await world();
    const a = w.release("a", S(1, 1, 1), S(1, 1, 1));
    mkdirSync(join(w.state, "updates"));
    writeFileSync(join(w.state, "updates", "request.json"), JSON.stringify({ action: "update", tag: "update/a" }));
    expect((await w.run("lyrica-update", "--request")).code).toBe(0);
    expect(w.current()).toBe(a);
    expect(existsSync(join(w.state, "updates", "request.json"))).toBe(false);
    execFileSync("ln", ["-s", join(w.root, "elsewhere"), join(w.state, "updates", "request.json")]);
    expect((await w.run("lyrica-update", "--request")).err).toContain("refused a malformed request");
  });
});

describe("lyrica-update --resume", () => {
  // b is running, its probation cut short by a reboot: probation.json left, state "probation".
  const leftover = async () => {
    const w = await world();
    const a = w.release("a", S(1, 1, 1), S(1, 1, 1));
    await w.run("lyrica-update", "--tag", "update/a");
    const b = w.release("b", S(1, 1, 1), S(1, 1, 1));
    await w.run("lyrica-update", "--tag", "update/b");
    writeFileSync(join(w.update, "probation.json"), JSON.stringify({ from: a, to: b, tag: "update/b", snapshot: "", since: "2026-10-12T00:00:00Z", contract: false }));
    writeFileSync(join(w.update, "state.json"), JSON.stringify({ ...w.json("state.json"), state: "probation" }));
    return { w, a, b };
  };

  it("resumes a probation a reboot left behind and passes it; with none it does nothing", async () => {
    const { w, b } = await leftover();
    const r = await w.run("lyrica-update", "--resume");
    expect(r.code).toBe(0);
    expect(r.err).toContain(`resuming probation of ${b.slice(0, 12)}`);
    expect(r.err).toContain("passed probation");
    expect(existsSync(join(w.update, "probation.json"))).toBe(false);
    expect(w.json("state.json")).toMatchObject({ state: "idle" });
    expect(w.current()).toBe(b);
    expect(await w.run("lyrica-update", "--resume")).toMatchObject({ code: 0, err: "" });
  });

  it("finishes a switch that was cut off before releases.json said so, then resumes its probation", async () => {
    const { w, a, b } = await leftover();
    writeFileSync(join(w.update, "releases.json"), JSON.stringify({ ...w.json("releases.json"), current: a, previous: undefined }));
    const r = await w.run("lyrica-update", "--resume");
    expect(r.err).toContain("passed probation");
    expect(w.json("releases.json")).toMatchObject({ current: b, previous: a });
    expect(w.json("state.json")).toMatchObject({ state: "idle" });
  });

  it("rolls back when a check fails in a resumed probation", async () => {
    const { w, a, b } = await leftover();
    const rel = join(w.prefix, "releases", b);
    execFileSync("chmod", ["u+w", rel]);
    writeFileSync(join(rel, "BROKEN"), "");
    const r = await w.run("lyrica-update", "--resume");
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("probation failed: web");
    expect(w.current()).toBe(a);
    expect(w.json("state.json")).toMatchObject({ state: "failed", lastRollback: { from: b, to: a, automatic: true } });
  });

  it("ends a leftover probation when another release runs now, without rolling back", async () => {
    const { w, a, b } = await leftover();
    writeFileSync(join(w.update, "probation.json"), JSON.stringify({ from: b, to: a, tag: "update/a", snapshot: "", since: "2026-10-12T00:00:00Z", contract: false }));
    const r = await w.run("lyrica-update", "--resume");
    expect(r.code).toBe(0);
    expect(r.err).toContain(`probation of ${a.slice(0, 12)} ended: ${b.slice(0, 12)} is running now`);
    expect(existsSync(join(w.update, "probation.json"))).toBe(false);
    expect(w.json("state.json")).toMatchObject({ state: "idle" });
    expect(w.json("state.json").lastRollback).toBeUndefined();
    expect(w.current()).toBe(b);
  });

  it("fails the step a power loss cut off, so updates and rollbacks are taken again, and starts lyricad it had stopped", async () => {
    const w = await world();
    const a = w.release("a", S(1, 1, 1), S(1, 1, 1));
    // The whole updater gone at once, with no trap to run.
    writeFileSync(join(w.fake, "build"), "#!/usr/bin/env bash\nkill -KILL $PPID\n");
    await w.run("lyrica-update", "--tag", "update/a");
    expect(w.json("state.json")).toMatchObject({ state: "building" });
    expect((await w.run("lyrica-update", "--resume")).code).toBe(0);
    expect(w.json("state.json")).toMatchObject({ state: "failed", error: "stopped unexpectedly", tag: "update/a", commit: a });

    // Between the stop and the switch: the old release runs again. A rollback by hand is left to finish.
    writeFileSync(join(w.update, "state.json"), JSON.stringify({ state: "switching", since: "2026-10-12T00:00:00Z", tag: "update/a", commit: a }));
    writeFileSync(join(w.fake, "lyricad"), "inactive\n");
    execFileSync("flock", [join(w.update, "rollback.lock"), join(UPDATER, "lyrica-update"), "--resume"], { env: w.env });
    expect(w.json("state.json")).toMatchObject({ state: "switching" });
    await w.run("lyrica-update", "--resume");
    expect(w.json("state.json")).toMatchObject({ state: "failed", error: "stopped unexpectedly" });
    expect(readFileSync(join(w.fake, "lyricad"), "utf8")).toBe("active\n");
  });

  it("resumes it before taking a request", async () => {
    const { w } = await leftover();
    const c = w.release("c", S(1, 1, 1), S(1, 1, 1));
    mkdirSync(join(w.state, "updates"));
    writeFileSync(join(w.state, "updates", "request.json"), JSON.stringify({ action: "update", tag: "update/c" }));
    const r = await w.run("lyrica-update", "--request");
    expect(r.code).toBe(0);
    expect(r.err.indexOf("resuming probation")).toBeLessThan(r.err.indexOf(`updating to ${c.slice(0, 12)}`));
    expect(w.current()).toBe(c);
  });
});

describe("lyrica-rollback", () => {
  it("keeps the data across an expand, restores the snapshot across a contract and sets aside what it replaced", async () => {
    const w = await world();
    const a = w.release("a", S(1, 1, 1), S(1, 1, 1));
    await w.run("lyrica-update", "--tag", "update/a");
    const b = w.release("b", S(1, 1, 2), S(1, 1, 1)); // expand
    await w.run("lyrica-update", "--tag", "update/b");
    writeFileSync(join(w.state, "self.db"), "written under b");
    w.lyricad.busy = [];
    expect((await w.run("lyrica-rollback", "--yes", a.slice(0, 7))).code).toBe(0);
    expect(w.current()).toBe(a);
    expect(readFileSync(join(w.state, "self.db"), "utf8")).toBe("written under b");
    expect(w.json("state.json").lastRollback).toMatchObject({ from: b, to: a, automatic: false });

    await w.run("lyrica-rollback", "--yes", b);
    const c = w.release("c", S(1, 1, 3), S(1, 1, 3)); // contract: b can't read what c writes
    await w.run("lyrica-update", "--tag", "update/c");
    expect(w.json("releases.json").minReader).toEqual(S(1, 1, 3));
    // Only the snapshot taken before c stays, and only c and b.
    const kept = w.json("releases.json");
    expect(kept.snapshots).toHaveLength(1);
    expect(kept.releases.map((r: { commit: string }) => r.commit).sort()).toEqual([b, c].sort());
    expect(existsSync(join(w.prefix, "releases", a))).toBe(false);
    writeFileSync(join(w.state, "self.db"), "written under c");
    writeFileSync(join(w.state, "self.db-wal"), "c's log");

    const r = await w.run("lyrica-rollback", "--yes", b);
    expect(r.code).toBe(0);
    expect(w.current()).toBe(b);
    expect(readFileSync(join(w.state, "self.db"), "utf8")).toBe("written under b");
    expect(existsSync(join(w.state, "self.db-wal"))).toBe(false);
    const { lastRollback } = w.json("state.json");
    expect(lastRollback).toMatchObject({ from: c, to: b, restoredFrom: kept.snapshots[0].at });
    const aside = w.json("releases.json").snapshots.find((s: { kind: string }) => s.kind === "set-aside");
    expect(readFileSync(join(aside.dir, "self.db"), "utf8")).toBe("written under c");
    expect(readFileSync(join(aside.dir, "self.db-wal"), "utf8")).toBe("c's log");
    expect(w.json("releases.json").minReader).toEqual(S(1, 1, 1));

    // The next update keeps the set-aside folder (the newest) and only its own snapshot.
    w.release("d", S(1, 1, 4), S(1, 1, 4));
    await w.run("lyrica-update", "--tag", "update/d");
    const kinds = w.json("releases.json").snapshots.map((s: { kind: string }) => s.kind).sort();
    expect(kinds).toEqual(["set-aside", "snapshot"]);
    expect(existsSync(aside.dir)).toBe(true);
    void c;
  });

  it("keeps the data when Roll back goes forward across a contract and back again", async () => {
    const w = await world();
    const a = w.release("a", S(1, 1, 1), S(1, 1, 1));
    await w.run("lyrica-update", "--tag", "update/a");
    const b = w.release("b", S(2, 1, 1), S(2, 1, 1));
    await w.run("lyrica-update", "--tag", "update/b");
    await w.run("lyrica-rollback", "--yes");
    writeFileSync(join(w.state, "self.db"), "written under a since");
    await w.run("lyrica-rollback", "--yes");
    expect(w.current()).toBe(b);
    expect(w.json("releases.json").minReader).toEqual(S(2, 1, 1));
    writeFileSync(join(w.state, "self.db"), "b's databases");
    await w.run("lyrica-rollback", "--yes");
    expect(w.current()).toBe(a);
    expect(readFileSync(join(w.state, "self.db"), "utf8")).toBe("written under a since");
  });

  it("refuses a release that can't read the databases when no snapshot is old enough, naming the oldest it can go back to", async () => {
    const w = await world();
    const a = w.release("a", S(1, 1, 1), S(1, 1, 1));
    await w.run("lyrica-update", "--tag", "update/a");
    const b = w.release("b", S(1, 1, 2), S(1, 1, 2));
    await w.run("lyrica-update", "--tag", "update/b");
    // Lose the snapshot from before b.
    const releases = w.json("releases.json");
    for (const s of releases.snapshots) rmSync(s.dir, { recursive: true, force: true });
    releases.snapshots = [];
    writeFileSync(join(w.update, "releases.json"), JSON.stringify(releases));
    const r = await w.run("lyrica-rollback", "--yes", a);
    expect(r.err).toContain(`can't read the databases and no kept snapshot is old enough; the oldest release it can go back to is ${b.slice(0, 12)}`);
    expect(w.current()).toBe(b);
  });

  const mv = execFileSync("bash", ["-c", "command -v mv"]).toString().trim();
  /** b runs with databases a can't read, and something written since. */
  const contracted = async () => {
    const w = await world();
    const a = w.release("a", S(1, 1, 1), S(1, 1, 1));
    await w.run("lyrica-update", "--tag", "update/a");
    const b = w.release("b", S(2, 1, 1), S(2, 1, 1));
    await w.run("lyrica-update", "--tag", "update/b");
    writeFileSync(join(w.state, "self.db"), "written under b");
    writeFileSync(join(w.state, "self.db-wal"), "b's log");
    const stub = (name: string, body: string) => { writeFileSync(join(w.fake, name), `#!/usr/bin/env bash\n${body}\n`); chmodSync(join(w.fake, name), 0o755); };
    const self = () => [readFileSync(join(w.state, "self.db"), "utf8"), existsSync(join(w.state, "self.db-wal")) && readFileSync(join(w.state, "self.db-wal"), "utf8")];
    const lyricad = () => readFileSync(join(w.fake, "lyricad"), "utf8").trim();
    const setAside = () => w.json("releases.json").snapshots.filter((s: { kind: string }) => s.kind === "set-aside").map((s: { dir: string }) => s.dir) as string[];
    /** Goes back to a, with what b wrote set aside. */
    const goesBack = async () => {
      expect((await w.run("lyrica-rollback", "--yes", a)).code).toBe(0);
      expect(w.current()).toBe(a);
      expect(self()).toEqual(["self v0", false]);
      expect(setAside()).toHaveLength(1);
      expect(readFileSync(join(setAside()[0]!, "self.db"), "utf8")).toBe("written under b");
      expect(readFileSync(join(setAside()[0]!, "self.db-wal"), "utf8")).toBe("b's log");
    };
    return { w, a, b, stub, self, lyricad, goesBack };
  };

  it("leaves lyricad running on its own databases when the restore can't finish, and running it again keeps what was written since", async () => {
    const { w, b, a, stub, self, lyricad, goesBack } = await contracted();
    // The disk fills while the snapshot is copied in, then a rename fails half way through the swap.
    for (const [cmd, body] of [
      ["cp", "echo 'cp: error writing: No space left on device' >&2; exit 1"],
      ["mv", `case "$*" in *.restoring/in/self.db*) echo 'mv: input/output error' >&2; exit 1 ;; esac; exec ${mv} "$@"`],
    ] as const) {
      stub(cmd, body);
      expect((await w.run("lyrica-rollback", "--yes", a)).code).not.toBe(0);
      rmSync(join(w.fake, cmd));
      expect(w.current()).toBe(b);
      expect(self()).toEqual(["written under b", "b's log"]);
      expect(lyricad()).toBe("active");
      expect(w.json("state.json")).toMatchObject({ state: "failed", error: expect.stringMatching(/^Couldn't roll back: (cp: error writing: No space|mv: input)/) });
    }
    expect(readdirSync(w.snapshots).filter((n) => n.endsWith("set-aside"))).toEqual([]);
    await goesBack();
  });

  it("puts the databases back after a kill in the middle of the swap, keeping anything written in between", async () => {
    const { w, a, b, stub, self, lyricad, goesBack } = await contracted();
    stub("mv", `case "$*" in *.restoring/in/self.db*) kill -KILL $PPID; exit 1 ;; esac; exec ${mv} "$@"`);
    await w.run("lyrica-rollback", "--yes", a);
    rmSync(join(w.fake, "mv"));
    // Never started on half of them.
    expect(existsSync(join(w.state, "self.db"))).toBe(false);
    expect(lyricad()).toBe("inactive");
    writeFileSync(join(w.state, "settings.json"), "written in between");
    // At boot.
    await w.run("lyrica-update", "--resume");
    expect(self()).toEqual(["written under b", "b's log"]);
    expect(readFileSync(join(w.state, "users", "u1", "user.db"), "utf8")).toBe("user v0");
    expect(w.current()).toBe(b);
    expect(lyricad()).toBe("active");
    expect(existsSync(join(w.state, ".restoring"))).toBe(false);
    const kept = readdirSync(w.snapshots).find((n) => n.includes("from-unfinished-restore"))!;
    expect(readFileSync(join(w.snapshots, kept, "settings.json"), "utf8")).toBe("written in between");
    await goesBack();
  });

  it("finishes the switch after a power cut once the snapshot is back, so the newer release never starts on its databases", async () => {
    const { w, a, b, stub, self } = await contracted();
    // switch_to's ln: the databases are a's by now.
    stub("ln", "kill -KILL $PPID; exit 1");
    await w.run("lyrica-rollback", "--yes", a);
    rmSync(join(w.fake, "ln"));
    expect(w.current()).toBe(b);
    // lyricad's ExecStartPre at the next start.
    expect((await w.run("lyrica-restore", "--undo")).code).toBe(0);
    expect(w.current()).toBe(a);
    expect(self()).toEqual(["self v0", false]);
    const releases = w.json("releases.json");
    expect(releases).toMatchObject({ current: a, previous: b, minReader: S(1, 1, 1) });
    const aside = releases.snapshots.find((s: { kind: string }) => s.kind === "set-aside");
    expect(aside).toMatchObject({ commit: b, minReader: S(2, 1, 1) });
    expect(readFileSync(join(aside.dir, "self.db"), "utf8")).toBe("written under b");
    expect(existsSync(join(w.state, ".restoring"))).toBe(false);
  });

  it("keeps the snapshot's databases when the switch fails after lyricad already points at the older release", async () => {
    const { w, a, b, stub, self } = await contracted();
    // A disk that fills as releases.json is written, after the links.
    stub("mktemp", `[ "$(readlink "$LYRICA_PREFIX/current")" != "releases/${a}" ] || exit 1; PATH=\${PATH#*:} exec mktemp "$@"`);
    expect((await w.run("lyrica-rollback", "--yes", a)).code).not.toBe(0);
    rmSync(join(w.fake, "mktemp"));
    expect(w.current()).toBe(a);
    expect(self()).toEqual(["self v0", false]);
    expect((await w.run("lyrica-restore", "--undo")).code).toBe(0);
    expect(self()).toEqual(["self v0", false]);
    expect(w.json("releases.json")).toMatchObject({ current: a, previous: b, minReader: S(1, 1, 1) });
  });

  it("puts the databases back when the switch itself fails", async () => {
    const { w, a, b, stub, self, lyricad, goesBack } = await contracted();
    stub("ln", "exit 1");
    expect((await w.run("lyrica-rollback", "--yes", a)).code).not.toBe(0);
    rmSync(join(w.fake, "ln"));
    expect(w.current()).toBe(b);
    expect(self()).toEqual(["written under b", "b's log"]);
    expect(lyricad()).toBe("active");
    await goesBack();
  });

  it("never stops lyricad for a snapshot that is damaged, and says so", async () => {
    const { w, a, b } = await contracted();
    const stops = w.calls().filter((c) => c === "stop lyricad").length;
    writeFileSync(join(w.json("releases.json").snapshots.at(-1).dir, "self.db"), "self v9");
    expect((await w.run("lyrica-rollback", "--yes", a)).code).not.toBe(0);
    expect(w.calls().filter((c) => c === "stop lyricad").length).toBe(stops);
    expect(w.current()).toBe(b);
    expect(w.json("state.json")).toMatchObject({ state: "failed", error: "Couldn't roll back: self.db in the snapshot doesn't match its checksum" });
  });

  it("acts automatically only while a release is on probation", async () => {
    const w = await world();
    const a = w.release("a", S(1, 1, 1), S(1, 1, 1));
    await w.run("lyrica-update", "--tag", "update/a");
    const r = await w.run("lyrica-rollback", "--auto");
    expect(r).toMatchObject({ code: 0, err: expect.stringContaining("nothing to roll back") });
    expect(w.current()).toBe(a);
  });
});

describe("lyrica-snapshot and lyrica-restore", () => {
  it("refuse while lyricad runs; a snapshot after a crash keeps every committed transaction", async () => {
    const w = await world();
    expect((await w.run("lyrica-snapshot")).err).toContain("stop lyricad first");
    writeFileSync(join(w.fake, "lyricad"), "inactive\n");
    // A database a crash left with its write-ahead log: still open, never checkpointed.
    rmSync(join(w.state, "self.db"));
    const key = { raw: Buffer.alloc(32, 9) };
    const db = openEncrypted(join(w.state, "self.db"), key);
    db.exec("CREATE TABLE t (x TEXT)");
    for (let i = 0; i < 20; i++) db.prepare("INSERT INTO t VALUES (?)").run(`row ${i}`);
    expect(existsSync(join(w.state, "self.db-wal"))).toBe(true);
    const snap = await w.run("lyrica-snapshot");
    expect(snap.code).toBe(0);
    const dir = snap.out.trim();
    const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"));
    expect(meta.files.map((f: { path: string }) => f.path).sort()).toEqual(["self.db", "self.db-wal", "users/u1/user.db"]);
    db.close();

    // One that fails half way leaves no copy, and the kept one stays.
    writeFileSync(join(w.fake, "sha256sum"), "#!/usr/bin/env bash\nexit 1\n");
    chmodSync(join(w.fake, "sha256sum"), 0o755);
    expect((await w.run("lyrica-snapshot")).code).not.toBe(0);
    rmSync(join(w.fake, "sha256sum"));
    expect(readdirSync(w.snapshots)).toEqual([basename(dir)]);

    // Lost, then restored: every row is there.
    rmSync(join(w.state, "self.db")); rmSync(join(w.state, "self.db-wal"), { force: true });
    expect((await w.run("lyrica-restore", dir)).code).toBe(0);
    const back = openEncrypted(join(w.state, "self.db"), key, { readonly: true });
    expect((back.prepare("SELECT count(*) AS n FROM t").get() as { n: number }).n).toBe(20);
    back.close();

    // A changed snapshot is refused before anything moves.
    writeFileSync(join(dir, "users", "u1", "user.db"), "user v9");
    expect((await w.run("lyrica-restore", dir)).err).toContain("doesn't match its checksum");
    expect(readdirSync(w.snapshots).filter((n) => n.endsWith("set-aside"))).toHaveLength(1);
  });
});

/** lyrica-nixos-start in a world: a fake profile, nix-env and ssh-keygen, and module packages. */
async function nixosWorld() {
  const w = await world();
  writeFileSync(join(w.fake, "lyricad"), "inactive\n");
  const profile = join(w.root, "profile");
  // nix-env -p <profile> --set <path>: the profile is a symlink to the package.
  writeFileSync(join(w.fake, "nix-env"), `#!/usr/bin/env bash\n[ "$3" = --set ] && ln -sfn "$4" "$2"\nexit 0\n`);
  // ssh-keygen ... -f <key>: a stand-in key pair.
  writeFileSync(join(w.fake, "ssh-keygen"), `#!/usr/bin/env bash\nf="\${@: -1}"; echo key >"$f"; echo pub >"$f.pub"\n`);
  for (const f of ["nix-env", "ssh-keygen"]) chmodSync(join(w.fake, f), 0o755);
  const pkg = (name: string, schema: Schema, minReader: Schema) => {
    const dir = join(w.root, "store", name);
    mkdirSync(join(dir, "bin"), { recursive: true });
    writeFileSync(join(dir, "bin", "lyrica"), `#!/usr/bin/env bash\necho '${JSON.stringify({ version: "0.1.0", build: "dev", schema, minReader })}'\n`);
    chmodSync(join(dir, "bin", "lyrica"), 0o755);
    return dir;
  };
  const start = (p: string, commit: string, more: Record<string, string> = {}) => new Promise<{ code: number; err: string }>((resolve) => {
    execFile(join(UPDATER, "lyrica-nixos-start"), [p, commit], {
      env: { ...process.env, PATH: `${w.fake}:${process.env.PATH}`, LYRICA_USER: userInfo().username, LYRICA_UPDATER_LIB: UPDATER, LYRICA_UPDATER_BIN: UPDATER,
        LYRICA_PREFIX: w.prefix, LYRICA_STATE: w.state, LYRICA_UPDATE_DIR: w.update, LYRICA_SNAPSHOTS: w.snapshots, LYRICA_SYSTEMCTL: join(w.fake, "systemctl"),
        LYRICA_NIX: "1", LYRICA_PROFILE: profile, LYRICA_DEPLOY_KEY: join(w.root, "deploy-key"), ...more },
      timeout: 60_000,
    }, (err, _out, errOut) => resolve({ code: err ? 1 : 0, err: errOut }));
  });
  return { w, profile, pkg, start };
}

describe("lyrica-nixos-start", () => {
  it("follows a changed module package into the profile after a snapshot, leaves an Update's choice alone, and restores a snapshot for a package that can't read the databases", async () => {
    const { w, profile, pkg, start } = await nixosWorld();
    const a = pkg("a", S(1, 1, 1), S(1, 1, 1));
    expect((await start(a, "aaaaaaa")).code).toBe(0);
    expect(readlinkSync(profile)).toBe(a);
    expect(readFileSync(join(w.update, "build.env"), "utf8")).toBe("LYRICA_BUILD=aaaaaaa\nLYRICA_VERSION=dev\n");
    const snaps = () => (w.json("releases.json").snapshots ?? []).filter((s: { kind: string }) => s.kind === "snapshot").map((s: { dir: string }) => s.dir);
    const first = snaps();

    // An Update switched the profile; a restart with the same module package keeps it.
    const updated = pkg("updated", S(1, 1, 1), S(1, 1, 1));
    execFileSync(join(w.fake, "nix-env"), ["-p", profile, "--set", updated]);
    expect((await start(a, "aaaaaaa")).code).toBe(0);
    expect(readlinkSync(profile)).toBe(updated);

    // A new flake: snapshot, then the profile follows. Its contract raises what must read the databases.
    const b = pkg("b", S(2, 2, 2), S(2, 2, 2));
    expect((await start(b, "bbbbbbb")).code).toBe(0);
    expect(readlinkSync(profile)).toBe(b);
    // Only the newest snapshot stays: the one taken before b.
    expect(snaps()).toHaveLength(1);
    expect(first).not.toContain(snaps()[0]);
    expect(w.json("releases.json")).toMatchObject({ current: "bbbbbbb", previous: "aaaaaaa", minReader: S(2, 2, 2) });

    // Back to the old flake: it can't read them, so the snapshot taken before b comes back.
    writeFileSync(join(w.state, "self.db"), "self v2");
    expect((await start(a, "aaaaaaa")).err).toContain("can't read the databases: restoring");
    expect(readFileSync(join(w.state, "self.db"), "utf8")).toBe("self v0");
    expect(readlinkSync(profile)).toBe(a);
    expect(w.json("releases.json").minReader).toEqual(S(1, 1, 1));
  });

  it("rolls back to a build of a changed checkout, which is named by its store hash", async () => {
    const { w, profile, pkg, start } = await nixosWorld();
    const dirty = pkg("x3kq9vbz0wmnrandomhash-lyrica", S(1, 1, 1), S(1, 1, 1)), b = pkg("b", S(1, 1, 1), S(1, 1, 1));
    await start(dirty, "0123456789abcdef-dirty");
    await start(b, "bbbbbbb");
    expect(w.json("releases.json")).toMatchObject({ current: "bbbbbbb", previous: "x3kq9vbz0wmn" });
    Object.assign(w.env, { LYRICA_NIX: "1", LYRICA_PROFILE: profile });
    writeFileSync(join(w.update, "probation.json"), JSON.stringify({ from: "x3kq9vbz0wmn", to: "bbbbbbb" }));
    expect((await w.run("lyrica-rollback", "--auto", "--check", "web")).code).toBe(0);
    expect(readlinkSync(profile)).toBe(dirty);
  });

  it("follows a rebuild's newer package during an update's probation, and keeps two releases", async () => {
    const { w, profile, pkg, start } = await nixosWorld();
    for (const name of ["a", "b"]) await start(pkg(name, S(1, 1, 1), S(1, 1, 1)), name.repeat(7));
    // The updater, holding its lock while it watches b.
    const watch = (state: string) => {
      writeFileSync(join(w.update, "probation.json"), JSON.stringify({ from: "aaaaaaa", to: "bbbbbbb" }));
      writeFileSync(join(w.update, "state.json"), JSON.stringify({ state, commit: "bbbbbbb" }));
    };
    watch("switching");
    const updater = spawn("flock", [join(w.update, "update.lock"), "bash", "-c", `echo held; while [ -e "${w.update}/probation.json" ]; do sleep 0.1; done`]);
    cleanup.push(() => void updater.kill());
    await new Promise((r) => updater.stdout.once("data", r));
    const c = pkg("c", S(1, 1, 1), S(1, 1, 1));
    // The update's own start of lyricad, before probation: its choice.
    expect((await start(c, "ccccccc")).err).toContain("starting what it chose");
    expect(readlinkSync(profile)).not.toBe(c);
    watch("probation");
    expect((await start(c, "ccccccc")).code).toBe(0);
    expect(readlinkSync(profile)).toBe(c);
    expect(w.json("state.json").state).toBe("idle");
    expect(w.json("releases.json")).toMatchObject({ current: "ccccccc", previous: "bbbbbbb" });
    expect(w.json("releases.json").releases.map((r: { commit: string }) => r.commit)).toEqual(["bbbbbbb", "ccccccc"]);
    expect(readdirSync(join(w.update, "releases")).sort()).toEqual(["bbbbbbb", "ccccccc"]);
  });

  it("sets up the updater's remote: HTTPS with no deploy key, SSH with one, and moves an old default SSH remote", async () => {
    const { w, pkg, start } = await nixosWorld();
    const a = pkg("a", S(1, 1, 1), S(1, 1, 1));
    const repo = join(w.prefix, "repo.git");
    const origin = () => execFileSync("git", ["--git-dir", repo, "remote", "get-url", "origin"]).toString().trim();
    const key = join(w.root, "deploy-key.pub");
    rmSync(repo, { recursive: true, force: true });
    expect((await start(a, "aaaaaaa", { LYRICA_REPO: "https://example.invalid/lyrica.git" })).code).toBe(0);
    expect(origin()).toBe("https://example.invalid/lyrica.git");
    expect(existsSync(key)).toBe(false);
    // A remote that is already set up stays as it is, with no new check.
    expect((await start(a, "aaaaaaa", { LYRICA_REPO: "git@example.invalid:o/lyrica.git" })).code).toBe(0);
    expect(origin()).toBe("https://example.invalid/lyrica.git");
    // A failed fetch sets it up again: here an SSH remote, with a new deploy key.
    writeFileSync(join(w.update, "state.json"), JSON.stringify({ state: "failed", error: "fetch" }));
    const r = await start(a, "aaaaaaa", { LYRICA_REPO: "git@example.invalid:o/lyrica.git" });
    expect(r.err).toContain("as a read-only deploy key");
    expect(origin()).toBe("git@example.invalid:o/lyrica.git");
    expect(existsSync(key)).toBe(true);
  });

  it("keeps a newer release an Update installed when a rebuild brings an older commit of its history, and follows a newer one", async () => {
    const { w, profile, pkg, start } = await nixosWorld();
    const c1 = w.release("one", S(1, 1, 1), S(1, 1, 1)), c2 = w.release("two", S(1, 1, 1), S(1, 1, 1));
    const one = pkg("one", S(1, 1, 1), S(1, 1, 1)), two = pkg("two", S(1, 1, 1), S(1, 1, 1));
    // The module passes the whole commit, and it is recorded whole: a model host's
    // updater takes nothing shorter. lyricad's build label stays 12 characters.
    expect((await start(two, c2)).code).toBe(0);
    expect(readlinkSync(profile)).toBe(two);
    expect(w.json("releases.json").current).toBe(c2);
    expect(readFileSync(join(w.update, "build.env"), "utf8")).toBe(`LYRICA_BUILD=${c2.slice(0, 12)}\nLYRICA_VERSION=main-${c2.slice(0, 12)}\n`);
    // repo.git has neither commit yet: the script fetches before deciding.
    const r = await start(one, c1);
    expect(r.code).toBe(0);
    expect(r.err).toContain(`is older than the running release (${c2.slice(0, 12)})`);
    expect(readlinkSync(profile)).toBe(two);
    expect(w.json("releases.json").current).toBe(c2);
    // Recorded, so the next start doesn't ask again; a newer package is followed as before.
    expect((await start(one, c1)).err).toBe("");
    const c3 = w.release("three", S(1, 1, 1), S(1, 1, 1));
    const three = pkg("three", S(1, 1, 1), S(1, 1, 1));
    expect((await start(three, c3)).code).toBe(0);
    expect(readlinkSync(profile)).toBe(three);
  });
});

// On NixOS the updater runs with only the PATH the module gives it (nix/module.nix,
// `updater`): a command missing there fails the update before it can say why, as
// awk did for the latest merge's title. Each command the scripts run needs its package.

const MODULE = fileURLToPath(new URL("../../nix/module.nix", import.meta.url));

/** Commands the updater scripts run, and the nixpkgs package that has each. */
const PACKAGE: Record<string, string> = {
  awk: "gawk", tar: "gnutar", cmp: "diffutils", jq: "jq", git: "git", curl: "curl", ssh: "openssh", "ssh-keygen": "openssh",
  grep: "gnugrep", sed: "gnused", find: "findutils", flock: "util-linux", runuser: "util-linux",
  systemctl: "systemd", nix: "config.nix.package", "nix-env": "config.nix.package", "nix-store": "config.nix.package",
  sha256sum: "coreutils", mktemp: "coreutils", timeout: "coreutils", stat: "coreutils", date: "coreutils", sort: "coreutils",
  paste: "coreutils", tail: "coreutils", head: "coreutils", cut: "coreutils", du: "coreutils", realpath: "coreutils",
};

describe("the updater on NixOS", () => {
  it("has every command its scripts run on its PATH", () => {
    const path = /PATH=\$\{lib\.makeBinPath \(with pkgs; \[([^\]]*)\]\)\}/.exec(readFileSync(MODULE, "utf8"))?.[1]?.trim().split(/\s+/);
    expect(path).toBeDefined();
    const used = new Set<string>();
    for (const f of readdirSync(UPDATER)) {
      const code = readFileSync(join(UPDATER, f), "utf8").split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
      for (const cmd of Object.keys(PACKAGE)) if (new RegExp(`(^|[\\s|;&(!])${cmd.replace("-", "\\-")}(?=\\s)`, "m").test(code)) used.add(cmd);
    }
    expect(used).toContain("awk");
    const missing = [...used].filter((c) => !path!.includes(PACKAGE[c]!)).map((c) => `${c} (${PACKAGE[c]})`);
    expect(missing).toEqual([]);
  });
});
