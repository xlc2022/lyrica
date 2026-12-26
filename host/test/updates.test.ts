import { execFile, execFileSync, spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { call, lyrica, pair, startHost } from "./helpers.ts";

// host/update.sh against a temporary world, as an unprivileged user: a local
// origin with update tags, a checkout of it, a stand-in install.sh, and a
// fake host-api answering its status and Pause and Resume.

const ENGINES = fileURLToPath(new URL("../engines.conf", import.meta.url));
const UPDATE = fileURLToPath(new URL("../update.sh", import.meta.url));
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const c of cleanup.splice(0).reverse()) await c(); });

async function world() {
  const root = mkdtempSync(join(tmpdir(), "lyrica-host-update-"));
  // Trees are made read-only for others: writable again first.
  cleanup.push(() => { execFileSync("chmod", ["-R", "u+w", root]); rmSync(root, { recursive: true, force: true }); });
  const origin = join(root, "origin.git"), work = join(root, "work"), checkout = join(root, "lyrica"), dir = join(root, "update"), releases = join(root, "releases"), fake = join(root, "fake");
  mkdirSync(fake);
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["clone", "-q", origin, work], { stdio: "ignore" });
  git(work, "config", "user.email", "t@example.com"); git(work, "config", "user.name", "T");
  mkdirSync(join(work, "host"));
  // Releases are made elsewhere and pushed.
  const release = (name: string, o: { broken?: boolean; slow?: boolean; lightweight?: boolean; branch?: string } = {}) => {
    if (o.branch) git(work, "checkout", "-q", "-B", o.branch);
    writeFileSync(join(work, "host", "version"), name);
    copyFileSync(ENGINES, join(work, "host", "engines.conf"));
    if (o.broken) writeFileSync(join(work, "host", "BROKEN"), ""); else rmSync(join(work, "host", "BROKEN"), { force: true });
    if (o.slow) writeFileSync(join(work, "host", "SLOW"), ""); else rmSync(join(work, "host", "SLOW"), { force: true });
    git(work, "add", "-A"); git(work, "commit", "-q", "-m", name);
    if (o.lightweight) git(work, "tag", `update/${name}`); else git(work, "tag", "-a", `update/${name}`, "-m", `Update ${name}`);
    git(work, "push", "-q", "origin", o.branch ?? "main", "--tags");
    const commit = git(work, "rev-parse", "HEAD");
    if (o.branch) git(work, "checkout", "-q", "main");
    return commit;
  };
  const first = release("one");
  // The person's checkout, installed by hand: its settings, and code root must never run.
  execFileSync("git", ["clone", "-q", origin, checkout], { stdio: "ignore" });
  const modelsA = join(root, "models-a");
  mkdirSync(modelsA);
  writeFileSync(join(checkout, "host", ".env"), `HOST_NAME=box\nHOST_COMMIT=${first}\nMODELS_DIR=${modelsA}\nENGINES=comfyui\nCOMPOSE_PROFILES=comfyui\n`);
  writeFileSync(join(checkout, "host", "install.sh"), `#!/usr/bin/env bash\ntouch "${fake}/checkout-ran"\n`);
  chmodSync(join(checkout, "host", "install.sh"), 0o755);
  mkdirSync(join(dir, "status"), { recursive: true });
  mkdirSync(join(dir, "inbox"));
  writeFileSync(join(dir, "current"), `${join(checkout, "host")}\n`);
  execFileSync("git", ["init", "-q", "--bare", join(dir, "repo.git")]);
  execFileSync("git", ["--git-dir", join(dir, "repo.git"), "remote", "add", "origin", origin]);

  // host-api: its state, and the commit the last install left it on.
  const api = { state: "running", calls: [] as string[] };
  const running = join(fake, "running"), folder = join(fake, "folder"), extras = join(fake, "extras"), engines = join(fake, "engines");
  writeFileSync(running, first);
  writeFileSync(folder, modelsA);
  writeFileSync(engines, "comfyui");
  const commitNow = () => readFileSync(running, "utf8").trim();
  const folderNow = () => readFileSync(folder, "utf8").trim();
  const enginesNow = () => readFileSync(engines, "utf8").trim().split(",").filter(Boolean);
  const server: Server = createServer((req, res) => {
    api.calls.push(`${req.method} ${req.url}`);
    if (req.url === "/host/v1/pause") api.state = "paused";
    if (req.url === "/host/v1/resume") api.state = "running";
    res.setHeader("content-type", "application/json");
    const extra = (existsSync(extras) ? readFileSync(extras, "utf8").trim() : "").split(":").filter(Boolean).map((e) => ({ name: e.split("=")[0], path: e.slice(e.indexOf("=") + 1) }));
    res.end(JSON.stringify({ state: api.state, commit: commitNow(), installed: ["llamacpp", ...enginesNow()], modelsFolder: { path: folderNow() }, modelsFolders: [{ name: "Main", path: folderNow() }, ...extra] }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  cleanup.push(() => new Promise<void>((r) => server.close(() => r())));
  // install.sh, run in the tree: fails on a broken release, as one that doesn't build would,
  // and comes up on a models folder unless it holds a BROKEN mark. With --prepare it only gets images:
  // vllm's don't download and maya's don't fit; koharu's do, but the host doesn't come up with it.
  writeFileSync(join(fake, "install"), `#!/usr/bin/env bash
echo "$(cat version) $PWD $(cat .env | head -n 1) $*" >>"${fake}/installs"
[ ! -e BROKEN ] || exit 1
[ ! -e SLOW ] || sleep 30
if [ "\${2:-}" = --engines ]; then
  sed -i "s#^ENGINES=.*#ENGINES=$3#; s#^COMPOSE_PROFILES=.*#COMPOSE_PROFILES=$3#" .env
  if [ "\${4:-}" = --prepare ]; then
    case $3 in *vllm*) exit 1 ;; *maya*) exit 3 ;; *) exit 0 ;; esac
  fi
  case $3 in *koharu*) ;; *) echo "$3" >"${engines}" ;; esac
fi
sed -i "s#^HOST_COMMIT=.*#HOST_COMMIT=$LYRICA_HOST_COMMIT#" .env
echo "$LYRICA_HOST_COMMIT" >"${running}"
if [ "\${2:-}" = --models ]; then
  sed -i "s#^MODELS_DIR=.*#MODELS_DIR=$3#" .env
  [ -e "$3/BROKEN" ] || { echo "$3" >"${folder}"; echo "\${5:-}" >"${extras}"; }
fi
`);
  chmodSync(join(fake, "install"), 0o755);

  const env = {
    ...process.env, LYRICA_TEST: "1", LYRICA_HOST_UPDATE_DIR: dir, LYRICA_HOST_RELEASES: releases,
    LYRICA_HOST_API: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, LYRICA_HOST_INSTALL: join(fake, "install"),
    LYRICA_HOST_DRAIN_SECONDS: "2", LYRICA_HOST_PROBATION_SECONDS: "2", LYRICA_HOST_POLL: "1",
  };
  const run = (...args: string[]) => new Promise<{ code: number; err: string }>((resolve) => {
    execFile(UPDATE, args, { env, timeout: 30_000 }, (err, _out, errOut) => resolve({ code: err ? (err as { code?: number }).code ?? 1 : 0, err: errOut }));
  });
  // A run to stop partway, as systemctl stop or a kill would.
  // Its own process group, which a test stops whole, as systemctl stop stops the unit's.
  const start = (...args: string[]) => spawn(UPDATE, args, { env, detached: true, stdio: "ignore" });
  const state = () => JSON.parse(readFileSync(join(dir, "status", "state.json"), "utf8"));
  const installs = () => (existsSync(join(fake, "installs")) ? readFileSync(join(fake, "installs"), "utf8").trim().split("\n") : []);
  const current = () => readFileSync(join(dir, "current"), "utf8").trim();
  return { root, dir, api, first, release, run, start, state, installs, commitNow, folderNow, enginesNow, current, releases, checkout, fake, modelsA };
}

describe("lyrica-host-update", () => {
  it("deletes one model file outside lyrica/ as asked, and refuses a path out of the folder, a link, a folder, lyrica/ and a folder others can write", async () => {
    const w = await world();
    const ask = async (id: string, path: string) => {
      writeFileSync(join(w.dir, "inbox", "delete.json"), JSON.stringify({ id, path }));
      const r = await w.run("--request");
      expect(r.code, r.err).toBe(0);
      expect(existsSync(join(w.dir, "inbox", "delete.json"))).toBe(false);
      return JSON.parse(readFileSync(join(w.dir, "status", "delete.json"), "utf8"));
    };
    mkdirSync(join(w.modelsA, "lmstudio", "org"), { recursive: true });
    writeFileSync(join(w.modelsA, "lmstudio", "org", "model.gguf"), "theirs");
    // Whatever the umask, as an operator's folders are: nobody else writes them.
    for (const d of [w.modelsA, join(w.modelsA, "lmstudio"), join(w.modelsA, "lmstudio", "org")]) chmodSync(d, 0o755);
    writeFileSync(join(w.root, "outside.gguf"), "keep");
    symlinkSync(w.root, join(w.modelsA, "escape"));
    const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
    expect(await ask(id(1), "../outside.gguf")).toMatchObject({ id: id(1), error: "Path outside the models folder." });
    expect(await ask(id(2), "escape/outside.gguf")).toMatchObject({ id: id(2), error: "Path outside the models folder." });
    expect(await ask(id(3), "lmstudio/org")).toMatchObject({ id: id(3), error: "Not a regular file." });
    expect(existsSync(join(w.root, "outside.gguf"))).toBe(true);
    // lyrica/ is fetch's, which could swap a folder there for a link before rm.
    mkdirSync(join(w.modelsA, "lyrica"));
    writeFileSync(join(w.modelsA, "lyrica", "mine.gguf"), "fetched");
    expect(await ask(id(5), "lyrica/mine.gguf")).toMatchObject({ id: id(5), error: "Files in lyrica/ are deleted by the download service." });
    expect(existsSync(join(w.modelsA, "lyrica", "mine.gguf"))).toBe(true);
    // A folder on the way that others can write: they could swap it before rm.
    mkdirSync(join(w.modelsA, "shared"));
    writeFileSync(join(w.modelsA, "shared", "open.gguf"), "theirs");
    chmodSync(join(w.modelsA, "shared"), 0o777);
    expect(await ask(id(6), "shared/open.gguf")).toMatchObject({ id: id(6), error: "A folder on the path is writable by another user. File not deleted." });
    expect(existsSync(join(w.modelsA, "shared", "open.gguf"))).toBe(true);
    const ok = await ask(id(4), "lmstudio/org/model.gguf");
    expect(ok.id).toBe(id(4));
    expect(ok.error).toBeUndefined();
    expect(existsSync(join(w.modelsA, "lmstudio", "org", "model.gguf"))).toBe(false);
    // No update ran.
    expect(w.installs()).toEqual([]);
  });

  it("deletes in an extra models folder only while .env names it and its marker says it is mounted", async () => {
    const w = await world();
    const fast = join(w.root, "fast");
    mkdirSync(join(fast, "lyrica"), { recursive: true });
    for (const d of [fast, join(fast, "lyrica")]) chmodSync(d, 0o755);
    writeFileSync(join(fast, "big.gguf"), "theirs");
    const ask = async (id: string, root: string) => {
      writeFileSync(join(w.dir, "inbox", "delete.json"), JSON.stringify({ id, path: "big.gguf", root }));
      expect((await w.run("--request")).code).toBe(0);
      return JSON.parse(readFileSync(join(w.dir, "status", "delete.json"), "utf8"));
    };
    const id = (n: number) => `00000000-0000-4000-8000-00000000001${n}`;
    // Not in .env: refused, whatever host-api sent.
    expect(await ask(id(1), fast)).toMatchObject({ error: "The host's models folder isn't known." });
    writeFileSync(join(w.current(), ".env"), `${readFileSync(join(w.current(), ".env"), "utf8")}MODELS_EXTRA=fast=${fast}\n`);
    // Named, but no marker: the drive isn't mounted there.
    expect(await ask(id(2), fast)).toMatchObject({ error: "The host's models folder isn't known." });
    writeFileSync(join(fast, "lyrica", ".lyrica-folder"), fast);
    expect(existsSync(join(fast, "big.gguf"))).toBe(true);
    // The same checks, from that folder: its lyrica/ is fetch's, and a link out of it is refused.
    writeFileSync(join(fast, "lyrica", "mine.gguf"), "fetched");
    writeFileSync(join(w.dir, "inbox", "delete.json"), JSON.stringify({ id: id(4), path: "lyrica/mine.gguf", root: fast }));
    expect((await w.run("--request")).code).toBe(0);
    expect(JSON.parse(readFileSync(join(w.dir, "status", "delete.json"), "utf8"))).toMatchObject({ error: "Files in lyrica/ are deleted by the download service." });
    expect(existsSync(join(fast, "lyrica", "mine.gguf"))).toBe(true);
    writeFileSync(join(w.root, "outside.gguf"), "keep");
    symlinkSync(w.root, join(fast, "escape"));
    writeFileSync(join(w.dir, "inbox", "delete.json"), JSON.stringify({ id: id(5), path: "escape/outside.gguf", root: fast }));
    expect((await w.run("--request")).code).toBe(0);
    expect(JSON.parse(readFileSync(join(w.dir, "status", "delete.json"), "utf8"))).toMatchObject({ error: "Path outside the models folder." });
    expect(existsSync(join(w.root, "outside.gguf"))).toBe(true);
    const ok = await ask(id(3), fast);
    expect(ok.error).toBeUndefined();
    expect(existsSync(join(fast, "big.gguf"))).toBe(false);
  });

  it("keeps only the running tree and the one it replaced", async () => {
    const w = await world();
    const names = ["two", "three", "four"];
    const commits: string[] = [];
    for (const n of names) {
      commits.push(w.release(n));
      const r = await w.run("--tag", `update/${n}`);
      expect(r.code, r.err).toBe(0);
    }
    expect(readdirSync(w.releases).sort()).toEqual([commits[1]!, commits[2]!].sort());
  });

  it("takes a request, pauses the host, installs the release and resumes it", async () => {
    const w = await world();
    const two = w.release("two");
    writeFileSync(join(w.dir, "inbox", "request.json"), JSON.stringify({ tag: "update/two" }));
    const r = await w.run("--request");
    expect(r.code, r.err).toBe(0);
    expect(w.commitNow()).toBe(two);
    // From a tree of its own, with the checkout's settings, never the checkout's code.
    expect(w.installs()).toEqual([`two ${join(w.releases, two, "host")} HOST_NAME=box --yes`]);
    expect(w.current()).toBe(join(w.releases, two, "host"));
    expect(existsSync(join(w.fake, "checkout-ran"))).toBe(false);
    expect(w.api.calls).toContain("POST /host/v1/pause");
    expect(w.api.state).toBe("running");
    expect(w.state()).toMatchObject({ state: "idle", last: { tag: "update/two", commit: two, ok: true } });
    expect(existsSync(join(w.dir, "inbox", "request.json"))).toBe(false);
  });

  it("leaves a paused host paused", async () => {
    const w = await world();
    w.release("two");
    w.api.state = "paused";
    expect((await w.run("--tag", "update/two")).code).toBe(0);
    expect(w.api.calls).not.toContain("POST /host/v1/resume");
    expect(w.api.state).toBe("paused");
  });

  it("refuses a tag that isn't annotated, or isn't on main, and changes nothing", async () => {
    const w = await world();
    w.release("light", { lightweight: true });
    w.release("side", { branch: "side" });
    const before = w.commitNow();
    expect((await w.run("--tag", "update/light")).code).not.toBe(0);
    expect(w.state()).toMatchObject({ state: "failed", error: "not an annotated update tag" });
    expect((await w.run("--tag", "update/side")).code).not.toBe(0);
    expect(w.state()).toMatchObject({ state: "failed", error: "not on main" });
    expect((await w.run("--tag", "../../etc")).code).not.toBe(0);
    expect(w.commitNow()).toBe(before);
    expect(w.installs()).toEqual([]);
    expect(w.api.calls).not.toContain("POST /host/v1/pause");
  });

  it("installs Lyrica's latest merge, a commit on main with no tag, labelled main", async () => {
    const w = await world();
    const two = w.release("two");
    writeFileSync(join(w.dir, "inbox", "request.json"), JSON.stringify({ commit: two }));
    const r = await w.run("--request");
    expect(r.code, r.err).toBe(0);
    expect(w.commitNow()).toBe(two);
    expect(w.installs()).toEqual([`two ${join(w.releases, two, "host")} HOST_NAME=box --yes`]);
    expect(w.state()).toMatchObject({ state: "idle", last: { tag: "main", commit: two, ok: true } });
  });

  it("checks that a tag still points at the commit Lyrica named, and refuses a commit off main", async () => {
    const w = await world();
    const two = w.release("two");
    const side = w.release("side", { branch: "side" });
    expect((await w.run("--tag", "update/two", "--commit", w.first)).code).not.toBe(0);
    expect(w.state()).toMatchObject({ state: "failed", error: "not the tag's commit" });
    expect((await w.run("--commit", side)).code).not.toBe(0);
    expect(w.state()).toMatchObject({ state: "failed", error: "not on main", tag: "main" });
    expect((await w.run("--commit", "main")).code).not.toBe(0);
    expect(w.state()).toMatchObject({ state: "failed", error: "not a commit" });
    expect((await w.run("--commit", "f".repeat(40))).code).not.toBe(0);
    expect(w.state()).toMatchObject({ state: "failed", error: "not on main" });
    expect(w.installs()).toEqual([]);
    expect(w.api.calls).not.toContain("POST /host/v1/pause");
    const r = await w.run("--tag", "update/two", "--commit", two);
    expect(r.code, r.err).toBe(0);
    expect(w.commitNow()).toBe(two);
  });

  it("goes back to the running commit when the new one doesn't come up", async () => {
    const w = await world();
    w.release("broken", { broken: true });
    const r = await w.run("--tag", "update/broken");
    expect(r.code).not.toBe(0);
    expect(w.commitNow()).toBe(w.first);
    expect(w.installs().map((l) => l.split(" ")[0])).toEqual(["broken", "one"]);
    expect(w.current()).toBe(join(w.releases, w.first, "host"));
    expect(existsSync(join(w.fake, "checkout-ran"))).toBe(false);
    expect(w.api.state).toBe("running");
    expect(w.state()).toMatchObject({ state: "failed", error: "probation", last: { tag: "update/broken", ok: false } });
  });
});

describe("lyrica-host-update, stopped partway", () => {
  it("says it stopped and resumes the host, so a step isn't left on the card", async () => {
    const w = await world();
    w.release("two", { slow: true });
    const child = w.start("--tag", "update/two");
    const exited = new Promise<void>((r) => child.on("exit", () => r()));
    // Stopped while install.sh runs.
    for (let i = 0; i < 100 && w.installs().length === 0; i++) await new Promise((r) => setTimeout(r, 100));
    expect(w.state().state).toBe("building");
    process.kill(-child.pid!, "SIGTERM");
    await exited;
    expect(w.state()).toMatchObject({ state: "failed", error: "stopped", tag: "update/two" });
    expect(w.api.state).toBe("running");
  });

  it("clears up after a run that died, resuming the host unless it was paused before", async () => {
    for (const before of ["running", "paused"]) {
      const w = await world();
      w.api.state = before;
      w.release("two", { slow: true });
      const child = w.start("--tag", "update/two");
      const exited = new Promise<void>((r) => child.on("exit", () => r()));
      for (let i = 0; i < 100 && w.installs().length === 0; i++) await new Promise((r) => setTimeout(r, 100));
      process.kill(-child.pid!, "SIGKILL");
      await exited;
      expect(w.state().state).toBe("building");
      expect(w.api.state).toBe("paused");
      // What lyrica-host-update.path starts the updater for.
      expect(existsSync(join(w.dir, "running"))).toBe(true);
      expect((await w.run("--request")).code).toBe(0);
      expect(w.state()).toMatchObject({ state: "failed", error: "stopped", tag: "update/two" });
      expect(w.api.state).toBe(before);
      expect(existsSync(join(w.dir, "running"))).toBe(false);
    }
  });

  it("keeps the release the host came up on when the run died before it could record it", async () => {
    const w = await world();
    const two = w.release("two");
    await w.run("--tag", "update/two");
    // As a power loss during probation leaves it: the new commit answers, and the folder recorded is the one before.
    writeFileSync(join(w.dir, "current"), `${join(w.checkout, "host")}\n`);
    writeFileSync(join(w.dir, "status", "state.json"), JSON.stringify({ available: true, state: "building", tag: "update/two" }));
    const r = await w.run("--engines", "comfyui,kokoro");
    expect(r.code, r.err).toBe(0);
    expect(w.commitNow()).toBe(two);
    expect(w.current()).toBe(join(w.releases, two, "host"));
  });

  it("clears a step left by a run that died, so the next request goes through", async () => {
    const w = await world();
    writeFileSync(join(w.dir, "status", "state.json"), JSON.stringify({ available: true, state: "building", tag: "update/two" }));
    expect((await w.run("--request")).code).toBe(0);
    expect(w.state()).toMatchObject({ available: true, state: "failed", error: "stopped", tag: "update/two" });
  });
});

describe("lyrica-host-update --models", () => {
  it("installs the running commit again on the new folder, from a tree of its own, and resumes the host", async () => {
    const w = await world();
    const b = join(w.root, "models-b");
    mkdirSync(b);
    writeFileSync(join(w.dir, "inbox", "request.json"), JSON.stringify({ models: `${b}/` }));
    const r = await w.run("--request");
    expect(r.code, r.err).toBe(0);
    expect(w.folderNow()).toBe(b);
    expect(w.commitNow()).toBe(w.first);
    expect(w.installs()).toEqual([`one ${join(w.releases, w.first, "host")} HOST_NAME=box --yes --models ${b} --models-extra`]);
    expect(w.current()).toBe(join(w.releases, w.first, "host"));
    expect(readFileSync(join(w.current(), ".env"), "utf8")).toContain(`MODELS_DIR=${b}\n`);
    expect(existsSync(join(w.fake, "checkout-ran"))).toBe(false);
    expect(w.api.calls).toContain("POST /host/v1/pause");
    expect(w.api.state).toBe("running");
    expect(w.state()).toMatchObject({ state: "idle", last: { models: b, commit: w.first, ok: true } });
    expect(w.state().models).toBeUndefined();

    // Again from the tree it now runs in: the same tree, its own settings.
    const c = join(w.root, "models-c");
    mkdirSync(c);
    expect((await w.run("--models", c)).code).toBe(0);
    expect(w.folderNow()).toBe(c);
    expect(w.current()).toBe(join(w.releases, w.first, "host"));
  });

  it("adds extra models folders with the same checks, keeps them on a later change of the main folder, and refuses overlaps", async () => {
    const w = await world();
    const fast = join(w.root, "fast");
    mkdirSync(fast);
    writeFileSync(join(w.dir, "inbox", "request.json"), JSON.stringify({ models: w.modelsA, extra: `fast=${fast}/` }));
    const r = await w.run("--request");
    expect(r.code, r.err).toBe(0);
    expect(w.installs().at(-1)).toContain(`--models ${w.modelsA} --models-extra fast=${fast}`);
    writeFileSync(join(w.current(), ".env"), `${readFileSync(join(w.current(), ".env"), "utf8")}MODELS_EXTRA=fast=${fast}\n`);

    // A request without extra keeps them.
    const b = join(w.root, "models-b");
    mkdirSync(b);
    writeFileSync(join(w.dir, "inbox", "request.json"), JSON.stringify({ models: b }));
    expect((await w.run("--request")).code).toBe(0);
    expect(w.installs().at(-1)).toContain(`--models ${b} --models-extra fast=${fast}`);

    // Nothing changes for a folder inside another, a bad name or a folder twice.
    const before = w.installs().length;
    for (const extra of [`inner=${b}/sub`, `Bad=${fast}`, `a=${fast}:b=${fast}`]) {
      if (extra.startsWith("inner")) mkdirSync(join(b, "sub"), { recursive: true });
      writeFileSync(join(w.dir, "inbox", "request.json"), JSON.stringify({ models: b, extra }));
      expect((await w.run("--request")).code).not.toBe(0);
    }
    expect(w.installs().length).toBe(before);
  });

  it("refuses a folder that doesn't exist, a system folder or one holding the host's own files, and changes nothing", async () => {
    const w = await world();
    // Folders others can write to: the folder itself, or one above it.
    const open = join(w.root, "open"), under = join(w.root, "shared", "models");
    mkdirSync(open); chmodSync(open, 0o777);
    mkdirSync(under, { recursive: true }); chmodSync(join(w.root, "shared"), 0o775);
    const linked = join(w.root, "linked");
    mkdirSync(linked);
    execFileSync("ln", ["-s", "/etc", join(linked, "lyrica")]);
    for (const [path, error] of [
      [join(w.root, "nowhere"), "not a folder"], ["relative/path", "not a folder"], ["/", "a system folder"], ["/etc", "a system folder"],
      ["/usr/share", "a system folder"], ["/var", "holds a system folder"], ["/home", "a system folder"],
      // The Nix store and database, on a NixOS host (a runner without Nix has no /nix).
      ...(existsSync("/nix") ? [["/nix", "a system folder"], ["/nix/var", "a system folder"]] as const : []), [w.root, "holds the host's own files"], [w.dir, "holds the host's own files"],
      [join(w.checkout, "host"), "holds the host's own files"], [linked, "its lyrica subfolder isn't a folder"],
      [open, "someone else can change it"], [under, "someone else can change it"],
    ] as const) {
      const r = await w.run("--models", path);
      expect(r.code, path).not.toBe(0);
      expect(w.state(), path).toMatchObject({ state: "failed", error });
    }
    expect(w.installs()).toEqual([]);
    expect(w.folderNow()).toBe(w.modelsA);
    expect(w.api.calls).not.toContain("POST /host/v1/pause");
  });

  it("goes back to the old folder when the host doesn't come up on the new one", async () => {
    const w = await world();
    const b = join(w.root, "models-b");
    mkdirSync(b);
    writeFileSync(join(b, "BROKEN"), "");
    const r = await w.run("--models", b);
    expect(r.code).not.toBe(0);
    expect(w.folderNow()).toBe(w.modelsA);
    expect(w.installs().map((l) => l.split(" --models ")[1]!.split(" ")[0])).toEqual([b, w.modelsA]);
    expect(readFileSync(join(w.current(), ".env"), "utf8")).toContain(`MODELS_DIR=${w.modelsA}\n`);
    expect(w.api.state).toBe("running");
    expect(w.state()).toMatchObject({ state: "failed", error: "probation", models: b, last: { models: b, ok: false } });
  });
});

describe("lyrica-host-update --engines", () => {
  const ask = (w: Awaited<ReturnType<typeof world>>, engines: string) => {
    writeFileSync(join(w.dir, "inbox", "request.json"), JSON.stringify({ engines }));
    return w.run("--request");
  };

  it("gets a new engine's images before it pauses the host, then installs the running commit with it, and uninstalls without the first step", async () => {
    const w = await world();
    const r = await ask(w, "comfyui,kokoro");
    expect(r.code, r.err).toBe(0);
    const [prepare, install] = w.installs();
    expect(prepare).toMatch(/releases\/\.new\.\S+\/host HOST_NAME=box --yes --engines comfyui,kokoro --prepare$/);
    expect(install).toBe(`one ${join(w.releases, w.first, "host")} HOST_NAME=box --yes --engines comfyui,kokoro`);
    expect(w.enginesNow()).toEqual(["comfyui", "kokoro"]);
    expect(w.api.state).toBe("running");
    expect(w.state()).toMatchObject({ state: "idle", last: { engines: ["comfyui", "kokoro"], commit: w.first, ok: true } });
    expect(readdirSync(w.releases)).toEqual([w.first]);

    expect((await ask(w, "")).code).toBe(0);
    expect(w.installs().slice(2)).toEqual([`one ${join(w.releases, w.first, "host")} HOST_NAME=box --yes --engines `.trimEnd()]);
    expect(w.enginesNow()).toEqual([]);
  });

  it("changes nothing and never pauses for a name that isn't an engine, a failed download or a full disk", async () => {
    const w = await world();
    for (const [engines, error] of [["comfyui,../x", "not an engine"], ["comfyui,nothing", "not an engine"], ["comfyui,vllm", "download"], ["comfyui,maya", "not enough disk"]] as const) {
      expect((await ask(w, engines)).code, engines).not.toBe(0);
      expect(w.state(), engines).toMatchObject({ state: "failed", error });
    }
    expect(w.state().engines).toEqual(["comfyui", "maya"]);
    expect(w.api.calls).not.toContain("POST /host/v1/pause");
    expect(readFileSync(join(w.checkout, "host", ".env"), "utf8")).toContain("\nENGINES=comfyui\n");
    expect(w.enginesNow()).toEqual(["comfyui"]);
  });

  it("installs again what the settings name but the host doesn't run, after a run cut off partway", async () => {
    const w = await world();
    // install.sh had written the settings; the engines never started.
    const env = join(w.checkout, "host", ".env");
    writeFileSync(env, readFileSync(env, "utf8").replace(/^(ENGINES|COMPOSE_PROFILES)=.*$/gm, "$1=comfyui,kokoro"));
    const r = await ask(w, "comfyui,kokoro");
    expect(r.code, r.err).toBe(0);
    expect(w.enginesNow()).toEqual(["comfyui", "kokoro"]);
    // The same again changes nothing.
    const installs = w.installs().length;
    expect((await ask(w, "comfyui,kokoro")).err).toContain("the engines are already comfyui,kokoro");
    expect(w.installs()).toHaveLength(installs);
  });

  it("goes back to the engines before when the host doesn't come up with the new ones", async () => {
    const w = await world();
    expect((await ask(w, "comfyui,koharu")).code).not.toBe(0);
    expect(w.installs().at(-1)).toMatch(/--engines comfyui$/);
    expect(readFileSync(join(w.current(), ".env"), "utf8")).toContain("\nENGINES=comfyui\n");
    expect(w.api.state).toBe("running");
    expect(w.state()).toMatchObject({ state: "failed", error: "probation", engines: ["comfyui", "koharu"], last: { engines: ["comfyui", "koharu"], ok: false } });
  });
});

describe("POST /host/v1/update", () => {
  it("hands Lyrica's request to the updater, and refuses where there is none or one is running", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lyrica-host-updates-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, "inbox")); mkdirSync(join(dir, "status"));
    const { host, tls, local } = await startHost({ updateDir: dir, commit: "a".repeat(40) });
    cleanup.push(() => host.close());
    const me = lyrica();
    const made = await fetch(`http://127.0.0.1:${local}/dashboard/pairing`, { method: "POST" }).then((r) => r.json() as Promise<{ code: string }>);
    const fp = await pair(tls, me, made.code);
    const post = (tag: unknown) => call({ port: tls, path: "/host/v1/update", identity: me, pinned: fp, method: "POST", body: { tag } });

    writeFileSync(join(dir, "status", "state.json"), JSON.stringify({ available: false, reason: "This host has no systemd: update it with git pull and install.sh." }));
    expect(await post("update/two")).toMatchObject({ status: 409, body: { error: { code: "unavailable", message: "This host has no systemd: update it with git pull and install.sh." } } });

    writeFileSync(join(dir, "status", "state.json"), JSON.stringify({ available: true, state: "idle" }));
    const withCommit = (body: Record<string, unknown>) => call({ port: tls, path: "/host/v1/update", identity: me, pinned: fp, method: "POST", body });
    expect((await withCommit({ commit: "main" })).status).toBe(400);
    expect((await withCommit({})).status).toBe(400);
    expect((await withCommit({ tag: "update/two", commit: "b".repeat(40) })).status).toBe(202);
    expect(JSON.parse(readFileSync(join(dir, "inbox", "request.json"), "utf8"))).toEqual({ tag: "update/two", commit: "b".repeat(40) });
    rmSync(join(dir, "inbox", "request.json"));
    writeFileSync(join(dir, "status", "state.json"), JSON.stringify({ available: true, state: "idle" }));
    expect((await post("../x")).status).toBe(400);
    const ok = await post("update/two");
    expect(ok.status).toBe(202);
    expect(ok.body.update).toMatchObject({ available: true, state: "requested" });
    expect(JSON.parse(readFileSync(join(dir, "inbox", "request.json"), "utf8"))).toEqual({ tag: "update/two" });
    expect((await post("update/two")).body).toMatchObject({ error: { code: "updating" } });

    const status = await call({ port: tls, path: "/host/v1/status", identity: me, pinned: fp });
    expect(status.body).toMatchObject({ commit: "a".repeat(40), update: { state: "requested" } });

    // A new models folder, never while the updater is busy.
    rmSync(join(dir, "inbox", "request.json"));
    const folder = (path: unknown) => call({ port: tls, path: "/host/v1/models-folder", identity: me, pinned: fp, method: "POST", body: { path } });
    expect((await folder("relative")).status).toBe(400);
    expect((await folder("/mnt/big\nMODELS_DIR=/")).status).toBe(400);
    const moved = await folder("/mnt/big");
    expect(moved.status).toBe(202);
    expect(moved.body.update).toMatchObject({ state: "requested" });
    expect(JSON.parse(readFileSync(join(dir, "inbox", "request.json"), "utf8"))).toEqual({ models: "/mnt/big" });
    expect((await folder("/mnt/other")).body).toMatchObject({ error: { code: "updating" } });

    // Other engines: names from install.sh's list, only ones that run here, with one chosen before that can't run now kept.
    rmSync(join(dir, "inbox", "request.json"));
    const engines = (list: unknown) => call({ port: tls, path: "/host/v1/engines", identity: me, pinned: fp, method: "POST", body: { engines: list } });
    expect((await engines([])).status).toBe(409);
    const file = { asked: false, engines: [
      { id: "llamacpp", name: "llama.cpp", runs: "Chat", download: 2.5, disk: 7 }, { id: "comfyui", name: "ComfyUI", runs: "Images", download: 4, disk: 0.001 },
      { id: "vllm", name: "vLLM", runs: "Safetensors models", download: 9, disk: 1e9 }, { id: "koharu", name: "Headless Koharu", runs: "Image translation", download: 1, disk: 1, reason: "needs an NVIDIA GPU" },
      { id: "maya", name: "Project Maya", runs: "Large GGUF models", download: 1, disk: null, reason: "needs NVIDIA driver 580" },
    ], wanted: ["maya"] };
    writeFileSync(join(dir, "status", "engines.json"), JSON.stringify(file));
    const choice = async () => (await call({ port: tls, path: "/host/v1/status", identity: me, pinned: fp })).body.engineChoice;
    expect(await choice()).toMatchObject({ asked: false, engines: [{ id: "llamacpp", always: true }, { id: "comfyui", installed: false, models: [] }, {}, {}, {}] });
    expect((await engines("comfyui")).status).toBe(400);
    expect((await engines(["nothing"])).status).toBe(400);
    expect((await engines(["koharu"])).body).toMatchObject({ error: { code: "unavailable", message: "Headless Koharu needs an NVIDIA GPU." } });
    expect((await engines(["vllm"])).body).toMatchObject({ error: { code: "no_space" } });
    // Skip: the choice as it was answers the first-run page, and asks the updater for nothing.
    expect((await engines([])).status).toBe(200);
    expect((await choice()).asked).toBe(true);
    expect(existsSync(join(dir, "inbox", "request.json"))).toBe(false);
    // Chosen but not running, as after a change cut off partway: asked for again.
    writeFileSync(join(dir, "status", "engines.json"), JSON.stringify({ ...file, wanted: ["comfyui"] }));
    expect((await engines(["comfyui"])).status).toBe(202);
    rmSync(join(dir, "inbox", "request.json"));
    writeFileSync(join(dir, "status", "engines.json"), JSON.stringify(file));
    const asked = await engines(["llamacpp", "comfyui"]);
    expect(asked.status).toBe(202);
    expect(asked.body.update).toMatchObject({ state: "requested", engines: ["comfyui", "maya"] });
    expect(JSON.parse(readFileSync(join(dir, "inbox", "request.json"), "utf8"))).toEqual({ engines: "comfyui,maya" });
    writeFileSync(join(dir, "status", "engines.json"), JSON.stringify({ ...file, locked: "Set by services.lyrica-host.engines on the host." }));
    expect((await engines([])).body).toMatchObject({ error: { code: "unavailable", message: "Set by services.lyrica-host.engines on the host." } });
  });
});
