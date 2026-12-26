import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { connect as connectTcp, createServer, type Server } from "node:net";
import { lookup } from "node:dns/promises";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { McpClient } from "@earendil-works/pi-mcp";
import { Browser, browseArgv, makeWorktrees, worktreeGrants, removeWorktrees, FilesRefused, mcpStdioTransport, pythonLibraries, Sandbox, SandboxDenied, ThreadFiles, Users, Workspace, type Worktree, type Grant, type Network } from "../src/index.ts";
import { nixTools as findNix, REGISTERED, type NixTools } from "../src/workspace/nix.ts";
import { collectStore } from "../src/workspace/sandbox.ts";
import { freshKeyring, profile } from "./helpers.ts";
import { png } from "./fake-images.ts";
import { has, homeRunnable, sandboxBlocked, sandboxRunnable } from "./tools.ts";

// Escaping the sandbox is the main failure. These tests must run as an
// unprivileged user, because root hides permission bugs; as root they are
// skipped (see core/README.md). CI sets LYRICA_SANDBOX_TESTS=require so they
// can never be skipped there.

if (process.env.LYRICA_SANDBOX_TESTS === "require" && !homeRunnable) {
  throw new Error(`sandbox tests required but can't run here (${sandboxBlocked ?? "bwrap, gocryptfs, fusermount3 or /dev/fuse missing"})`);
}

// Each test starts real sandboxes, often several at once, and a CI runner
// busy with other jobs runs them 3 to 5 times slower than an idle one.
vi.setConfig({ testTimeout: 120_000 });

// Making a file someone else owns needs root; CI's runner has passwordless sudo.
const sudo = sandboxRunnable && (() => { try { execFileSync("sudo", ["-n", "true"], { stdio: "ignore" }); return true; } catch { return false; } })();
if (process.env.LYRICA_SANDBOX_TESTS === "require" && sandboxRunnable && !sudo) throw new Error("sandbox tests required but sudo -n isn't available");

let dir: string;
let server: Server;
let port: number;
const p = (...parts: string[]) => join(dir, ...parts);

beforeAll(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "lyrica-sandbox-")));
  for (const d of ["runtime", "work", "rw", "ro", "other-user", "outside", "swap"]) mkdirSync(p(d));
  writeFileSync(p("runtime", "self.db"), "keys");
  writeFileSync(p("other-user", "diary.txt"), "someone else's");
  writeFileSync(p("outside", "secret.txt"), "s3cr3t");
  writeFileSync(p("ro", "song.txt"), "la la la\n");
  writeFileSync(p("rw", "notes.txt"), "one\ntwo\n");
  symlinkSync(p("outside", "secret.txt"), p("rw", "abs-link"));
  symlinkSync("../outside/secret.txt", p("rw", "rel-link"));
  server = createServer((s) => s.end("hello from the host\n"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as { port: number }).port;
});
afterAll(() => {
  server?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const grants = (): Grant[] => [{ path: p("rw"), writable: true }, { path: p("ro"), writable: false }];
const OFF: Network = { internet: false, services: false, hosts: [] };
// `self: []`: these tests use the host's own LAN address as a stand-in for another machine.
const box = (network: Partial<Network> = {}, extra: Grant[] = [], exclude: number[] = []) =>
  new Sandbox({ workdir: p("work"), grants: [...grants(), ...extra], network: { ...OFF, ...network }, exclude, self: [] });

async function sh(command: string, sandbox = box()): Promise<{ code: number | null; out: string }> {
  let out = "";
  const { exitCode } = await sandbox.ops().bash.exec(command, "/workspace", { onData: (d) => { out += d.toString(); } });
  return { code: exitCode, out };
}

describe("a project chat's sandbox", () => {
  // Three runs had a project chat build the whole thing in its own folder instead of starting a thread.
  it("refuses writes to its folder and /shared, and still reads them", () => {
    const chat = new Sandbox({ workdir: "/tmp/never-mounted", shared: "/tmp/never-mounted-shared", grants: [], network: OFF, self: [], readOnly: true });
    expect(() => chat.allow("/workspace/page.html", true)).toThrow(/read-only in a project chat: start a thread to make or change files/);
    expect(() => chat.allow("/shared/page.html", true)).toThrow(/read-only in a project chat/);
    expect(chat.allow("/shared/page.html", false)).toBe("/shared/page.html");
    expect(chat.allow("/workspace/notes.md", false)).toBe("/workspace/notes.md");
  });
});

describe("a sandbox run's output", () => {
  // The process stands in for the sandboxed one, which can't start everywhere the tests run.
  const running = (script: string) => { const b = box(); vi.spyOn(b, "start").mockImplementation(async () => spawn("sh", ["-c", script], { stdio: ["pipe", "pipe", "pipe"] }) as never); return b.ops(); };
  it("ends with its last lines and what was left out when the command runs out of time", async () => {
    let out = "";
    await expect(running("seq 1 20000; echo THE-REASON; exec sleep 30").bash.exec("x", "/workspace", { onData: (d) => { out += d.toString(); }, timeout: 1 })).rejects.toThrow("timeout:1");
    expect(out).toContain("THE-REASON");
    expect(out).toMatch(/left out/);
  });
  it("refuses a file over 64 MB rather than hold it in memory", async () => {
    await expect(running("head -c 70000000 /dev/zero").edit.readFile("/workspace/big.log")).rejects.toThrow("/workspace/big.log is larger than 64 MB: read the part you need with bash (head, tail, sed -n)");
  });
});

describe("the offline libraries", () => {
  it("are readable in every sandbox and never writable", () => {
    const sandbox = new Sandbox({ workdir: "/tmp/never-mounted", grants: [], network: OFF, self: [] });
    expect(sandbox.allow("/opt/libs/three/build/three.module.js", false)).toBe("/opt/libs/three/build/three.module.js");
    expect(() => sandbox.allow("/opt/libs/three/build/three.module.js", true)).toThrow(/\/opt\/libs is read-only/);
    expect(() => sandbox.allow("/opt/other", false)).toThrow(/outside this thread's folders/);
  });
});

describe("the sandbox's Python libraries", () => {
  it("names only the listed ones its folders hold, by the names the agent's prompt uses", () => {
    const dir = mkdtempSync(join(tmpdir(), "pylibs-"));
    try {
      for (const m of ["bs4", "yaml", "numpy"]) mkdirSync(join(dir, m));
      expect(pythonLibraries([dir, join(dir, "missing")])).toEqual(["beautifulsoup4", "PyYAML"]);
      expect(pythonLibraries([])).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

/**
 * A stand-in for the official Nix tarball as install.sh unpacks it: an
 * `install` script naming the Nix, its `.reginfo` and its store, whose Nix is
 * a script that records what it was asked, so the sandbox's plumbing is
 * tested without downloading Nix.
 */
function fakeNixTarball(prefix: string): string {
  const dir = join(prefix, "lib", "nix");
  const nix = "/nix/store/00000000000000000000000000000000-nix-9.9";
  mkdirSync(join(dir, "store", nix.slice(11), "bin"), { recursive: true });
  mkdirSync(join(dir, "store", "11111111111111111111111111111111-busybox"));
  writeFileSync(join(dir, "install"), `#!/bin/sh\ndest="/nix"\nnix="${nix}"\n`);
  writeFileSync(join(dir, ".reginfo"), `${nix}\nsha256:x\n1\n\n0\n`);
  writeFileSync(join(dir, "store", nix.slice(11), "bin", "nix-store"),
    '#!/bin/sh\nmkdir -p /nix/var/nix\ncase "$1" in --load-db) cat > /nix/var/nix/loaded ;; --verify) echo verified >> /nix/var/nix/verified ;; esac\n');
  chmodSync(join(dir, "store", nix.slice(11), "bin", "nix-store"), 0o755);
  return dir;
}

describe("the sandbox's Nix", () => {
  it("is the tarball in the tool prefix on Debian, and nothing when it's missing or incomplete", () => {
    const prefix = mkdtempSync(join(tmpdir(), "nix-tools-"));
    try {
      expect(findNix({ prefix })).toBeUndefined();
      const dir = fakeNixTarball(prefix);
      const tools = findNix({ prefix })!;
      expect(tools.bin).toBe("/nix/store/00000000000000000000000000000000-nix-9.9/bin");
      expect(tools.registration).toBe(join(dir, ".reginfo"));
      expect(tools.roots.sort()).toEqual(["/nix/store/00000000000000000000000000000000-nix-9.9", "/nix/store/11111111111111111111111111111111-busybox"]);
      expect(tools.binds).toContainEqual([join(dir, "store", "11111111111111111111111111111111-busybox"), "/nix/store/11111111111111111111111111111111-busybox"]);
      rmSync(join(dir, "store", "00000000000000000000000000000000-nix-9.9"), { recursive: true });
      expect(findNix({ prefix })).toBeUndefined();
    } finally { rmSync(prefix, { recursive: true, force: true }); }
  });

  it("is the sandbox tools' own on NixOS, only when they have nix and the closure's registration is beside its store paths", () => {
    const dir = mkdtempSync(join(tmpdir(), "nix-tools-"));
    try {
      mkdirSync(join(dir, "tools", "bin"), { recursive: true });
      mkdirSync(join(dir, "closure"));
      const env = { tools: join(dir, "tools"), closure: join(dir, "closure", "store-paths"), paths: ["/nix/store/a"], prefix: join(dir, "prefix") };
      expect(findNix(env)).toBeUndefined();
      writeFileSync(join(dir, "tools", "bin", "nix"), "");
      expect(findNix(env)).toBeUndefined();
      writeFileSync(join(dir, "closure", "registration"), "");
      expect(findNix(env)).toEqual({ binds: [], roots: ["/nix/store/a"], registration: join(dir, "closure", "registration") });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe.skipIf(!sandboxRunnable)("the sandbox", () => {
  it("starts a local MCP server in the thread's folder with the server's own environment inside only, under the sandbox's, and nothing of lyricad's", async () => {
    writeFileSync(p("work", "mcp.cjs"), readFileSync(new URL("./mcp-stdio.cjs", import.meta.url)));
    process.env.MCP_TEST_SECRET = "lyricad's own";
    try {
      // BASH_ENV would run the file in the launcher's bash on the host (with network on) if it reached it; the server sees it, the launcher never.
      let launcher: string[] = [];
      const transport = mcpStdioTransport({ start: async () => {
        const child = await box().start(["node", "/workspace/mcp.cjs"], "/workspace", { WHO: "ada", HOME: "/nope", PATH: "/nope", BASH_ENV: "/workspace/evil.sh" });
        // Empty while the kernel still sets the new program up, which can be a moment after the spawn returns.
        launcher = (await vi.waitUntil(() => readFileSync(`/proc/${child.pid}/environ`, "utf8"), { interval: 5 })).split("\0");
        return child;
      } });
      const client = new McpClient({ name: "test", version: "1", requestTimeoutMs: 15_000 });
      await client.connect(transport);
      expect((await client.listTools()).map((t) => t.name)).toEqual(["whoami"]);
      const result = await client.callTool("whoami", {});
      const text = (result.content as { type: string; text?: string }[]).find((b) => b.type === "text")?.text ?? "";
      expect(JSON.parse(text)).toEqual({ who: "ada", home: "/workspace", secret: null, cwd: "/workspace", bashEnv: "/workspace/evil.sh" });
      expect(launcher.filter((e) => /^(WHO|BASH_ENV)=/.test(e))).toEqual([]);
      expect(launcher).toContain("HOME=/workspace");
      expect(launcher.find((e) => e.startsWith("PATH="))).not.toContain("/nope");
      await client.close();
    } finally {
      delete process.env.MCP_TEST_SECRET;
    }
  });

  it("lets the agent work in the thread's folder and grants", async () => {
    const ops = box().ops();
    await ops.write.writeFile("/workspace/draft.md", "hello");
    expect(readFileSync(p("work", "draft.md"), "utf8")).toBe("hello");
    await ops.edit.access(p("rw", "notes.txt"));
    await ops.edit.writeFile(p("rw", "notes.txt"), "one\nthree\n");
    expect(readFileSync(p("rw", "notes.txt"), "utf8")).toBe("one\nthree\n");
    expect((await ops.read.readFile(p("ro", "song.txt"))).toString()).toBe("la la la\n");
    const r = await sh(`cat draft.md && ls ${p("ro")}`);
    expect(r).toEqual({ code: 0, out: "hellosong.txt\n" });
    // No input means /dev/null, not a pipe: rg with no path would search the pipe instead of the folder.
    expect(await sh("readlink /proc/self/fd/0")).toEqual({ code: 0, out: "/dev/null\n" });
    // Marked, so tests that would nest a sandbox skip in here.
    expect(await sh("echo $LYRICA_SANDBOX")).toEqual({ code: 0, out: "1\n" });
    // A command's own variables reach it (the thread's tokens so far); Pi's env, lyricad's own environment, doesn't, and the sandbox's own win.
    let out = "";
    await box().ops().bash.exec("echo $LYRICA_TOKENS_USED $HOME $SECRET_OF_LYRICAD", "/workspace", {
      onData: (d) => { out += d.toString(); }, env: { SECRET_OF_LYRICAD: "x" }, vars: { LYRICA_TOKENS_USED: "3400000", HOME: "/root" },
    });
    expect(out).toBe("3400000 /workspace\n");
    // The sandbox tool prefix is first on the PATH whether or not the host has one (ro-bind-try).
    expect((await sh("echo $PATH")).out.startsWith(nixTools ? `${nixTools}/bin:` : "/opt/lyrica/tools/bin:/usr/local/bin:")).toBe(true);
  });

  it("joins its thread's cgroup before bwrap starts, and a cgroup it can't join ends the run", async () => {
    // A plain file stands in for cgroup.procs: the launcher writes "0" (itself) there, then becomes bwrap.
    mkdirSync(p("cgroup"), { recursive: true });
    writeFileSync(p("cgroup", "cgroup.procs"), "");
    const joined = new Sandbox({ workdir: p("work"), grants: [], network: OFF, self: [], cgroup: p("cgroup") });
    const r = await joined.run(["sh", "-c", "echo ran"]);
    expect({ code: r.code, out: r.stdout.toString() }).toEqual({ code: 0, out: "ran\n" });
    expect(readFileSync(p("cgroup", "cgroup.procs"), "utf8")).toBe("0\n");
    const gone = await new Sandbox({ workdir: p("work"), grants: [], network: OFF, self: [], cgroup: p("no-cgroup") }).run(["sh", "-c", "echo ran"]);
    expect({ code: gone.code, out: gone.stdout.toString() }).toEqual({ code: 125, out: "" });
  });

  it("commits in a fresh clone as the repository's account, without a git config of the agent's own", async () => {
    const git = new Sandbox({ workdir: p("work"), grants: grants(), network: OFF, self: [], credentials: {
      forge: [{ name: "ada/home", account: { kind: "forgejo", host: "forge.lan", account: "ada", token: "forge-token" } }],
      identity: { name: "ada", email: "ada@noreply.forge.lan" },
    } });
    const r = await sh("git init -q fresh && cd fresh && git commit -q --allow-empty -m one && git log -1 --format='%an <%ae> / %cn <%ce>'; cd .. && rm -rf fresh", git);
    expect(r).toEqual({ code: 0, out: "ada <ada@noreply.forge.lan> / ada <ada@noreply.forge.lan>\n" });
  });

  it("puts the gh and tea wrappers first on a run with repositories, and tea's login, with a placeholder, only on that run's own tmpfs", async () => {
    mkdirSync(p("forge-tmp"), { recursive: true });
    // A thread's /tmp lasts between commands: the login must not land there.
    const git = new Sandbox({ workdir: p("work"), grants: grants(), network: OFF, self: [], tmp: p("forge-tmp"),
      credentials: { forge: [{ name: "ada/home", account: { kind: "forgejo", host: "forge.lan", account: "ada", token: "forge-token" } }] } });
    const r = await sh("command -v gh tea; git init -q home && git -C home remote add origin https://forge.lan/ada/home.git && cd home && "
      + "{ s=$(date +%s%N); PATH=/nowhere:$PATH timeout 10 tea >/dev/null 2>&1; echo \"TEA=$? $(( ($(date +%s%N) - s) / 1000000 ))ms\"; grep -q \"token: 'lyrica_\" /run/lyrica/tmp/forge/tea/config.yml && echo HAS-PLACEHOLDER; cat /run/lyrica/tmp/forge/tea/config.yml; }; cd .. && rm -rf home", git);
    expect(r.out).toContain("/run/lyrica/bin/gh\n/run/lyrica/bin/tea\n");
    // tea answers at once, through the relay or not at all: never the wrapper again, wherever a profile put it on PATH.
    expect(r.out).toMatch(/TEA=\d+ \d{1,4}ms\n/);
    expect(r.out).toContain("HAS-PLACEHOLDER");
    // What the agent sees never shows even the placeholder, and the token is nowhere in the run.
    expect(r.out).toContain("token: '[credential hidden]'");
    expect((await sh("env; echo \"$LYRICA_GIT_TOKEN_0\"; cat /run/lyrica/certs/run.pem", git)).out).not.toContain("forge-token");
    expect((await sh("ls /run/lyrica/tmp/forge 2>&1 || true", git)).out).toContain("No such file");
    // (bwrap may leave empty mount points there for grants under the host's /tmp, as this test's are.)
    expect(readdirSync(p("forge-tmp"), { recursive: true, withFileTypes: true }).filter((e) => !e.isDirectory())).toEqual([]);
    expect((await sh("command -v gh || echo NONE")).out).not.toContain("/run/lyrica");
  });

  it("keeps the pool's Nix store between runs, with the tools' Nix registered once and mounted read-only over it", async () => {
    const prefix = p("nix-prefix");
    fakeNixTarball(prefix);
    const tools: NixTools = findNix({ prefix })!;
    mkdirSync(p("nix-store"));
    const nix = new Sandbox({ workdir: p("work"), grants: grants(), network: OFF, self: [], nix: { dir: p("nix-store"), tools } });
    const first = await sh("mkdir -p /nix/store/22222222222222222222222222222222-built && echo out > /nix/store/22222222222222222222222222222222-built/x"
      + " && command -v nix-store && printf '%s\\n' \"$NIX_CONFIG\" | head -1", nix);
    expect(first.out).toBe("/nix/store/00000000000000000000000000000000-nix-9.9/bin/nix-store\nexperimental-features = nix-command flakes\n");
    // Nix stores equal files once and never collects its garbage by itself: another sandbox may use it (nix.ts NIX_CONFIG).
    const config = (await sh("printf '%s\\n' \"$NIX_CONFIG\"", nix)).out;
    expect(config).toContain("auto-optimise-store = true\n");
    expect(config).toContain("min-free = 0\n");
    // Registered once, and its paths rooted, so garbage collection keeps them.
    expect(readFileSync(p("nix-store", "var", "nix", "loaded"), "utf8")).toBe(readFileSync(tools.registration, "utf8"));
    expect(readdirSync(p("nix-store", "var", "nix", "gcroots", "lyrica")).sort()).toEqual(tools.roots.map((r) => r.slice(11)).sort());
    const second = await sh("cat /nix/store/22222222222222222222222222222222-built/x; touch /nix/store/00000000000000000000000000000000-nix-9.9/x 2>&1 || true", nix);
    expect(second.out).toMatch(/^out\n.*Read-only file system/);
    expect(readFileSync(p("nix-store", "var", "nix", "verified"), "utf8")).toBe("verified\n");
    // A collection starts only while no run uses the store, and a run that starts meanwhile ends it and goes on.
    const collector = new Sandbox({ grants: [], network: OFF, self: [], nix: { dir: p("nix-store"), tools, collecting: true } });
    const collect = (script: string) => collectStore(p("nix-store"), async (signal) => { await collector.run(["sh", "-c", script], { signal }); });
    const busy = sh("sleep 1", nix);
    expect(await collect("touch /nix/collected")).toBe(false);
    await busy;
    expect(await collect("touch /nix/collected")).toBe(true);
    const cut = collect("sleep 30; touch /nix/late");
    await new Promise((r) => setTimeout(r, 300));
    expect((await sh("ls /nix", nix)).out).toMatch(/^collected\n/);
    expect(await cut).toBe(false);
    // A new registration (an update) is loaded again; a run without the store has no /nix.
    writeFileSync(tools.registration, "changed\n");
    await sh("true", nix);
    expect(readFileSync(p("nix-store", "var", "nix", "loaded"), "utf8")).toBe("changed\n");
    expect(readFileSync(p("nix-store", REGISTERED), "utf8")).toMatch(/^[0-9a-f]{64}\n$/);
    expect((await sh("ls /nix 2>&1 || true")).out).toContain("No such file");
  });

  it("mounts a browser's profile only into the browser's own run, which has none of the thread's folders", async () => {
    mkdirSync(p("browser-own"), { recursive: true });
    const own = new Sandbox({ grants: [], network: OFF, self: [], browserDir: p("browser-own") });
    const r = await own.run(["sh", "-c", "echo kept > /run/lyrica/browser/cookies && ls /workspace 2>&1 || true"]);
    expect(r.stdout.toString()).toContain("No such file");
    expect(readFileSync(p("browser-own", "cookies"), "utf8")).toBe("kept\n");
    expect((await sh("ls /run/lyrica/browser 2>&1 || true")).out).toContain("No such file");
  });

  it("mounts a project chat's own folder and /shared read-only, leaving /tmp for a command's scratch", async () => {
    mkdirSync(p("chat-shared"), { recursive: true });
    const chat = new Sandbox({ workdir: p("work"), grants: grants(), network: OFF, self: [], shared: p("chat-shared"), readOnly: true });
    const r = await sh("touch /workspace/x 2>&1; touch /shared/x 2>&1; touch /tmp/x && echo TMP-OK", chat);
    expect(r.out).toMatch(/Read-only file system[\s\S]*Read-only file system[\s\S]*TMP-OK/);
  });

  it("mounts a family's shared folder at /shared, read-write, for every thread given it", async () => {
    mkdirSync(p("family"), { recursive: true });
    mkdirSync(p("child-work"), { recursive: true });
    const parent = new Sandbox({ workdir: p("work"), grants: grants(), network: OFF, self: [], shared: p("family") });
    const child = new Sandbox({ workdir: p("child-work"), grants: [], network: OFF, self: [], shared: p("family") });
    await parent.ops().write.writeFile("/shared/page.html", "<h1>pagoda</h1>");
    expect((await child.ops().read.readFile("/shared/page.html")).toString()).toBe("<h1>pagoda</h1>");
    expect((await sh("cd /shared && cat page.html", child)).out).toBe("<h1>pagoda</h1>");
    expect((await sh("ls /shared 2>&1 || true")).out).toContain("No such file");
  });

  it("mounts other family members' folders read-only, writes only its own part of /shared, and keeps a lasting /tmp where given", async () => {
    mkdirSync(p("fam-shared", "web%2Fa"), { recursive: true });
    mkdirSync(p("sibling"), { recursive: true });
    writeFileSync(p("sibling", "notes.md"), "from b");
    mkdirSync(p("chat-tmp"), { recursive: true });
    const a = new Sandbox({ workdir: p("work"), grants: [], network: OFF, self: [], shared: p("fam-shared"), sharedOwn: "web%2Fa",
      family: [{ path: p("sibling"), dest: "/thread-workspaces/web%2Fb" }] });
    expect((await sh("cat /thread-workspaces/web%2Fb/notes.md; touch /thread-workspaces/web%2Fb/x 2>&1; touch /shared/x 2>&1; touch '/shared/web%2Fa/y' && echo OWN-OK", a)).out)
      .toMatch(/^from b[\s\S]*Read-only file system[\s\S]*Read-only file system[\s\S]*OWN-OK/);
    expect(existsSync(p("fam-shared", "web%2Fa", "y"))).toBe(true);
    await expect(a.ops().write.writeFile("/thread-workspaces/web%2Fb/z", "no")).rejects.toThrow("another thread's folder");
    await expect(a.ops().write.writeFile("/shared/z", "no")).rejects.toThrow("you write only in your own /shared/web%2Fa");
    // The top thread keeps the family's shared folder in its own: there too it writes only its own part.
    mkdirSync(p("top", "shared", "web%2Fa"), { recursive: true });
    mkdirSync(p("top", "shared", "web%2Ftop"), { recursive: true });
    const top = new Sandbox({ workdir: p("top"), grants: [], network: OFF, self: [], shared: p("top", "shared"), sharedOwn: "web%2Ftop" });
    expect((await sh("touch '/workspace/shared/web%2Fa/x' 2>&1; touch '/shared/web%2Fa/x' 2>&1; touch '/shared/web%2Ftop/y' && touch /workspace/mine && echo TOP-OK", top)).out)
      .toMatch(/Read-only file system[\s\S]*Read-only file system[\s\S]*TOP-OK/);
    expect(existsSync(p("top", "shared", "web%2Fa", "x"))).toBe(false);
    await expect(top.ops().write.writeFile("/workspace/shared/web%2Fa/z", "no")).rejects.toThrow("you write only in your own /shared/web%2Ftop");
    const chat = new Sandbox({ workdir: p("work"), grants: [], network: OFF, self: [], readOnly: true, tmp: p("chat-tmp") });
    await sh("echo body > /tmp/issue.md", chat);
    expect((await sh("cat /tmp/issue.md", chat)).out).toBe("body\n");
    expect((await chat.ops().read.readFile("/tmp/issue.md")).toString()).toBe("body\n");
    // What must never outlast a run (tea's login, web_fetch's Camoucat) has a tmpfs of the run's own beside it.
    await sh("echo login > /run/lyrica/tmp/x", chat);
    expect((await sh("ls -A /run/lyrica/tmp", chat)).out).toBe("");
    expect(readdirSync(p("chat-tmp"))).toEqual(["issue.md"]);
  });

  it("mounts a thread's clones at /workspace/repos, read-only for a read-only subagent", async () => {
    mkdirSync(p("clones", "lyrica"), { recursive: true });
    writeFileSync(p("clones", "lyrica", "README.md"), "hello\n");
    const clones = (reposReadOnly?: boolean) => new Sandbox({ workdir: p("work"), grants: [], network: OFF, self: [], repos: p("clones"), reposReadOnly });
    expect((await sh("cat repos/lyrica/README.md && echo more >> repos/lyrica/README.md", clones())).code).toBe(0);
    const r = await sh("echo x >> repos/lyrica/README.md; touch repos/new", clones(true));
    expect(r.out).toContain("Read-only file system");
    expect(readFileSync(p("clones", "lyrica", "README.md"), "utf8")).toBe("hello\nmore\n");
    expect(readdirSync(p("clones"))).toEqual(["lyrica"]);
  });

  it("hides lyricad's runtime directory, other users' files and everything else on the host", async () => {
    for (const path of [p("runtime"), p("other-user"), p("outside"), "/home", "/root", "/var", "/etc/shadow"]) {
      const r = await sh(`ls -a ${path}`);
      expect(r.code, path).not.toBe(0);
      expect(r.out).toContain("No such file or directory");
    }
    const top = (await sh("ls /")).out.split("\n");
    expect(top).toContain("workspace");
    for (const d of ["home", "root", "var", "srv", "mnt", "boot"]) expect(top).not.toContain(d);
    // /run holds only the run's own empty tmpfs, never the host's /run.
    expect((await sh("ls -A /run /run/lyrica /run/lyrica/tmp")).out).toBe("/run:\nlyrica\n\n/run/lyrica:\ntmp\n\n/run/lyrica/tmp:\n");
    // Only the read-only libraries and, on a conventional install, the sandbox tools.
    const installed = !nixTools && existsSync("/opt/lyrica/tools");
    expect((await sh("ls -A /opt")).out).toBe(installed ? "libs\nlyrica\n" : "libs\n");
    if (installed) {
      expect((await sh("ls -A /opt/lyrica")).out).toBe("tools\n");
      expect((await sh("test ! -w /opt/lyrica/tools")).code).toBe(0);
    }
    expect((await sh("ls /opt/libs/three/build/three.module.js")).code).toBe(0);
    expect((await sh("touch /opt/libs/three/x")).code).not.toBe(0);
  });

  it("can't see or signal lyricad's process", async () => {
    process.env.LYRICA_TEST_SECRET = "in lyricad's environment";
    const r = await sh(`cat /proc/[0-9]*/cmdline | tr '\\0' ' '; echo; env; kill -0 ${process.pid} && echo AL""IVE`);
    delete process.env.LYRICA_TEST_SECRET;
    // Not /node/: on NixOS the sandbox's own bwrap lists Node's store path among its mounts.
    expect(r.out).not.toContain("vitest");
    expect(r.out).not.toContain(process.execPath);
    expect(r.out).not.toContain("LYRICA_TEST_SECRET");
    expect(r.out).not.toContain("ALIVE");
    expect((await sh("ls /proc | grep -c '^[0-9]'")).out.trim()).toMatch(/^[1-5]$/);
  });

  it("stops a run whose output passes its cap, as web_fetch asks, instead of keeping it all", async () => {
    // A compressed page can inflate far past curl's own size limit (docs/workspace.md, "Web").
    await expect(box().run(["sh", "-c", "head -c 3000000 /dev/zero"], { maxBytes: 1_000_000 })).rejects.toThrow(/^output over 1000000 bytes/);
    const r = await box().run(["sh", "-c", "head -c 500000 /dev/zero"], { maxBytes: 1_000_000 });
    expect(r.stdout.length).toBe(500_000);
  });

  it("isolates project worktrees with unique paths in shared git metadata", async () => {
    const repo = p("project-repo"); mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
    git("init", "-q");
    git("-c", "user.name=Example", "-c", "user.email=example@example.invalid", "commit", "-q", "--allow-empty", "-m", "initial");
    const initial = [{ path: repo, writable: true }];
    const threads = ["part-a", "part-b"].map((id) => {
      const workdir = p(id); mkdirSync(workdir);
      const workdirAlias = `/thread-workspaces/${id}`;
      return { workdir, workdirAlias, grants: initial, network: OFF, self: [] };
    });
    const worktrees: Worktree[][] = [];
    for (const [i, spec] of threads.entries()) {
      const target = new Sandbox(spec);
      const made = await makeWorktrees(target, initial, `part-${i}`, 1, undefined,
        { branch: `lyrica/project/part-${i}`, directory: `${await target.worktreeRoot()}/worktrees` });
      expect(typeof made).not.toBe("string");
      if (typeof made === "string") throw new Error(made);
      worktrees.push(made[0]!);
    }
    const boxes = threads.map((spec, i) => new Sandbox({ ...spec, grants: worktreeGrants(initial, worktrees[i]!, true) }));
    const a = worktrees[0]![0]!; const b = worktrees[1]![0]!;
    await boxes[0]!.ops().write.writeFile(`${a.path}/physics.ts`, "export const speed = 1;\n");
    expect((await sh(`test ! -e ${b.path}/physics.ts`, boxes[1])).code).toBe(0);
    expect((await sh(`echo unsafe > ${repo}/unsafe.ts`, boxes[0])).code).not.toBe(0);
    expect((await sh(`git -C ${a.path} add . && git -c user.name=Example -c user.email=example@example.invalid -C ${a.path} commit -qm physics`, boxes[0])).code).toBe(0);
    expect(git("worktree", "list")).toContain(a.path);
    expect(git("worktree", "list")).toContain(b.path);
    await removeWorktrees(boxes[0]!, worktrees[0]!);
    expect(existsSync(join(threads[0]!.workdir, "worktrees", "project-repo"))).toBe(false);
    expect(git("branch", "--list", a.branch)).toContain(a.branch);
    expect(existsSync(join(threads[1]!.workdir, "worktrees", "project-repo"))).toBe(true);
    await removeWorktrees(boxes[1]!, worktrees[1]!);
  });

  it("reads and edits files offline, in one run per read, whatever the thread's network", async () => {
    // Every bwrap start is counted; pasta can't start at all, so a networked run fails and a file operation must not need one.
    const runs = p("work", "bwrap-runs");
    writeFileSync(p("bwrap-count"), `#!/bin/sh\necho run >> '${runs}'\nexec bwrap "$@"\n`);
    chmodSync(p("bwrap-count"), 0o755);
    const counted = () => (existsSync(runs) ? readFileSync(runs, "utf8").split("\n").filter(Boolean).length : 0);
    const net = new Sandbox({ workdir: p("work"), grants: grants(), network: { ...OFF, internet: true }, self: [], bwrap: p("bwrap-count"), pasta: p("no-pasta"),
      credentials: { forge: [{ name: "ada/home", account: { kind: "forgejo", host: "forge.lan", account: "ada", token: "forge-token" } }] } });
    // As Pi's read calls them: check, type, read.
    writeFileSync(p("rw", "net.txt"), "one\ntwo\n");
    const read = net.ops().read;
    const before = counted();
    await read.access(p("rw", "net.txt"));
    expect(await read.detectImageMimeType(p("rw", "net.txt"))).toBeNull();
    expect((await read.readFile(p("rw", "net.txt"))).toString()).toBe("one\ntwo\n");
    expect(counted() - before).toBe(1);
    // A new call's read is fresh: the bytes were that call's alone.
    writeFileSync(p("rw", "net.txt"), "one\ntwo\nthree\n");
    expect((await net.ops().read.readFile(p("rw", "net.txt"))).toString()).toBe("one\ntwo\nthree\n");
    // As Pi's edit calls them: check and read are one run, then the write.
    const edit = net.ops().edit;
    const start = counted();
    await edit.access(p("rw", "net.txt"));
    await edit.writeFile(p("rw", "net.txt"), (await edit.readFile(p("rw", "net.txt"))).toString().replace("three", "3"));
    expect(counted() - start).toBe(2);
    expect(readFileSync(p("rw", "net.txt"), "utf8")).toBe("one\ntwo\n3\n");
    // The check still says why, and a link out of the grants still reads nothing.
    await expect(net.ops().read.access(p("rw", "missing.txt"))).rejects.toThrow(/no such file yet/);
    await expect(net.ops().read.access(p("rw", "abs-link"))).rejects.toThrow();
    // A command still gets the thread's network, which can't start here.
    await expect(net.ops().bash.exec("true", "/workspace", { onData: () => {} })).rejects.toThrow(/pasta/);
    rmSync(runs, { force: true });
    rmSync(p("rw", "net.txt"));
  });

  it("can't write to a read-only grant", async () => {
    const r = await sh(`echo x > ${p("ro", "song.txt")}; touch ${p("ro", "new")}; rm ${p("ro", "song.txt")}`);
    expect(r.out).toContain("Read-only file system");
    expect(readFileSync(p("ro", "song.txt"), "utf8")).toBe("la la la\n");
    expect(readdirSync(p("ro"))).toEqual(["song.txt"]);
    await expect(box().ops().write.writeFile(p("ro", "song.txt"), "x")).rejects.toThrow(SandboxDenied);
    await expect(box().ops().edit.access(p("ro", "song.txt"))).rejects.toThrow(/read-only/);
  });

  it("can't leave the grants through .., symlinks or absolute paths", async () => {
    const ops = box().ops();
    // Path checks refuse these outright.
    for (const path of [p("rw", "..", "outside", "secret.txt"), "/workspace/../etc/passwd", p("runtime", "self.db"), "/etc/shadow"]) {
      await expect(ops.read.readFile(path), path).rejects.toThrow(SandboxDenied);
    }
    // Symlinks pass the path check, but resolve inside the sandbox, where the target doesn't exist.
    for (const link of ["abs-link", "rel-link"]) {
      await expect(ops.read.readFile(p("rw", link))).rejects.toThrow(/No such file/);
      await expect(ops.write.writeFile(p("rw", link), "overwritten")).rejects.toThrow(/is a symlink/);
    }
    // And commands, which skip the checks, are confined by the mounts alone.
    const r = await sh(`cat ${p("rw", "..", "outside", "secret.txt")} ${p("rw", "abs-link")} rw-link 2>&1; cd ${p("rw")}/../.. && ls`);
    expect(r.out).not.toContain("s3cr3t");
    expect(readFileSync(p("outside", "secret.txt"), "utf8")).toBe("s3cr3t");
    // A symlink the agent makes in the thread's own folder resolves inside the sandbox too.
    await sh(`ln -s ${p("outside")} /workspace/out`);
    await expect(ops.read.readFile("/workspace/out/secret.txt")).rejects.toThrow(/No such file/);
  });

  it("refuses to mount a grant that has been swapped for a symlink", async () => {
    const swap: Grant = { path: p("swap"), writable: true };
    rmSync(p("swap"), { recursive: true });
    symlinkSync(p("outside"), p("swap"));
    await expect(sh("ls", box({}, [swap]))).rejects.toThrow(/O_NOFOLLOW|ELOOP|ENOTDIR|resolves to/);
    // A symlink earlier in the path is caught too: the opened folder isn't where the grant says.
    mkdirSync(p("outside", "sub"));
    symlinkSync(p("outside"), p("via"));
    await expect(sh("ls", box({}, [{ path: p("via", "sub"), writable: true }]))).rejects.toThrow(/resolves to/);
  });

  it("names a granted folder that is gone", async () => {
    await expect(sh("ls", box({}, [{ path: p("gone"), writable: false }]))).rejects.toThrow(/the folder .*gone, which this thread may use, isn't there any more/);
  });

  it("has no network when it's off, and the host's when it's on", async () => {
    const tries = [
      `curl -sS --max-time 3 http://127.0.0.1:${port}/`,
      `curl -sS --max-time 3 http://1.1.1.1/`,
      `exec 3<>/dev/tcp/127.0.0.1/${port} && cat <&3`,
      `exec 3<>/dev/tcp/1.1.1.1/53 && echo REACHED`,
      `python3 -c "import socket; s=socket.socket(socket.AF_INET, socket.SOCK_RAW, socket.IPPROTO_ICMP); s.sendto(b'x', ('1.1.1.1', 0)); print('RE' + 'ACHED')"`,
    ];
    for (const t of tries) {
      if (/^(curl|python3)/.test(t) && !has(t.split(" ")[0]!)) continue;
      const r = await sh(t);
      expect(r.code, t).not.toBe(0);
      expect(r.out, t).not.toMatch(/hello from the host|REACHED/);
    }
    expect((await sh("cat /proc/net/dev | tail -n +3 | cut -d: -f1 | tr -d ' '")).out.trim()).toBe("lo");
  });

  it("with uploads off, has no way out but its relay, which only reads and never reaches this machine", async () => {
    const r = await sh(`cat /etc/resolv.conf; echo "proxy=$HTTPS_PROXY"; test -s /run/lyrica/certs/bundle.pem && echo BUNDLE
      curl -s -o /dev/null -w '%{http_code}\\n' --noproxy '' --proxy "$HTTP_PROXY" http://127.0.0.1:${port}/
      (exec 3<>/dev/tcp/1.1.1.1/53 && echo REACHED) 2>/dev/null; true`, box({ internet: true, uploads: false }));
    expect(r.out).toMatch(/^proxy=http:\/\/lyrica:[^@\s]+@127\.0\.0\.1:\d+$/m);
    expect(r.out).toContain("BUNDLE");
    if (has("curl")) expect(r.out).toMatch(/^403$/m);
    expect(r.out).not.toMatch(/nameserver|REACHED|hello from the host/);
  });

  it("with Mullvad on and no tunnel, has no way out: its relay refuses rather than going direct", async () => {
    const r = await sh(`cat /etc/resolv.conf; echo "proxy=$HTTPS_PROXY"
      curl -s -o /dev/null -w '%{http_code}\\n' --proxy "$HTTP_PROXY" http://1.1.1.1/
      (exec 3<>/dev/tcp/1.1.1.1/53 && echo REACHED) 2>/dev/null; true`, box({ internet: true, mullvad: true }));
    expect(r.out).toMatch(/^proxy=http:\/\/lyrica:[^@\s]+@127\.0\.0\.1:\d+$/m);
    if (has("curl")) expect(r.out).toMatch(/^502$/m);
    expect(r.out).not.toMatch(/nameserver|REACHED|hello from the host/);
  });

  it("writes in place, keeping the owner, when the folder won't take a temp file", async () => {
    mkdirSync(p("rw", "locked"));
    writeFileSync(p("rw", "locked", "f.txt"), "old");
    const inode = statSync(p("rw", "locked", "f.txt")).ino;
    chmodSync(p("rw", "locked"), 0o555);
    try {
      await box().ops().write.writeFile(p("rw", "locked", "f.txt"), "new");
      expect(readFileSync(p("rw", "locked", "f.txt"), "utf8")).toBe("new");
      expect(statSync(p("rw", "locked", "f.txt")).ino).toBe(inode);
    } finally {
      chmodSync(p("rw", "locked"), 0o755);
    }
  });

  it.skipIf(!sudo)("writes in place a file someone else owns, so it keeps its owner", async () => {
    const file = p("rw", "theirs.txt");
    writeFileSync(file, "old", { mode: 0o666 });
    chmodSync(file, 0o666);
    execFileSync("sudo", ["-n", "chown", "0:0", file]);
    await box().ops().write.writeFile(file, "new");
    expect(readFileSync(file, "utf8")).toBe("new");
    expect(statSync(file).uid).toBe(0);
    expect(readdirSync(p("rw")).filter((f) => f.startsWith(".theirs.txt."))).toEqual([]);
  });

  it("writes atomically: parallel reads see the old file or the new one, never a partial one", async () => {
    const ops = box().ops();
    const file = p("rw", "big.txt");
    const versions = ["a", "b", "c", "d"].map((c) => c.repeat(4 * 1024 * 1024));
    writeFileSync(file, versions[0]!);
    chmodSync(file, 0o640);
    const writes = versions.slice(1).map((v) => ops.write.writeFile(file, v));
    const reads = Array.from({ length: 24 }, () => ops.read.readFile(file).then((b) => b.toString()));
    const seen = await Promise.all(reads);
    await Promise.all(writes);
    for (const text of seen) expect(versions.includes(text), `read ${text.length} bytes starting ${JSON.stringify(text.slice(0, 1))}`).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o640);
    expect(readdirSync(p("rw")).filter((f) => f.startsWith(".big.txt."))).toEqual([]);
    await ops.write.writeFile(p("rw", "new.txt"), "fresh");
    expect(statSync(p("rw", "new.txt")).mode & 0o777).toBe(0o666 & ~process.umask());
  });

  it("keeps long output under Pi's limits, so Pi writes no temp file", async () => {
    const r = await sh("seq 1 200000");
    expect(Buffer.byteLength(r.out)).toBeLessThan(50 * 1024);
    expect(r.out.split("\n").length).toBeLessThan(2000);
    expect(r.out).toContain("bytes of output left out");
    expect(r.out.trimEnd().endsWith("200000")).toBe(true);
  });
});

// On NixOS (the CI nix job sets these): only the closure is in /nix/store.
const nixTools = process.env.LYRICA_SANDBOX_TOOLS;
describe.skipIf(!sandboxRunnable)("the Files panel", () => {
  const notes: [string, string[]][] = [];
  const origins: [string, ...string[]][] = [];
  const files = () => new ThreadFiles(box(), grants(), (kind, names) => notes.push([kind, names]), undefined, {
    added: (ps) => origins.push(["added", ...ps]), moved: (from, to) => origins.push(["moved", from, to]), removed: (ps) => origins.push(["removed", ...ps]),
  });

  it("lists one folder at a time, folders first, and searches names under a root", async () => {
    mkdirSync(p("work", "notes"), { recursive: true });
    writeFileSync(p("work", "notes", "plan.md"), "# plan");
    writeFileSync(p("work", "zebra.txt"), "z");
    mkdirSync(p("work", ".lyrica", "thumbs"), { recursive: true });
    const f = files();
    expect(f.roots()).toEqual([{ path: "/workspace", writable: true, kind: "thread" }, { path: p("rw"), writable: true, kind: "grant" }, { path: p("ro"), writable: false, kind: "grant" }]);
    const top = await f.list("/workspace");
    expect(top.more).toBe(false);
    expect(top.entries.map((e) => [e.name, e.kind])).toEqual(expect.arrayContaining([["notes", "folder"], ["zebra.txt", "file"]]));
    expect(top.entries[0]!.kind).toBe("folder");
    expect(top.entries.map((e) => e.name)).not.toContain(".lyrica");
    expect(top.entries.find((e) => e.name === "zebra.txt")).toMatchObject({ path: "/workspace/zebra.txt", size: 1 });
    expect((await f.list(p("ro"))).entries.map((e) => e.name)).toEqual(["song.txt"]);
    const hits = await f.search("/workspace", "PLA");
    expect(hits.entries.map((e) => e.path)).toEqual(["/workspace/notes/plan.md"]);
    // A wildcard fits the whole name; /…/ is a regular expression (RE2); case ignored either way.
    expect((await f.search("/workspace", "*.TXT")).entries.map((e) => e.path)).toEqual(["/workspace/zebra.txt"]);
    expect((await f.search("/workspace", "plan.*")).entries.map((e) => e.path)).toEqual(["/workspace/notes/plan.md"]);
    expect((await f.search("/workspace", "zebr?.txt")).entries.map((e) => e.path)).toEqual(["/workspace/zebra.txt"]);
    expect((await f.search("/workspace", "/^(PLAN|zebra)\\./")).entries.map((e) => e.path).sort()).toEqual(["/workspace/notes/plan.md", "/workspace/zebra.txt"]);
    await expect(f.search("/workspace", "/(?<=x)y/")).rejects.toThrow(/lookaround/);
    await expect(f.list("/etc")).rejects.toThrow(FilesRefused);
    await expect(f.list(p("rw", "..", "outside"))).rejects.toThrow(FilesRefused);
  });

  it("reports folder contents in bytes without counting links or the panel's thumbnails", async () => {
    mkdirSync(p("work", "sizes", "notes", "nested"), { recursive: true });
    mkdirSync(p("work", "sizes", "notes", ".lyrica"));
    mkdirSync(p("work", "sizes", "empty"));
    writeFileSync(p("work", "sizes", "notes", "one.md"), "abc");
    writeFileSync(p("work", "sizes", "notes", "nested", "two\tlines\n.txt"), "hello");
    writeFileSync(p("work", "sizes", "notes", ".lyrica", "cache"), "not shown");
    symlinkSync("nested", p("work", "sizes", "notes", "alias"));
    const f = files();
    expect((await f.list("/workspace/sizes", true)).entries.map((e) => [e.name, e.contentsSize])).toEqual([["empty", 0], ["notes", 8]]);
    expect((await f.list("/workspace/sizes")).entries.every((e) => e.contentsSize === undefined)).toBe(true);
  });

  it("shows sizes for a large checkout and its small sibling without guessing an unreadable folder's size", async () => {
    const workspace = p("work", "size-budget");
    const shared = p("size-shared");
    for (const dir of [workspace, shared]) {
      mkdirSync(join(dir, "notes"), { recursive: true });
      writeFileSync(join(dir, "notes", "one.txt"), "hello");
    }
    mkdirSync(join(workspace, "checkout"));
    for (let i = 0; i < 30_000; i++) writeFileSync(join(workspace, "checkout", `${i}`), "x");
    const locked = join(workspace, "locked");
    mkdirSync(locked);
    writeFileSync(join(locked, "one.txt"), "not readable now");
    chmodSync(locked, 0o000);
    try {
      const f = new ThreadFiles(new Sandbox({ workdir: p("work"), shared, grants: [], network: OFF }), [], undefined, undefined, undefined, true);
      expect((await f.list("/workspace/size-budget", true)).entries.map((e) => [e.name, e.contentsSize]))
        .toEqual([["checkout", 30_000], ["locked", undefined], ["notes", 5]]);
      expect((await f.list("/shared", true)).entries.map((e) => [e.name, e.contentsSize])).toEqual([["notes", 5]]);
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  it("keeps a large folder's count between listings and counts a small one again", async () => {
    const work = p("work", "size-keep");
    mkdirSync(join(work, "big"), { recursive: true });
    mkdirSync(join(work, "small"));
    for (let i = 0; i < 10_000; i++) writeFileSync(join(work, "big", `${i}`), "x");
    writeFileSync(join(work, "small", "a"), "ab");
    // The counts Workspace.files keeps for the thread between the panel's requests.
    const counts = new Map();
    const sizes = async () => (await new ThreadFiles(box(), [], undefined, undefined, undefined, false, [], counts).list("/workspace/size-keep", true))
      .entries.map((e) => [e.name, e.contentsSize]);
    expect(await sizes()).toEqual([["big", 10_000], ["small", 2]]);
    writeFileSync(join(work, "big", "more"), "xyz");
    writeFileSync(join(work, "small", "b"), "c");
    expect(await sizes()).toEqual([["big", 10_000], ["small", 3]]);
  });

  it("serves a file by its bytes, and follows no symlink out", async () => {
    const f = files();
    const { stream, size, type } = await f.read(p("ro", "song.txt"));
    const chunks: Buffer[] = [];
    for await (const c of stream as AsyncIterable<Buffer>) chunks.push(c);
    expect([Buffer.concat(chunks).toString(), size, type]).toEqual(["la la la\n", 9, "text/plain; charset=utf-8"]);
    await expect(f.read(p("rw", "abs-link"))).rejects.toThrow();
    await expect(f.read(p("outside", "secret.txt"))).rejects.toThrow(FilesRefused);
    await expect(f.read("/workspace/notes")).rejects.toThrow(/not a file/);
  });

  it("uploads under a free name, makes folders, renames and deletes, and refuses a read-only grant, the roots and escapes", async () => {
    notes.length = 0;
    origins.length = 0;
    const f = files();
    expect(await f.upload("/workspace/notes", "../../etc/x.txt", Buffer.from("one"))).toBe("/workspace/notes/x.txt");
    expect(await f.upload("/workspace/notes", "x.txt", Buffer.from("two"))).toBe("/workspace/notes/x-2.txt");
    expect(readFileSync(p("work", "notes", "x-2.txt"), "utf8")).toBe("two");
    await f.mkdir("/workspace/pout");
    await f.rename("/workspace/notes/x-2.txt", "/workspace/pout/y.txt");
    expect(readFileSync(p("work", "pout", "y.txt"), "utf8")).toBe("two");
    await expect(f.rename("/workspace/notes/x.txt", "/workspace/pout/y.txt")).rejects.toThrow(/already there/);
    await f.remove(["/workspace/pout", "/workspace/notes/x.txt"]);
    expect(readdirSync(p("work"))).not.toContain("pout");
    expect(readdirSync(p("work", "notes"))).toEqual(["plan.md"]);
    expect(notes).toEqual([
      ["added", ["/workspace/notes/x.txt"]], ["added", ["/workspace/notes/x-2.txt"]], ["added", ["/workspace/pout"]],
      ["renamed", ["/workspace/notes/x-2.txt", "/workspace/pout/y.txt"]], ["removed", ["/workspace/pout", "/workspace/notes/x.txt"]],
    ]);
    // The record of which thread wrote a file hears of uploads, the rename and the delete, never of a new folder.
    expect(origins).toEqual([
      ["added", "/workspace/notes/x.txt"], ["added", "/workspace/notes/x-2.txt"], ["moved", "/workspace/notes/x-2.txt", "/workspace/pout/y.txt"],
      ["removed", "/workspace/pout", "/workspace/notes/x.txt"],
    ]);
    for (const call of [
      () => f.upload(p("ro"), "new.txt", Buffer.from("x")), () => f.mkdir(p("ro", "d")), () => f.rename(p("ro", "song.txt"), p("ro", "hymn.txt")),
      () => f.remove([p("ro", "song.txt")]), () => f.remove(["/workspace"]), () => f.rename(p("rw"), p("rw", "..", "moved")),
      () => f.upload("/workspace/../etc", "x", Buffer.from("x")), () => f.remove([p("outside", "secret.txt")]), () => f.mkdir("/workspace/.lyrica"),
    ]) await expect(call()).rejects.toThrow(FilesRefused);
    expect(readdirSync(p("ro"))).toEqual(["song.txt"]);
    expect(readFileSync(p("outside", "secret.txt"), "utf8")).toBe("s3cr3t");
  });

  it("keeps a name with a tab or a newline whole, in a listing and in a zip", async () => {
    const f = files();
    mkdirSync(p("work", "odd"));
    writeFileSync(p("work", "odd", "a\tb.txt"), "tab");
    writeFileSync(p("work", "odd", "c\nd.txt"), "newline");
    const { entries } = await f.list("/workspace/odd");
    expect(entries.map((e) => [e.name, e.size])).toEqual([["a\tb.txt", 3], ["c\nd.txt", 7]]);
    expect((await f.search("/workspace", "b.txt")).entries.map((e) => e.path)).toEqual(["/workspace/odd/a\tb.txt"]);
    const chunks: Buffer[] = [];
    for await (const c of (await f.zip(["/workspace/odd"])).stream) chunks.push(c as Buffer);
    const zip = Buffer.concat(chunks).toString("latin1");
    expect(zip).toContain("odd/a\tb.txttab");
    expect(zip).toContain("odd/c\nd.txtnewline");
    await f.remove(["/workspace/odd"]);
  });

  it("zips a file whose name isn't UTF-8 with its folder, and says one can't be deleted by name", async () => {
    const f = files();
    mkdirSync(p("work", "old"));
    const raw = Buffer.concat([Buffer.from(p("work", "old") + "/"), Buffer.from("caf\xe9.txt", "latin1")]);
    writeFileSync(raw, "latin");
    writeFileSync(p("work", "old", "é.txt"), "utf8");
    const listed = (await f.list("/workspace/old")).entries.map((e) => e.path);
    expect(listed).toContain("/workspace/old/caf\ufffd.txt");
    const chunks: Buffer[] = [];
    for await (const c of (await f.zip(["/workspace/old"])).stream) chunks.push(c as Buffer);
    const zip = Buffer.concat(chunks).toString("utf8");
    expect(zip).toContain("old/café.txtlatin");
    expect(zip).toContain("old/é.txtutf8");
    await expect(f.remove(listed)).rejects.toThrow(/^Nothing was deleted\. caf\ufffd\.txt: this name is in an old text encoding/);
    expect(existsSync(raw) && existsSync(p("work", "old", "é.txt"))).toBe(true);
    await f.remove(["/workspace/old"]);
    expect(existsSync(p("work", "old"))).toBe(false);
  });

  it("says a missing file isn't there with the code that makes Pi try a Mac's other spellings", async () => {
    const ops = box().ops();
    await expect(ops.read.access("/workspace/no.txt")).rejects.toMatchObject({ code: "ENOENT", message: "no such file yet: /workspace/no.txt" });
    await expect(ops.edit.access("/workspace/no.txt")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("zips files and folders as it streams, with nothing written to disk", async () => {
    const f = files();
    const before = readdirSync(p("work"));
    const chunks: Buffer[] = [];
    for await (const c of (await f.zip(["/workspace/notes", p("ro", "song.txt")])).stream) chunks.push(c as Buffer);
    const zip = Buffer.concat(chunks);
    expect(readdirSync(p("work"))).toEqual(before);
    const names = [...zip.toString("latin1").matchAll(/PK\x01\x02[\s\S]{42}([^\x00]+?)(?=PK)/g)].map((m) => m[1]);
    expect(names).toEqual(["notes/plan.md", "song.txt"]);
    // Two chosen files with one name keep their folders, so neither overwrites the other when unpacked.
    for (const d of ["x", "y"]) { mkdirSync(p("work", "runs", d), { recursive: true }); writeFileSync(p("work", "runs", d, "out.txt"), d); }
    const same: Buffer[] = [], inside: Buffer[] = [];
    // One inside a chosen folder comes once, with the folder.
    for await (const c of (await f.zip(["/workspace/runs", "/workspace/runs/x/out.txt"])).stream) inside.push(c as Buffer);
    expect(Buffer.concat(inside).toString("latin1").match(/PK\x01\x02/g)).toHaveLength(2);
    for await (const c of (await f.zip(["/workspace/runs/x/out.txt", "/workspace/runs/y/out.txt"])).stream) same.push(c as Buffer);
    expect([...Buffer.concat(same).toString("latin1").matchAll(/PK\x01\x02[\s\S]{42}([^\x00]+?)(?=PK)/g)].map((m) => m[1])).toEqual(["x/out.txt", "y/out.txt"]);
    await f.remove(["/workspace/runs"]);
    await expect(f.zip([p("outside")])).rejects.toThrow(FilesRefused);
  });
});

describe.skipIf(!sandboxRunnable || !nixTools)("the sandbox with the NixOS tools", () => {
  it("sees only the closure's store paths, never the rest of the store", async () => {
    const closure = readFileSync(process.env.LYRICA_SANDBOX_CLOSURE!, "utf8").split("\n").filter(Boolean);
    // Into a file: the listing is longer than the output a command may show.
    expect((await sh("ls /nix/store > /workspace/store.txt")).code).toBe(0);
    expect(readFileSync(p("work", "store.txt"), "utf8").split("\n").filter(Boolean).sort()).toEqual(closure.map((c) => c.slice("/nix/store/".length)).sort());
    // The closure file's own store path isn't in the closure.
    const own = process.env.LYRICA_SANDBOX_CLOSURE!.split("/").slice(0, 4).join("/");
    expect((await sh(`ls ${own}`)).code).not.toBe(0);
    expect((await sh("ls /usr/bin/bash")).code).toBe(0);
  });

  it("starts over a pool's Nix store that already holds its closure's store paths", async () => {
    const closure = readFileSync(process.env.LYRICA_SANDBOX_CLOSURE!, "utf8").split("\n").filter(Boolean);
    // No store path in the tools closure is a symlink: a pool build can already
    // hold the same store path, and bubblewrap refuses to mount onto a symlink
    // destination.
    expect(closure.filter((c) => lstatSync(c).isSymbolicLink())).toEqual([]);
    const dir = p("pool-store");
    mkdirSync(join(dir, "store"), { recursive: true });
    // The pool's Nix store holds store paths a nix build in the pool realized;
    // the closure is mounted over them read-only, and the sandbox has to start.
    for (const c of closure) {
      const dest = join(dir, "store", c.slice("/nix/store/".length));
      if (statSync(c).isDirectory()) mkdirSync(dest);
      else writeFileSync(dest, readFileSync(c));
    }
    const tools = findNix({ tools: nixTools!, closure: process.env.LYRICA_SANDBOX_CLOSURE!, paths: closure, prefix: p("prefix") })!;
    const sandbox = new Sandbox({ workdir: p("work"), grants: grants(), network: OFF, self: [], nix: { dir, tools, seeding: true } });
    // Into a file: the listing is longer than the output a command may show.
    const r = await sh("ls /nix/store > /workspace/store.txt", sandbox);
    if (r.code !== 0) throw new Error(`the sandbox didn't start: ${r.out.trim()}`);
    expect(readFileSync(p("work", "store.txt"), "utf8").split("\n").filter(Boolean).sort()).toEqual(closure.map((c) => c.slice("/nix/store/".length)).sort());
  });

  it("has the Rust toolchain, CMake, clang with libclang and pkg-config", async () => {
    const r = await sh(`set -e
      for c in rustc cargo rustfmt cargo-clippy cmake clang clang++ pkg-config; do command -v "$c" >/dev/null; done
      rustfmt --version >/dev/null
      cargo clippy --version >/dev/null
      mkdir -p /tmp/build-tools/rust/src /tmp/build-tools/cpp/src && cd /tmp/build-tools
      printf '%s\\n' '[package]' 'name = "demo"' 'version = "0.1.0"' 'edition = "2021"' > rust/Cargo.toml
      printf '%s\\n' 'fn main() { println!("rust-ok"); }' > rust/src/main.rs
      (cd rust && CARGO_HOME=/tmp/build-tools/cargo-home cargo build --offline --quiet && ./target/debug/demo)
      printf '%s\\n' 'cmake_minimum_required(VERSION 3.16)' 'project(demo CXX)' 'add_executable(demo src/main.cpp)' > cpp/CMakeLists.txt
      printf '%s\\n' '#include <iostream>' 'int main() { std::cout << "clang-ok\\n"; }' > cpp/src/main.cpp
      (cd cpp && cmake -S . -B build -DCMAKE_CXX_COMPILER=clang++ >/dev/null && cmake --build build >/dev/null && ./build/demo)
      printf '%s\\n' '#include <clang-c/Index.h>' 'int main() { CXIndex i = clang_createIndex(0, 1); if (!i) return 1; clang_disposeIndex(i); return 0; }' > clang-api.c
      clang -o clang-api clang-api.c -lclang && ./clang-api
      python3 -c 'import ctypes; lib = ctypes.CDLL("/usr/lib/libclang.so"); assert hasattr(lib, "clang_getClangVersion"); print("libclang-ok")'
      pkg-config --exists python3 && echo pkg-config-ok
      printf 'LIBCLANG_PATH=%s\\nPKG_CONFIG_PATH=%s\\n' "$LIBCLANG_PATH" "$PKG_CONFIG_PATH"`);
    expect(r.code).toBe(0);
    expect(r.out).toContain("rust-ok");
    expect(r.out).toContain("clang-ok");
    expect(r.out).toContain("libclang-ok");
    expect(r.out).toContain("pkg-config-ok");
    expect(r.out).toContain("LIBCLANG_PATH=/usr/lib");
    expect(r.out).toContain("PKG_CONFIG_PATH=/usr/lib/pkgconfig:/usr/share/pkgconfig");
  });

  // A program built for an ordinary distribution with its C++ runtime, as tools
  // ship them (7-Zip's 7zz in an npm or NuGet package): built here with the
  // host's own compiler, where the host has one and the usual loader.
  const loader = process.arch === "arm64" ? "/lib/ld-linux-aarch64.so.1" : "/lib64/ld-linux-x86-64.so.2";
  const gxx = existsSync("/usr/bin/g++") && existsSync(loader);
  it.skipIf(!gxx)("runs an unpatched program through the usual ELF loader, with the common libraries", async () => {
    writeFileSync(p("fhs.cc"), '#include <iostream>\n#include <string>\nint main() { std::cout << std::string("ran") << std::endl; }\n');
    execFileSync("/usr/bin/g++", ["-o", p("work", "fhs-run"), p("fhs.cc")]);
    expect(readFileSync(p("work", "fhs-run")).includes(loader)).toBe(true);
    expect(await sh("/workspace/fhs-run")).toMatchObject({ code: 0, out: "ran\n" });
  });

  it("refuses tools outside /nix/store", async () => {
    process.env.LYRICA_SANDBOX_TOOLS = "/usr";
    try {
      await expect(sh("true")).rejects.toThrow(SandboxDenied);
    } finally {
      process.env.LYRICA_SANDBOX_TOOLS = nixTools;
    }
  });
});

describe.skipIf(!sandboxRunnable)("the browsers in the sandbox", () => {
  it("runs the browse tool's driver, which reads a page and clicks on it with internet off", async () => {
    mkdirSync(p("browser-run"), { recursive: true });
    const box = new Sandbox({ grants: [], network: OFF, self: [], browserDir: p("browser-run") });
    const browser = new Browser(() => box.start(browseArgv(), "/"));
    try {
      const page = await browser.act("1", { action: "open", url: "data:text/html,<title>T</title><button onclick=\"this.textContent='Done'\">Go</button>" });
      expect(page.text).toMatch(/\[1\] button "Go"/);
      expect((await browser.act("2", { action: "click", ref: 1 })).text).toMatch(/\[1\] button "Done"/);
    } finally {
      await browser.close();
    }
    // The profile is the mounted folder's, so a login outlasts the run.
    expect(readdirSync(p("browser-run")).length).toBeGreaterThan(0);
  }, 120_000);

  it("renders a page to PNG with internet off", async () => {
    writeFileSync(p("work", "page.html"), "<p style='font: 32px sans-serif'>Hello</p>");
    const r = await sh(`"$CHROME_PATH" --headless --no-sandbox --disable-gpu --window-size=320,200 --screenshot=/workspace/page.png file:///workspace/page.html`);
    expect(r.code).toBe(0);
    expect(readFileSync(p("work", "page.png")).subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  });
});

describe.skipIf(!homeRunnable)("the home workspace", () => {
  it("is encrypted on disk and readable only while mounted", async () => {
    const keyring = await freshKeyring();
    const users = new Users(keyring);
    const ada = await users.createUser("ada", "pw", profile("Ada"), { admin: true });
    await users.authenticate("ada", "pw");
    const workspace = new Workspace(keyring, users, { excludePorts: [], threadTmp: "home" });
    const thread = { userId: ada.id, pool: "general" as const, threadId: "t1" };
    try {
      await workspace.mountHome(ada.id);
      expect(await workspace.saveUpload(thread, "letter.txt", Buffer.from("Dear Ada, a secret plan"))).toBe("/workspace/uploads/letter.txt");
      // An image upload gets a random name, so pasted screenshots (all "image.png") never collide (docs/workspace.md, "The home workspace and uploads").
      expect(await workspace.saveUpload(thread, "image.png", Buffer.from("not really a png"))).toMatch(/^\/workspace\/uploads\/[0-9a-f]{12}\.png$/);
      const ops = workspace.targetFor(thread).ops();
      expect((await ops.read.readFile("/workspace/uploads/letter.txt")).toString()).toBe("Dear Ada, a secret plan");
      // A download the browser saved in its profile moves into downloads/, under the site's name, never overwriting.
      mkdirSync(join(workspace.browserDir(thread), "downloads"));
      for (const id of ["d1", "d2"]) writeFileSync(join(workspace.browserDir(thread), "downloads", id), `secret report ${id}`);
      expect(await workspace.saveDownload(thread, "d1", "report.pdf")).toBe("/workspace/downloads/report.pdf");
      expect(await workspace.saveDownload(thread, "d2", "report.pdf")).toBe("/workspace/downloads/report-2.pdf");
      expect((await ops.read.readFile("/workspace/downloads/report-2.pdf")).toString()).toBe("secret report d2");
      expect(readdirSync(join(workspace.browserDir(thread), "downloads"))).toEqual([]);
      await expect(workspace.saveDownload(thread, "../x", "x")).rejects.toThrow("malformed");
      // A thread file for a page's file field is copied into the browser's profile, at a path its run sees.
      const staged = await workspace.stageAttachment(thread, "~/uploads/letter.txt");
      expect(staged).toMatch(/^\/run\/lyrica\/browser\/attach\/[0-9a-f]{12}\/letter\.txt$/);
      expect(readFileSync(join(workspace.browserDir(thread), staged.slice("/run/lyrica/browser/".length)), "utf8")).toBe("Dear Ada, a secret plan");

      const cipher = join(users.userDir(ada.id), "home.crypt");
      const all = execFileSync("sh", ["-c", `find ${cipher} -type f -exec cat {} +; find ${cipher}`]).toString("latin1");
      expect(all).not.toContain("secret plan");
      expect(all).not.toContain("letter");
      expect(all).not.toContain("uploads");
    } finally {
      await workspace.unmountHome(ada.id);
    }
    expect(readdirSync(workspace.homeDir(ada.id))).toEqual([]);
    expect(() => workspace.targetFor(thread)).toThrow(/not mounted/);

    // Mounting again with the same key brings the files back.
    await workspace.mountHome(ada.id);
    try {
      expect((await workspace.targetFor(thread).ops().read.readFile("/workspace/uploads/letter.txt")).toString()).toContain("secret plan");
    } finally {
      await workspace.unmountHome(ada.id);
    }
  });
});

describe.skipIf(!homeRunnable)("a thread's lasting /tmp", () => {
  it("lasts between commands until its work ends, and is refused loudly without lyricad's tmpfs", async () => {
    const keyring = await freshKeyring();
    const users = new Users(keyring);
    const ada = await users.createUser("ada", "pw", profile("Ada"), { admin: true });
    await users.authenticate("ada", "pw");
    const thread = { userId: ada.id, pool: "general" as const, threadId: "t1" };
    // Tests keep it in the encrypted home ("home"); lyricad gives the unit's tmpfs.
    const workspace = new Workspace(keyring, users, { excludePorts: [], threadTmp: "home" });
    try {
      await workspace.mountHome(ada.id);
      expect((await sh("echo draft > /tmp/notes.md", workspace.targetFor(thread) as Sandbox)).code).toBe(0);
      expect((await sh("cat /tmp/notes.md", workspace.targetFor(thread) as Sandbox)).out).toBe("draft\n");
      // Its work ended: emptied.
      expect(await workspace.emptyTmp(thread)).toBe(true);
      expect((await sh("ls -A /tmp", workspace.targetFor(thread) as Sandbox)).out).toBe("");
    } finally {
      await workspace.unmountHome(ada.id);
    }
    // A folder that isn't a tmpfs (an older unit) refuses the thread's commands, naming the fix; nothing goes to disk.
    const notTmpfs = mkdtempSync(join(tmpdir(), "lyrica-thread-tmp-"));
    const plain = new Workspace(keyring, users, { excludePorts: [], threadTmp: notTmpfs });
    try {
      await plain.mountHome(ada.id);
      expect(() => plain.targetFor(thread)).toThrow(/needs lyricad's tmpfs.*install\.sh/);
      // Lock empties the user's part of it, so nothing of theirs stays readable in memory.
      mkdirSync(join(notTmpfs, encodeURIComponent(ada.id), "t1"), { recursive: true });
      writeFileSync(join(notTmpfs, encodeURIComponent(ada.id), "t1", "notes.md"), "draft");
    } finally {
      await plain.unmountHome(ada.id);
    }
    expect(readdirSync(notTmpfs)).toEqual([]);
    rmSync(notTmpfs, { recursive: true, force: true });
  });
});

describe.skipIf(!homeRunnable)("a project chat's uploads", () => {
  it("land in its shared folder, which its threads read at /shared", async () => {
    const keyring = await freshKeyring();
    const users = new Users(keyring);
    const ada = await users.createUser("ada", "pw", profile("Ada"), { admin: true });
    await users.authenticate("ada", "pw");
    const workspace = new Workspace(keyring, users, { excludePorts: [], threadTmp: "home" });
    const chat = { userId: ada.id, pool: "general" as const, threadId: "p1", coordinates: true };
    try {
      await workspace.mountHome(ada.id);
      workspace.settings(ada.id).inheritSettings("p1", "c1", "general");
      const path = await workspace.saveUpload(chat, "mockup.txt", Buffer.from("a header and three cards"));
      expect(path).toBe("/workspace/shared/uploads/mockup.txt");
      expect((await workspace.targetFor(chat).ops().read.readFile(path)).toString()).toBe("a header and three cards");
      const code = workspace.targetFor({ userId: ada.id, pool: "general", threadId: "c1" }).ops();
      expect((await code.read.readFile("/shared/uploads/mockup.txt")).toString()).toBe("a header and three cards");
      // A file not there yet says so, not that it can't be read.
      await expect(code.read.access!("/shared/build-notes.md")).rejects.toThrow("no such file yet: /shared/build-notes.md");
      // A code thread, in a folder of its own, has /shared as a root of its own in its Files panel; the chat and a
      // thread working in the chat's folder see it there, as shared/.
      workspace.settings(ada.id).inheritSettings("p1", "c2", "general");
      workspace.settings(ada.id).setThreadWork("c2", { worktrees: [] });
      const files = workspace.files({ userId: ada.id, pool: "general", threadId: "c2" });
      expect(files.roots().map((r) => `${r.path} ${r.kind}`)).toEqual(["/workspace thread", "/shared shared"]);
      expect((await files.list("/shared/uploads")).entries.map((e) => e.name)).toEqual(["mockup.txt"]);
      expect(workspace.files(chat).roots().map((r) => r.path)).toEqual(["/workspace"]);
      expect(workspace.files({ userId: ada.id, pool: "general", threadId: "c1" }).roots().map((r) => r.path)).toEqual(["/workspace"]);
      // A link to a /shared file in the chat's reply still opens: its panel reaches /shared as the agent's tools do.
      expect((await workspace.files(chat).list("/shared/uploads")).entries.map((e) => e.path)).toEqual(["/shared/uploads/mockup.txt"]);
    } finally {
      await workspace.unmountHome(ada.id);
    }
  });

  it("and a report a thread writes opens from a link in the chat, in /shared or in that thread's folder", async () => {
    const keyring = await freshKeyring();
    const users = new Users(keyring);
    const ada = await users.createUser("ada", "pw", profile("Ada"), { admin: true });
    await users.authenticate("ada", "pw");
    const workspace = new Workspace(keyring, users, { excludePorts: [], threadTmp: "home", onlyIn: () => () => true });
    const chat = { userId: ada.id, pool: "general" as const, threadId: "p1", coordinates: true };
    try {
      await workspace.mountHome(ada.id);
      // A code thread has a folder of its own, which the chat reads at /thread-workspaces/c2.
      workspace.settings(ada.id).inheritSettings("p1", "c2", "general");
      workspace.settings(ada.id).setThreadWork("c2", { worktrees: [] });
      const writer = workspace.targetFor({ userId: ada.id, pool: "general", threadId: "c2" }).ops();
      await writer.write.writeFile("/shared/c2/report.md", Buffer.from("# Findings"));
      await writer.write.writeFile("/workspace/report.md", Buffer.from("# Draft"));
      const files = workspace.files(chat);
      expect((await files.list("/shared/c2")).entries.map((e) => e.path)).toEqual(["/shared/c2/report.md"]);
      expect((await files.list("/thread-workspaces/c2")).entries.map((e) => e.path)).toContain("/thread-workspaces/c2/report.md");
      // The panel still reads the project mount; a user's edit runs in the owning thread.
      await expect(files.rename("/thread-workspaces/c2/report.md", "/thread-workspaces/c2/draft.md")).rejects.toThrow(/another thread's folder/);
      const ownFiles = workspace.files({ userId: ada.id, pool: "general", threadId: "c2" });
      await ownFiles.rename("/workspace/report.md", "/workspace/draft.md");
      expect((await files.list("/thread-workspaces/c2")).entries.map((e) => e.name)).toContain("draft.md");
      await ownFiles.remove(["/workspace/draft.md"]);
      expect((await files.list("/thread-workspaces/c2")).entries.map((e) => e.name)).not.toContain("draft.md");
    } finally {
      await workspace.unmountHome(ada.id);
    }
  });

  it("and its Files panel has each of its threads' folders as a read-only root, the thread's own panel none", async () => {
    const keyring = await freshKeyring();
    const users = new Users(keyring);
    const ada = await users.createUser("ada", "pw", profile("Ada"), { admin: true });
    await users.authenticate("ada", "pw");
    const workspace = new Workspace(keyring, users, { excludePorts: [], threadTmp: "home", onlyIn: () => () => true });
    const chat = { userId: ada.id, pool: "general" as const, threadId: "p1", coordinates: true };
    try {
      await workspace.mountHome(ada.id);
      const settings = workspace.settings(ada.id);
      for (const id of ["c1", "c2"]) { settings.inheritSettings("p1", id, "general"); settings.setThreadWork(id, { worktrees: [] }); }
      await workspace.targetFor({ userId: ada.id, pool: "general", threadId: "c1" }).ops().write.writeFile("/workspace/notes.md", Buffer.from("# Notes"));
      workspace.targetFor({ userId: ada.id, pool: "general", threadId: "c2" });
      const roots = workspace.files(chat).roots().map((r) => `${r.path} ${r.kind} ${r.writable ? "rw" : "ro"} ${r.threadId ?? ""}`.trim());
      expect(roots.sort()).toEqual(["/thread-workspaces/c1 member ro c1", "/thread-workspaces/c2 member ro c2", "/workspace thread rw"]);
      expect((await workspace.files(chat).search("/thread-workspaces/c1", "notes")).entries.map((e) => e.path)).toEqual(["/thread-workspaces/c1/notes.md"]);
      // A thread's own panel keeps its folder and /shared: the others' folders are reached by a link, not listed.
      expect(workspace.files({ userId: ada.id, pool: "general", threadId: "c1" }).roots().map((r) => r.kind)).toEqual(["thread", "shared"]);
    } finally {
      await workspace.unmountHome(ada.id);
    }
  });

  it("and its generated images too, which still show in the chat", async () => {
    const keyring = await freshKeyring();
    const users = new Users(keyring);
    const ada = await users.createUser("ada", "pw", profile("Ada"), { admin: true });
    await users.authenticate("ada", "pw");
    const workspace = new Workspace(keyring, users, { excludePorts: [], threadTmp: "home" });
    const chat = { userId: ada.id, pool: "general" as const, threadId: "p1", coordinates: true };
    try {
      await workspace.mountHome(ada.id);
      workspace.settings(ada.id).inheritSettings("p1", "c1", "general");
      const [path] = await workspace.imageFiles(chat).save([{ bytes: png, type: "image/png", width: 1, height: 1 }]);
      expect(path).toMatch(/^\/workspace\/shared\/images\/[0-9a-f-]{36}\.png$/);
      const shown = workspace.imageFiles(chat).content(path!);
      shown.stream.destroy();
      expect(shown.type).toBe("image/png");
      const code = workspace.targetFor({ userId: ada.id, pool: "general", threadId: "c1" }).ops();
      expect(await code.read.readFile(path!.replace("/workspace/shared/", "/shared/"))).toEqual(png);
      // A thread that isn't a project chat keeps its images in its own folder.
      const [own] = await workspace.imageFiles({ userId: ada.id, pool: "general", threadId: "c1" }).save([{ bytes: png, type: "image/png", width: 1, height: 1 }]);
      expect(own).toMatch(/^\/workspace\/images\//);
    } finally {
      await workspace.unmountHome(ada.id);
    }
  });
});

describe.skipIf(!homeRunnable)("a running child thread's folders", () => {
  it("narrow with its parent's: its Files panel and its next sandbox run lose what the parent lost", async () => {
    const keyring = await freshKeyring();
    const users = new Users(keyring);
    const ada = await users.createUser("ada", "pw", profile("Ada"), { admin: true });
    await users.authenticate("ada", "pw");
    const workspace = new Workspace(keyring, users, { excludePorts: [], threadTmp: "home" });
    for (const d of ["rw", "ro"]) workspace.allowedPaths.allow(ada, ada.id, "general", p(d));
    const settings = workspace.settings(ada.id);
    const child = { userId: ada.id, pool: "general" as const, threadId: "child" };
    settings.setThread("parent", "general", { grants: [{ path: p("rw"), writable: true }, { path: p("ro"), writable: false }] });
    settings.inheritSettings("parent", "child", "general");
    const file = p("rw", "child-thread.txt");
    writeFileSync(file, "kept\n");
    await workspace.mountHome(ada.id);
    try {
      const roots = () => workspace.files(child).roots().map((r) => `${r.path} ${r.writable ? "rw" : "ro"}`);
      expect(roots()).toEqual(["/workspace rw", `${p("rw")} rw`, `${p("ro")} ro`]);
      expect((await sh(`cat ${file}`, workspace.targetFor(child) as Sandbox)).out).toContain("kept");

      // Read-only in the parent: the child's next run can read the folder and not write it.
      settings.setThread("parent", "general", { grants: [{ path: p("rw"), writable: false }, { path: p("ro"), writable: false }] });
      expect(roots()).toContain(`${p("rw")} ro`);
      const wrote = await sh(`echo three >> ${file}`, workspace.targetFor(child) as Sandbox);
      expect(wrote.code).not.toBe(0);
      expect(readFileSync(file, "utf8")).toBe("kept\n");

      // Taken off the parent: gone from the child's panel and its next run. This test's grants are under the host's /tmp,
      // where the thread's own lasting /tmp is mounted, so the path is refused or simply not there.
      settings.setThread("parent", "general", { grants: [{ path: p("ro"), writable: false }] });
      expect(roots()).toEqual(["/workspace rw", `${p("ro")} ro`]);
      const ops = workspace.targetFor(child).ops();
      await expect(ops.read.readFile(file)).rejects.toThrow(/outside this thread's folders|No such file/);
      expect((await sh(`cat ${file}`, workspace.targetFor(child) as Sandbox)).out).not.toContain("kept");
      expect(workspace.folders(child)).toEqual([p("ro")]);
    } finally {
      await workspace.unmountHome(ada.id);
    }
  });
});

describe.skipIf(!homeRunnable)("a project chat's folders", () => {
  it("are read-only to it, and writable to the thread it starts", async () => {
    const keyring = await freshKeyring();
    const users = new Users(keyring);
    const ada = await users.createUser("ada", "pw", profile("Ada"), { admin: true });
    await users.authenticate("ada", "pw");
    const workspace = new Workspace(keyring, users, { excludePorts: [], threadTmp: "home" });
    workspace.allowedPaths.allow(ada, ada.id, "general", p("rw"));
    const settings = workspace.settings(ada.id);
    settings.setThread("chat", "general", { grants: [{ path: p("rw"), writable: true }] });
    settings.inheritSettings("chat", "part", "general");
    const chat = { userId: ada.id, pool: "general" as const, threadId: "chat", coordinates: true };
    const part = { userId: ada.id, pool: "general" as const, threadId: "part" };
    const file = p("rw", "project-chat.txt");
    writeFileSync(file, "kept\n");
    await workspace.mountHome(ada.id);
    try {
      expect(workspace.forThread(chat).settings().grants).toEqual([{ path: p("rw"), writable: false }]);
      const ran = await sh(`cat ${file}; echo chat >> ${file}`, workspace.targetFor(chat) as Sandbox);
      expect(ran.out).toContain("kept");
      expect(ran.code).not.toBe(0);
      expect((await sh(`echo part >> ${file}`, workspace.targetFor(part) as Sandbox)).code).toBe(0);
      expect(readFileSync(file, "utf8")).toBe("kept\npart\n");
    } finally {
      await workspace.unmountHome(ada.id);
    }
  });
});

describe.skipIf(!homeRunnable)("a thread's clones", () => {
  it("are its own: a project's thread works in the project's folder but sees only its own repos/, and they go with its folder", async () => {
    const keyring = await freshKeyring();
    const users = new Users(keyring);
    const ada = await users.createUser("ada", "pw", profile("Ada"), { admin: true });
    await users.authenticate("ada", "pw");
    const workspace = new Workspace(keyring, users, { excludePorts: [], threadTmp: "home" });
    const settings = workspace.settings(ada.id);
    settings.inheritSettings("project", "thread", "general");
    const project = { userId: ada.id, pool: "general" as const, threadId: "project" };
    const thread = { ...project, threadId: "thread" };
    await workspace.mountHome(ada.id);
    try {
      await sh("mkdir -p repos/lyrica && echo project > repos/lyrica/who && echo shared > notes.txt", workspace.targetFor(project) as Sandbox);
      const seen = await sh("cat notes.txt; ls repos; mkdir -p repos/lyrica && echo thread > repos/lyrica/who", workspace.targetFor(thread) as Sandbox);
      expect(seen.out).toBe("shared\n");
      expect((await sh("cat repos/lyrica/who", workspace.targetFor(project) as Sandbox)).out).toBe("project\n");
      expect(workspace.reposDir(thread)).toBe(join(workspace.homeDir(ada.id), "threads", "thread", "repos"));
      expect(readFileSync(join(workspace.reposDir(thread), "lyrica", "who"), "utf8")).toBe("thread\n");
    } finally {
      await workspace.unmountHome(ada.id);
    }
  });

  it("share one download cache per pool, and a thread whose work ended gives its installed packages back", async () => {
    const keyring = await freshKeyring();
    const users = new Users(keyring);
    const ada = await users.createUser("ada", "pw", profile("Ada"), { admin: true });
    await users.authenticate("ada", "pw");
    const workspace = new Workspace(keyring, users, { excludePorts: [], threadTmp: "home" });
    const one = { userId: ada.id, pool: "general" as const, threadId: "one" };
    const two = { ...one, threadId: "two" };
    const secret = { ...one, pool: "private" as const, threadId: "secret" };
    await workspace.mountHome(ada.id);
    try {
      // Two threads of one pool install from one cache; the private pool's runs have their own.
      const put = await sh('echo "$npm_config_cache $UV_CACHE_DIR" && mkdir -p "$npm_config_cache" && echo one > "$npm_config_cache/blob"', workspace.targetFor(one) as Sandbox);
      expect(put.out).toBe("/run/lyrica/cache/npm /run/lyrica/cache/uv\n");
      expect((await sh('cat "$npm_config_cache/blob"', workspace.targetFor(two) as Sandbox)).out).toBe("one\n");
      expect((await sh('cat "$npm_config_cache/blob" 2>/dev/null || echo none', workspace.targetFor(secret) as Sandbox)).out).toBe("none\n");
      expect(readFileSync(join(workspace.cacheDir(ada.id, "general"), "npm", "blob"), "utf8")).toBe("one\n");
      // A clone the harness installed in, as the clone run leaves it, with the agent's own uncommitted file.
      await sh("git init -q repos/app && mkdir -p repos/app/node_modules/a .npm/_cacache && echo key > repos/app/.git/lyrica-setup && echo mine > repos/app/notes.md", workspace.targetFor(one) as Sandbox);
      expect(await workspace.removePackages(one)).toBe(2);
      const app = join(workspace.reposDir(one), "app");
      expect(existsSync(join(app, "node_modules"))).toBe(false);
      expect(existsSync(join(workspace.threadDir(one), ".npm"))).toBe(false);
      expect(readFileSync(join(app, "notes.md"), "utf8")).toBe("mine\n");
      // Nothing left to remove: no sandbox runs.
      expect(await workspace.removePackages(one)).toBe(0);
      // The cache is under its limit, so the sweep keeps it.
      expect(await workspace.trimCache(ada.id, "general")).toBe(false);
      expect(existsSync(join(workspace.cacheDir(ada.id, "general"), "npm", "blob"))).toBe(true);
    } finally {
      await workspace.unmountHome(ada.id);
    }
  });
});

// The host's own LAN address stands in for a machine on the network: the
// sandbox has an address of its own, so the host is just another peer to it.
const lan = Object.values(networkInterfaces()).flat().find((i) => i?.family === "IPv4" && !i.internal)?.address;
const netRunnable = sandboxRunnable && has("pasta") && has("nft") && existsSync("/dev/net/tun");
if (process.env.LYRICA_SANDBOX_TESTS === "require" && (!netRunnable || !lan)) throw new Error("network tests required but pasta, nft, /dev/net/tun or a LAN address is missing");

describe.skipIf(!netRunnable || !lan)("a sandbox's network switches", () => {
  const servers: Server[] = [];
  const listen = async (host: string, reply: string) => {
    const srv = createServer((c) => c.end(`${reply}\n`));
    servers.push(srv);
    await new Promise<void>((resolve) => srv.listen(0, host, resolve));
    return (srv.address() as { port: number }).port;
  };
  let peer: number, peerOther: number, lyricad: number, abstract: string;
  beforeAll(async () => {
    peer = await listen(lan!, "PEER");
    peerOther = await listen(lan!, "OTHER");
    lyricad = await listen("0.0.0.0", "LYRICAD"); // reachable on loopback and the LAN address alike
    abstract = `lyrica-test-${process.pid}`;
    const srv = createServer((c) => c.end("ABSTRACT\n"));
    servers.push(srv);
    await new Promise<void>((resolve) => srv.listen(`\0${abstract}`, resolve));
  });
  afterAll(() => { for (const s of servers) s.close(); });

  const tcp = (host: string, port: number) => `timeout 5 bash -c 'exec 3<>/dev/tcp/${host}/${port} && cat <&3'`;
  const reach = async (net: Partial<Network>, host: string, port: number, exclude: number[] = []) =>
    (await sh(tcp(host, port), box(net, [], exclude))).out;

  it("gives git a placeholder for a repository's token, and the run's relay swaps in the token for that repository only", async () => {
    const token = "github_pat_11AAAAAAA0abcdefghijklmnopqrstuvwxyz";
    const seen: string[] = [];
    const github = createHttpServer((req, res) => {
      req.resume();
      if (!req.headers.authorization) return res.writeHead(401, { "www-authenticate": 'Basic realm="GitHub"' }).end();
      seen.push(`${req.url} ${req.headers.authorization}`);
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => github.listen(0, "127.0.0.1", r));
    try {
      const sandbox = new Sandbox({ workdir: p("work"), grants: grants(), network: { ...OFF, internet: true }, self: [], credentials: {
        forge: [{ name: "xlc2022/lyrica", account: { kind: "github", host: "github.com", account: "lyrica-bot", token } }],
        upstreams: { "github.com": `http://127.0.0.1:${(github.address() as { port: number }).port}` },
      } });
      const fill = (path: string) => `printf 'protocol=https\\nhost=github.com\\npath=${path}\\n\\n' | git credential fill 2>&1`;
      const r = await sh(`printenv GH_TOKEN || echo NONE; ${fill("xlc2022/lyrica.git")}; ${fill("xlc2022/other.git")}; git ls-remote https://github.com/xlc2022/lyrica.git 2>&1; env`, sandbox);
      expect(r.out).toContain("NONE\nprotocol=https\nhost=github.com\npath=xlc2022/lyrica.git\nusername=lyrica-bot\npassword=[credential hidden]\n");
      expect(r.out).toContain("could not read Username for 'https://github.com/xlc2022/other.git'");
      expect(r.out).not.toContain(token);
      expect(seen).toEqual([`/xlc2022/lyrica.git/info/refs?service=git-upload-pack Basic ${Buffer.from(`lyrica-bot:${token}`).toString("base64")}`]);
    } finally {
      github.close();
    }
    expect((await sh("printenv LYRICA_GIT_TOKEN_0 || echo NONE", box({ internet: true }))).out).toBe("NONE\n");
  });

  it("with internet only, reaches the network but not this machine's loopback", async () => {
    expect(await reach({ internet: true }, lan!, peer)).toContain("PEER");
    expect(await reach({ internet: true }, "127.0.0.1", port)).not.toContain("hello from the host");
    expect((await sh("cat /etc/resolv.conf", box({ internet: true }))).out).toMatch(/^nameserver /m);
  });

  it("runs commands as lyricad's own user with network on, as with it off, never as root", async () => {
    const me = `${process.getuid!()}:${process.getgid!()}`;
    for (const network of [{}, { internet: true }]) {
      const r = await sh("echo $(id -u):$(id -g); echo x > owned && stat -c %u:%g owned; chown 0 owned 2>/dev/null && echo CHOWNED; rm owned", box(network));
      expect(r.out, JSON.stringify(network)).toBe(`${me}\n${me}\n`);
    }
  });

  it("with this machine's services only, reaches its loopback but nothing else", async () => {
    expect(await reach({ services: true }, "127.0.0.1", port)).toContain("hello from the host");
    expect(await reach({ services: true }, lan!, peer)).not.toContain("PEER");
    expect((await sh("cat /etc/resolv.conf", box({ services: true }))).out.trim()).toBe("");
  });

  it("never reaches lyricad's ports, on any address, whatever the switches say", async () => {
    const all = { internet: true, services: true };
    expect(await reach(all, "127.0.0.1", port, [lyricad])).toContain("hello from the host");
    expect(await reach(all, "127.0.0.1", lyricad, [lyricad])).not.toContain("LYRICAD");
    expect(await reach(all, lan!, lyricad, [lyricad])).not.toContain("LYRICAD");
    expect(await reach({ hosts: [`${lan}:${lyricad}`, lan!] }, lan!, lyricad, [lyricad])).not.toContain("LYRICAD");
    expect(await reach(all, lan!, lyricad)).toContain("LYRICAD"); // the control: only the exclusion stops it
  });

  it("counts this machine's own addresses as this machine, and never reaches its front door there", async () => {
    // The real host addresses this time: the LAN address is this machine, not a peer.
    const real = (net: Partial<Network>) => new Sandbox({ workdir: p("work"), grants: [], network: { ...OFF, ...net }, front: [lyricad] });
    const at = async (net: Partial<Network>, port: number) => (await sh(tcp(lan!, port), real(net))).out;
    expect(await at({ internet: true }, peer)).not.toContain("PEER");
    expect(await at({ hosts: [lan!] }, peer)).not.toContain("PEER");
    expect(await at({ internet: true, services: true }, peer)).toContain("PEER");
    // The front port (Caddy, in front of lyricad) stays shut on this machine's addresses, whatever the switches say.
    expect(await at({ internet: true, services: true, hosts: [lan!] }, lyricad)).not.toContain("LYRICAD");
  });

  it("never reaches the front door on an external proxy's address or Lyrica's name", async () => {
    // The LAN address stands in for another machine running the proxy (self: []), listed as a front-door host.
    // Names go through resolveAddresses (core/test/workspace.test.ts).
    const proxied = new Sandbox({ workdir: p("work"), grants: [], network: { ...OFF, internet: true }, self: [], front: [lyricad], frontHosts: [lan!] });
    expect((await sh(tcp(lan!, lyricad), proxied)).out).not.toContain("LYRICAD");
    expect((await sh(tcp(lan!, peer), proxied)).out).toContain("PEER");
    // A name that doesn't resolve on this machine is said once, and the run keeps its network and the rest of its rules.
    const said: string[] = [];
    const unresolved = new Sandbox({ workdir: p("work"), grants: [], network: { ...OFF, internet: true }, self: [], front: [lyricad], frontHosts: ["lyrica.invalid", lan!], warn: (l) => said.push(l) });
    expect((await sh(tcp(lan!, peer), unresolved)).out).toContain("PEER");
    expect((await sh(tcp(lan!, lyricad), unresolved)).out).not.toContain("LYRICAD");
    expect(said).toEqual(["lyrica.invalid doesn't resolve on this machine, so sandboxes can't shut the front door at its addresses until it does"]);
  });

  it("never reaches the host's abstract sockets", async () => {
    const connect = `python3 -c "import socket; s=socket.socket(socket.AF_UNIX); s.connect('\\0${abstract}'); print(s.recv(99))"`;
    for (const net of [{}, { internet: true }, { services: true }, { internet: true, services: true }, { hosts: [lan!] }]) {
      expect((await sh(connect, box(net))).out, JSON.stringify(net)).not.toContain("ABSTRACT");
    }
  });

  it("with internet off, reaches a listed host and port and nothing else", async () => {
    const net = { hosts: [`${lan}:${peer}`] };
    expect(await reach(net, lan!, peer)).toContain("PEER");
    expect(await reach(net, lan!, peerOther)).not.toContain("OTHER");
    expect(await reach(net, "127.0.0.1", port)).not.toContain("hello from the host");
    expect(await reach({ hosts: [lan!] }, lan!, peerOther)).toContain("OTHER");
  });

  it("pins a listed hostname in /etc/hosts and gives no DNS", async () => {
    const pinned = await lookup("github.com").catch(() => undefined);
    if (!pinned) return; // no DNS where the tests run
    const r = await sh(`getent hosts github.com; getent hosts example.com || echo NO-DNS; timeout 5 bash -c 'exec 3<>/dev/tcp/github.com/443' && echo HTTPS-OK`,
      box({ hosts: ["https://github.com"] }));
    expect(r.out).toMatch(/^\S+\s+github\.com$/m);
    expect(r.out).toContain("NO-DNS");
    if (await new Promise((resolve) => { const c = connectTcp(443, pinned.address, () => { c.end(); resolve(true); }); c.on("error", () => resolve(false)); })) {
      expect(r.out).toContain("HTTPS-OK");
    }
  });
});

describe.skipIf(!netRunnable)("the network self-test", () => {
  it("passes on this host, and refuses network modes when a networked sandbox can't start", async () => {
    const keyring = await freshKeyring();
    const users = new Users(keyring);
    const ada = await users.createUser("ada", "pw", profile("Ada"), { admin: true });
    await users.authenticate("ada", "pw");
    const thread = { userId: ada.id, pool: "general" as const, threadId: "t1" };

    const ok = new Workspace(keyring, users, { excludePorts: [], threadTmp: "home" });
    expect(await ok.selfTest()).toBeUndefined();
    expect(ok.forThread(thread).network().internet).toBe(true);

    const broken = new Workspace(keyring, users, { excludePorts: [], threadTmp: "home", pasta: "/nonexistent/pasta" });
    expect(await broken.selfTest()).toMatch(/didn't start/);
    expect(broken.forThread(thread).network()).toEqual({ internet: false, services: false, hosts: [], pageReader: false });
  });
});

describe.skipIf(!homeRunnable || !netRunnable)("a thread's switches", () => {
  it("cut the network in either pool", async () => {
    const keyring = await freshKeyring();
    const users = new Users(keyring);
    const ada = await users.createUser("ada", "pw", profile("Ada"), { admin: true });
    await users.authenticate("ada", "pw");
    const workspace = new Workspace(keyring, users, { excludePorts: [], threadTmp: "home" });
    const thread = (pool: "general" | "private", threadId: string) => ({ userId: ada.id, pool, threadId });
    workspace.settings(ada.id).setThread("general-off", "general", { internet: false });
    workspace.settings(ada.id).setThread("private-on", "private", { services: true });
    const reach = async (t: ReturnType<typeof thread>) => (await sh(`exec 3<>/dev/tcp/127.0.0.1/${port} && cat <&3`, workspace.targetFor(t) as Sandbox)).out;
    await workspace.mountHome(ada.id);
    try {
      expect(await reach(thread("general", "general-default"))).not.toContain("hello from the host");
      expect(await reach(thread("general", "general-off"))).not.toContain("hello from the host");
      expect(await reach(thread("private", "private-default"))).not.toContain("hello from the host");
      expect(await reach(thread("private", "private-on"))).toContain("hello from the host");
    } finally {
      await workspace.unmountHome(ada.id);
    }
  });
});
