import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { networkInterfaces, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ssh2 from "ssh2";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { testMcpServer } from "./mcp-server.ts";
import { McpClient } from "@earendil-works/pi-mcp";
import { type Db, gitEnv, hostAddresses, keepResult, machineReady, mcpTransport, noReplyEmail, MCP_RESULT_BYTES, generateSshKey, helperSandbox, nftRules, resolveAddresses, Sandbox, sandboxedTransport, SshTarget, subnetOf, pathRewriter, workspacePaths, Users, Workspace, type HelperSandbox, type MachineConfig, type SandboxSpec } from "../src/index.ts";
import { freshKeyring, profile } from "./helpers.ts";
import { typeByName } from "../src/workspace/files.ts";
import { looksLikeText } from "../src/workspace/ops.ts";
import { removeTrees } from "../src/remove-tree.ts";
import { has } from "./tools.ts";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

async function setup() {
  const keyring = await freshKeyring();
  const users = new Users(keyring);
  const ada = await users.createUser("ada", "pw", profile("Ada"), { admin: true });
  await users.authenticate("ada", "pw");
  const host = realpathSync(mkdtempSync(join(tmpdir(), "lyrica-host-")));
  dirs.push(host);
  for (const d of ["shared", "shared/music", "diary", "both"]) mkdirSync(join(host, d));
  const workspace = new Workspace(keyring, users, { excludePorts: [], threadTmp: "home" });
  const paths = workspace.allowedPaths;
  paths.allow(ada, ada.id, "general", join(host, "shared"));
  paths.allow(ada, ada.id, "private", join(host, "diary"));
  return { keyring, users, ada, host, workspace, paths, settings: workspace.settings(ada.id) };
}

describe("this machine, as a sandbox counts it", () => {
  it("is each interface's address, and a bridge's whole subnet: containers behind Docker are this machine too", () => {
    const iface = (address: string, cidr: string, internal = false) => [{ address, netmask: "", family: "IPv4" as const, mac: "", internal, cidr }];
    const interfaces = { lo: iface("127.0.0.1", "127.0.0.1/8", true), eth0: iface("10.0.0.5", "10.0.0.5/24"), docker0: iface("172.17.0.1", "172.17.0.1/16"), "br-9f2a": iface("172.18.0.1", "172.18.0.1/16") };
    expect(hostAddresses(interfaces as never)).toEqual(["10.0.0.5", "172.17.0.1", "172.17.0.0/16", "172.18.0.1", "172.18.0.0/16"]);
    expect(subnetOf("192.168.1.77/20")).toBe("192.168.0.0/20");
    // The subnet goes into the rules as it is: with services off, nothing on it is reachable even with the internet on.
    const rules = nftRules(true, [], [7340], { addresses: ["10.0.0.5", "172.17.0.0/16"], services: false, front: [443] });
    expect(rules).toContain("ip daddr { 10.0.0.5, 172.17.0.0/16 } meta l4proto { tcp, udp } th dport { 443 } reject");
    expect(rules).toContain("ip daddr { 10.0.0.5, 172.17.0.0/16 } reject");
  });
});

describe("the front door in a sandbox's rules", () => {
  it("covers this machine's addresses and the front door's other hosts, resolved when the sandbox starts", async () => {
    const front = (await resolveAddresses(["localhost", "192.0.2.10", "::1"])).addresses;
    expect(front).toEqual(["127.0.0.1", "192.0.2.10"]);
    // A name that has never resolved is named, so the caller can say so; the addresses that are known still come back.
    expect(await resolveAddresses(["lyrica.invalid", "192.0.2.10"], async () => { throw new Error("NXDOMAIN"); })).toEqual({ addresses: ["192.0.2.10"], unresolved: ["lyrica.invalid"] });
    // A name that resolved once keeps that address covered when it moves or stops resolving.
    const at = (...a: string[]) => async () => a.map((address) => ({ address, family: 4 }));
    const addresses = async (...args: Parameters<typeof resolveAddresses>) => (await resolveAddresses(...args)).addresses;
    expect(await addresses(["moving.example"], at("192.0.2.20"))).toEqual(["192.0.2.20"]);
    expect(await addresses(["moving.example"], at("192.0.2.21"))).toEqual(["192.0.2.20", "192.0.2.21"]);
    expect(await resolveAddresses(["moving.example"], async () => { throw new Error("SERVFAIL"); })).toEqual({ addresses: ["192.0.2.20", "192.0.2.21"], unresolved: [] });
    const rules = nftRules(true, [], [7340, 7341], { addresses: ["10.0.0.5"], services: false, front: [443], frontAddresses: front });
    expect(rules).toContain("ip daddr { 10.0.0.5, 127.0.0.1, 192.0.2.10 } meta l4proto { tcp, udp } th dport { 443 } reject");
    expect(rules).toContain("th dport { 7340, 7341 } reject");
    expect(rules).toContain("ip daddr { 10.0.0.5 } reject");
    // Both come before anything is accepted.
    expect(rules.indexOf("dport { 443 }")).toBeLessThan(rules.indexOf("    accept"));
  });
});

describe("grants", () => {
  it("keep general threads out of private folders", async () => {
    const { ada, host, paths, settings } = await setup();
    expect(() => settings.setThread("g1", "general", { grants: [{ path: join(host, "diary"), writable: false }] }))
      .toThrow(/overlaps a private folder/);
    expect(() => settings.setThread("g1", "general", { grants: [{ path: join(host, "shared", "..", "diary"), writable: false }] }))
      .toThrow(/overlaps a private folder/);
    expect(() => settings.setThread("g1", "general", { grants: [{ path: host, writable: false }] })).toThrow(/overlaps a private folder/);
    expect(() => settings.setThread("g1", "general", { grants: [{ path: "/etc", writable: false }] })).toThrow(/not in this user's general folders/);
    // An administrator can't list one folder in both pools either.
    expect(() => paths.allow(ada, ada.id, "general", join(host, "diary"))).toThrow(/overlaps/);
    expect(() => paths.allow(ada, ada.id, "private", host)).toThrow(/overlaps/);

    const ok = settings.setThread("g1", "general", { grants: [{ path: join(host, "shared", "music"), writable: true }] });
    expect(ok.grants).toEqual([{ path: join(host, "shared", "music"), writable: true }]);
    expect(settings.thread("g1").grants).toEqual(ok.grants);
  });

  it("let private threads read general folders but not write them", async () => {
    const { host, settings } = await setup();
    expect(() => settings.setThread("p1", "private", { grants: [{ path: join(host, "shared"), writable: true }] })).toThrow(/can only read/);
    settings.setThread("p1", "private", {
      grants: [{ path: join(host, "shared"), writable: false }, { path: join(host, "diary"), writable: true }],
    });
  });

  it("refuse symlinks, Lyrica's runtime and nested grants", async () => {
    const { keyring, ada, host, paths, settings } = await setup();
    symlinkSync(join(host, "shared"), join(host, "link"));
    expect(() => paths.allow(ada, ada.id, "general", join(host, "link"))).toThrow(/symlink/);
    expect(() => paths.allow(ada, ada.id, "general", keyring.home)).toThrow(/runtime/);
    expect(() => paths.allow(ada, ada.id, "general", "/")).toThrow(/runtime|overlaps/);
    // The built-in Caddy's runtime directory holds its admin socket, which lyricad's user (and so a sandbox) can open.
    expect(() => paths.allow(ada, ada.id, "general", "/run")).toThrow(/lyrica-caddy/);
    expect(() => settings.setThread("g1", "general", {
      grants: [{ path: join(host, "shared"), writable: false }, { path: join(host, "shared", "music"), writable: true }],
    })).toThrow(/inside/);
  });

  it("are an administrator's to change, not the user's", async () => {
    const { users, ada, host, paths } = await setup();
    const sam = await users.createUser("sam", "pw", profile("Sam"), { admin: false });
    expect(() => paths.allow(sam, sam.id, "general", join(host, "shared"))).toThrow(/only an administrator/);
    expect(() => paths.disallow(sam, ada.id, "general", join(host, "shared"))).toThrow(/only an administrator/);
    paths.allow(ada, sam.id, "general", join(host, "shared"));
    expect(paths.list(sam.id).general).toEqual([join(host, "shared")]);
    expect(paths.list(ada.id).general).toEqual([join(host, "shared")]);
  });

  it("follow each pool's network defaults unless the thread overrides them", async () => {
    const { settings } = await setup();
    expect(settings.network("g1", "general")).toEqual({ internet: true, services: false, hosts: [], uploads: true, pageReader: false, mullvad: false });
    expect(settings.network("p1", "private")).toEqual({ internet: false, services: false, hosts: [], uploads: true, pageReader: false, mullvad: false });
    settings.setThread("g1", "general", { internet: false, services: true });
    expect(settings.network("g1", "general")).toMatchObject({ internet: false, services: true });
    settings.setThread("p1", "private", { hosts: ["http://nas.lan:8080/api", "192.168.1.0/24"] });
    expect(settings.network("p1", "private").hosts).toEqual(["nas.lan:8080", "192.168.1.0/24"]);
    settings.setDefaultNetwork("private", { internet: true, hosts: ["nas.lan"] });
    expect(settings.network("p2", "private")).toEqual({ internet: true, services: false, hosts: ["nas.lan"], uploads: true, pageReader: false, mullvad: false });
    expect(() => settings.setThread("p1", "private", { hosts: ["not a host"] })).toThrow(/can't read host/);
    for (const all of ["0.0.0.0/0", "10.0.0.0/0", "0.0.0.0", "0.0.0.0:443", "255.255.255.255"]) {
      expect(() => settings.setThread("p1", "private", { hosts: [all] }), all).toThrow(/every address|isn't a host/);
    }
    for (const v6 of ["::/0", "::", "fd00::1", "[fd00::1]:80", "http://[fd00::1]:8080/"]) {
      expect(() => settings.setThread("p1", "private", { hosts: [v6] }), v6).toThrow(/IPv6 hosts aren't supported yet/);
    }
  });

  it("change a default stored before a switch existed", async () => {
    const { users, ada, settings } = await setup();
    users.userDb(ada.id).prepare("INSERT INTO settings (key, value) VALUES ('workspace.network.general', ?)").run(JSON.stringify({ internet: true, services: false, hosts: ["nas.lan"] }));
    expect(settings.setDefaultNetwork("general", { internet: false })).toEqual({ internet: false, services: false, hosts: ["nas.lan"], uploads: true, pageReader: false, mullvad: false });
  });

  it("keep uploads on unless the default or the thread turns them off, and a child never turns them back on", async () => {
    const { settings } = await setup();
    settings.setDefaultNetwork("general", { uploads: false });
    expect(settings.network("g1", "general")).toMatchObject({ internet: true, uploads: false });
    settings.setThread("g1", "general", { uploads: true });
    expect(settings.network("g1", "general").uploads).toBe(true);
    settings.setThread("g2", "general", { uploads: null });
    expect(settings.inheritSettings("g2", "c1", "general")).toMatchObject({ uploads: false });
    expect(() => settings.inheritSettings("g2", "c2", "general", { uploads: true })).toThrow(/uploads off/);
    expect(() => settings.setDefaultNetwork("general", { uploads: "no" as never })).toThrow(/on or off/);
    settings.forgetThreads(["g1"]);
    expect(settings.thread("g1").uploads).toBeNull();
  });

  it("keep Page reader off unless the default or the thread turns it on, and a child never turns it off", async () => {
    const { settings } = await setup();
    expect(settings.network("g1", "general").pageReader).toBe(false);
    settings.setDefaultNetwork("general", { pageReader: true });
    expect(settings.network("g1", "general").pageReader).toBe(true);
    settings.setThread("g1", "general", { pageReader: false });
    expect(settings.network("g1", "general").pageReader).toBe(false);
    expect(settings.inheritSettings("g2", "c1", "general")).toMatchObject({ pageReader: true });
    expect(() => settings.inheritSettings("g2", "c2", "general", { pageReader: false })).toThrow(/Page reader on/);
    // Turned on in a parent (or the default it follows) after its children were made, it covers them, and they keep working.
    settings.setDefaultNetwork("general", { pageReader: false });
    settings.inheritSettings("g3", "c3", "general");
    expect(settings.network("c3", "general").pageReader).toBe(false);
    settings.setThread("g3", "general", { pageReader: true });
    expect(settings.network("c3", "general").pageReader).toBe(true);
    expect(() => settings.setThread("c3", "general", { pageReader: false })).toThrow(/Page reader on/);
    settings.setThread("g3", "general", { pageReader: null });
    settings.setDefaultNetwork("general", { pageReader: true });
    expect(settings.network("c3", "general").pageReader).toBe(true);
    // Leaving the family keeps it on, whether cut loose or kept when the parent goes.
    settings.setDefaultNetwork("general", { pageReader: false });
    settings.setThread("g3", "general", { pageReader: true });
    settings.inheritSettings("g3", "c4", "general");
    settings.separate("c3", "general");
    settings.separate("c4", "general");
    expect(settings.network("c3", "general").pageReader).toBe(true);
    expect(settings.network("c4", "general").pageReader).toBe(true);
    settings.forgetThreads(["g1"]);
    expect(settings.thread("g1").pageReader).toBeNull();
  });

  it("keep Mullvad off unless the default or the thread turns it on, and hold it for the whole family", async () => {
    const { settings } = await setup();
    expect(settings.network("g1", "general").mullvad).toBe(false);
    settings.setThread("g1", "general", { mullvad: true });
    expect(settings.network("g1", "general").mullvad).toBe(true);
    // A child can't go out from this machine's own address while its parent hides it, now or later.
    expect(settings.inheritSettings("g1", "c1", "general")).toMatchObject({ mullvad: true });
    expect(() => settings.inheritSettings("g1", "c2", "general", { mullvad: false })).toThrow(/through Mullvad/);
    settings.inheritSettings("g2", "c3", "general");
    expect(settings.network("c3", "general").mullvad).toBe(false);
    settings.setDefaultNetwork("general", { mullvad: true });
    expect(settings.network("c3", "general").mullvad).toBe(true);
    expect(() => settings.setThread("c3", "general", { mullvad: false })).toThrow(/through Mullvad/);
    // Leaving the family keeps it on.
    settings.separate("c3", "general");
    settings.setDefaultNetwork("general", { mullvad: false });
    expect(settings.network("c3", "general").mullvad).toBe(true);
    expect(() => settings.setDefaultNetwork("general", { mullvad: "yes" as never })).toThrow(/on or off/);
    settings.forgetThreads(["g1"]);
    expect(settings.thread("g1").mullvad).toBeNull();
  });

  it("let a subagent have its parent's settings or stricter ones, never wider", async () => {
    const { host, settings } = await setup();
    const music = join(host, "shared", "music");
    settings.setThread("parent", "general", {
      grants: [{ path: music, writable: true }], internet: false, services: true, hosts: ["10.0.0.5:80"], mode: "acceptEdits",
    });

    const same = settings.inheritSettings("parent", "child", "general");
    expect(same).toMatchObject({
      grants: [{ path: music, writable: true }], internet: false, services: true, hosts: ["10.0.0.5:80"], mode: "acceptEdits", parent: "parent",
    });
    const narrow = settings.inheritSettings("parent", "child2", "general", { grants: [{ path: music, writable: false }], mode: "ask" });
    expect(narrow).toMatchObject({ grants: [{ path: music, writable: false }], mode: "ask" });

    expect(() => settings.inheritSettings("parent", "c3", "general", { internet: true })).toThrow(/no internet/);
    expect(() => settings.inheritSettings("parent", "c6", "general", { hosts: ["10.0.0.5:80", "10.0.0.6"] })).toThrow(/10.0.0.6 isn't in the parent/);
    expect(settings.inheritSettings("parent", "c7", "general", { hosts: [], services: false })).toMatchObject({ hosts: [], services: false });
    expect(() => settings.inheritSettings("parent", "c4", "general", { mode: "auto" })).toThrow(/permission mode/);
    expect(() => settings.inheritSettings("parent", "c5", "general", { grants: [{ path: join(host, "shared"), writable: false }] }))
      .toThrow(/parent thread's folders/);
    // Widening later, through the thread's own settings, is refused too.
    expect(() => settings.setThread("child2", "general", { grants: [{ path: join(host, "shared"), writable: false }] }))
      .toThrow(/parent thread's folders/);
    expect(() => settings.setThread("child", "general", { internet: null })).toThrow(/no internet/);
    expect(() => settings.setThread("child", "general", { hosts: ["10.0.0.5"] })).toThrow(/isn't in the parent/);
    // Narrowing the parent later narrows what the child may keep.
    settings.setThread("parent", "general", { grants: [{ path: music, writable: false }] });
    expect(() => settings.setThread("child", "general", { grants: [{ path: music, writable: true }] })).toThrow(/read-only in the parent/);
    expect(settings.folderThread("child2")).toBe("parent");
    // A family shares one /shared folder: its topmost thread's, at any depth.
    settings.inheritSettings("child2", "grandchild", "general");
    expect(["parent", "child2", "grandchild"].map((t) => settings.familyRoot(t))).toEqual(["parent", "parent", "parent"]);
  });

  it("narrow a running child's folders at once when its parent's are narrowed", async () => {
    const { host, settings } = await setup();
    const [shared, music] = [join(host, "shared"), join(host, "shared", "music")];
    mkdirSync(join(host, "shared", "films"));
    const films = join(host, "shared", "films");
    settings.setThread("parent", "general", { grants: [{ path: music, writable: true }, { path: films, writable: true }] });
    settings.inheritSettings("parent", "child", "general");
    settings.inheritSettings("child", "grandchild", "general", { grants: [{ path: music, writable: true }] });
    expect(settings.effective("grandchild").grants).toEqual([{ path: music, writable: true }]);

    // Read-only in the parent: read-only in the child and its own subagent, and it stays so.
    settings.setThread("parent", "general", { grants: [{ path: music, writable: false }, { path: films, writable: true }] });
    expect(settings.effective("child").grants).toEqual([{ path: music, writable: false }, { path: films, writable: true }]);
    expect(settings.effective("grandchild").grants).toEqual([{ path: music, writable: false }]);
    settings.setThread("parent", "general", { grants: [{ path: music, writable: true }, { path: films, writable: true }] });
    expect(settings.effective("grandchild").grants).toEqual([{ path: music, writable: false }]);
    // Taken off the parent: gone from both, and nothing is refused for it.
    settings.setThread("parent", "general", { grants: [{ path: films, writable: true }] });
    expect(settings.effective("child").grants).toEqual([{ path: films, writable: true }]);
    expect(settings.effective("grandchild").grants).toEqual([]);
    // Another change to the child carries the narrowing with it, rather than being refused.
    expect(settings.setThread("child", "general", { mode: "ask" }).grants).toEqual([{ path: films, writable: true }]);
    // A parent gaining a folder, or getting back one it lost, gives the child nothing new.
    settings.setThread("parent", "general", { grants: [{ path: shared, writable: true }] });
    expect(settings.effective("child").grants).toEqual([{ path: films, writable: true }]);
    expect(settings.effective("grandchild").grants).toEqual([]);
  });

  it("keep a child's own narrower folders inside a wider parent's", async () => {
    const { host, settings } = await setup();
    const [shared, music] = [join(host, "shared"), join(host, "shared", "music")];
    settings.setThread("parent", "general", { grants: [{ path: shared, writable: true }] });
    settings.inheritSettings("parent", "child", "general", { grants: [{ path: music, writable: false }] });
    expect(settings.effective("child").grants).toEqual([{ path: music, writable: false }]);
    settings.setThread("parent", "general", { grants: [{ path: shared, writable: false }] });
    expect(settings.effective("child").grants).toEqual([{ path: music, writable: false }]);
  });
});

describe("never granted", () => {
  it("refuses releases, snapshots, the updater's state and update requests, whenever they were listed", async () => {
    const { keyring, ada, paths } = await setup();
    for (const never of ["/opt/lyrica", "/opt/lyrica/releases/abc", "/var/lib/lyrica-tailscale", "/run/lyrica-tailscale", "/var/lib/lyrica-snapshots", "/var/lib/lyrica-update", join(keyring.home, "updates")]) {
      expect(() => paths.allow(ada, ada.id, "general", never), never).toThrow(/never granted/);
    }
    // A row listed before a folder became never granted is dropped when read, so the check before each run refuses it.
    keyring.self().prepare("INSERT INTO workspace_paths (user_id, pool, path) VALUES (?, 'general', '/opt/lyrica')").run(ada.id);
    expect(paths.list(ada.id).general).not.toContain("/opt/lyrica");
  });
});

describe("Git accounts and repositories", () => {
  const TOKEN = "github_pat_11AAAAAAA0abcdefghijklmnopqrstuvwxyz";
  /** A forge that knows one token per account, by its Authorization header. */
  const forge = (tokens: Record<string, string>, repos: string[] = []): typeof fetch => (async (url: string | URL, init?: RequestInit) => {
    const auth = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? "").replace(/^(Bearer|token) /, "");
    const login = Object.entries(tokens).find(([, t]) => t === auth)?.[0];
    if (!login) return new Response("{}", { status: 401 });
    const path = new URL(String(url)).pathname;
    if (path.endsWith("/user")) return Response.json({ login });
    if (path.endsWith("/user/repos")) return Response.json(repos.map((full_name) => ({ full_name })));
    return Response.json({ data: repos.map((full_name) => ({ full_name })) });
  }) as typeof fetch;

  async function withAccounts(fetch = forge({ "lyrica-bot": TOKEN, ada: "ada-token", forge: "forge-token" })) {
    const s = await setup();
    const workspace = new Workspace(s.keyring, s.users, { excludePorts: [], threadTmp: "home", forgeFetch: fetch });
    const settings = workspace.settings(s.ada.id);
    // IP hosts: no resolver needed; 127.0.0.1 is Lyrica's own machine, 192.0.2.7 is outside the operator's network.
    settings.addGitAccount({ name: "bot", kind: "github", host: "github.com", account: "lyrica-bot", token: TOKEN, pool: "general", offNetwork: true });
    settings.addGitAccount({ name: "ada", kind: "github", host: "github.com", account: "ada", token: "ada-token", pool: "general", offNetwork: true });
    settings.addGitAccount({ name: "forge", kind: "forgejo", host: "127.0.0.1:3000", account: "forge", token: "forge-token", pool: "private", offNetwork: false });
    return { ...s, workspace, settings, thread: (threadId: string, pool: "general" | "private" = "general") => ({ userId: s.ada.id, pool, threadId }) };
  }

  it("keeps a GitHub account general and a private account on the operator's network unless Ada confirms", async () => {
    const { ada, workspace, settings } = await withAccounts();
    const add = (name: string, host: string, pool: "general" | "private", more = {}) =>
      workspace.addGitAccount(ada.id, { name, kind: "gitea", host, account: "forge", token: "forge-token", pool, ...more });
    await expect(workspace.addGitAccount(ada.id, { name: "gh", kind: "github", host: "github.com", account: "ada", token: "ada-token", pool: "private" }))
      .rejects.toThrow(/GitHub account is general/);
    expect(() => settings.updateGitAccount("ada", { pool: "private" })).toThrow(/GitHub account is general/);
    await expect(add("away", "192.0.2.7", "private")).rejects.toThrow(/outside your network/);
    expect((await add("away", "192.0.2.7", "private", { offNetworkConfirmed: true })).offNetwork).toBe(true);
    expect((await add("home", "https://127.0.0.1:3000/", "private")).host).toBe("127.0.0.1:3000");
    // The Name field's rule names the field, never the Account field beside it.
    await expect(add("Lilypad Forgejo", "127.0.0.1:3000", "private")).rejects.toThrow("the name uses letters, digits, '.', '_' and '-', with no spaces");
    // The token is checked first: a wrong one, or another account's, saves nothing.
    await expect(workspace.addGitAccount(ada.id, { name: "x", kind: "github", host: "github.com", account: "ada", token: "nope", pool: "general" })).rejects.toThrow(/rejected the token/);
    await expect(workspace.addGitAccount(ada.id, { name: "x", kind: "github", host: "github.com", account: "ada", token: TOKEN, pool: "general" })).rejects.toThrow(/lyrica-bot's, not ada's/);
    expect(settings.gitAccount("x")).toBeUndefined();
    expect(settings.gitAccount("home")!.state?.kind).toBe("signedIn");
  });

  it("holds back a private account's token once its host has left the operator's network, and leaves that as the state Ada confirms", async () => {
    const asked: string[] = [];
    const real = forge({ forge: "forge-token" }, ["ada/notes"]);
    const { ada, workspace, settings } = await withAccounts(((url: string | URL, init?: RequestInit) => { asked.push(String(url)); return real(url, init); }) as typeof fetch);
    // The host moves outside, as a DNS change would move it: nothing asked, so nothing was confirmed.
    settings.updateGitAccount("forge", { host: "192.0.2.7" });
    // Whatever carries the token checks the host first, with nothing checked yet in this process: the Add repository picker, Replace token, the CI watch.
    await expect(workspace.listRepositories(ada.id, "forge")).rejects.toThrow(/192.0.2.7 now resolves outside your network/);
    await expect(workspace.setGitToken(ada.id, "forge", "forge-token")).rejects.toThrow(/outside your network/);
    expect(await workspace.forgeAccountUsable(ada.id, "forge")).toBe(false);
    expect(asked).toEqual([]);
    // The refusal is the account's state, which is what offers Use anyway: without it there is nothing in Settings to confirm.
    expect(settings.gitAccount("forge")).toMatchObject({ offNetwork: false, state: { kind: "offNetwork" } });
    expect(workspace.confirmGitOffNetwork(ada.id, "forge")).toMatchObject({ offNetwork: true, state: null });
    expect(await workspace.forgeAccountUsable(ada.id, "forge")).toBe(true);
    expect(await workspace.listRepositories(ada.id, "forge")).toEqual([{ name: "ada/notes", account: "forge" }]);
  });

  it("moves a repository its parent moves to another account in the children, rather than taking it away", async () => {
    const { settings } = await withAccounts();
    const lyrica = (account: string) => ({ name: "xlc2022/lyrica", account });
    settings.setThread("chat", "general", { repositories: [lyrica("ada"), { name: "ada/notes", account: "ada" }] });
    settings.inheritSettings("chat", "review", "general", {});
    settings.inheritSettings("review", "sub", "general", {});
    settings.inheritSettings("chat", "narrow", "general", { repositories: [{ name: "ada/notes", account: "ada" }] });
    settings.setThread("chat", "general", { repositories: [lyrica("bot"), { name: "ada/notes", account: "ada" }] });
    for (const id of ["review", "sub"]) expect(settings.effective(id).repositories).toEqual([lyrica("bot"), { name: "ada/notes", account: "ada" }]);
    // A child that didn't have it doesn't get it.
    expect(settings.effective("narrow").repositories).toEqual([{ name: "ada/notes", account: "ada" }]);
    // Taken away is still taken away.
    settings.setThread("chat", "general", { repositories: [] });
    expect(settings.effective("review").repositories).toEqual([]);
  });

  it("gives a repository its parent gains to the children that had all of the parent's, read-only to a read-only one", async () => {
    const { settings } = await withAccounts();
    const notes = { name: "ada/notes", account: "ada" }, lyrica = { name: "xlc2022/lyrica", account: "ada" };
    settings.setThread("chat", "general", { repositories: [notes] });
    settings.inheritSettings("chat", "review", "general", {});
    settings.inheritSettings("review", "sub", "general", {});
    settings.inheritSettings("chat", "reader", "general", { repositories: [{ ...notes, readOnly: true }] });
    settings.inheritSettings("chat", "narrow", "general", { repositories: [] });
    settings.setThread("chat", "general", { repositories: [notes, lyrica] });
    for (const id of ["review", "sub"]) expect(settings.effective(id).repositories).toEqual([notes, lyrica]);
    expect(settings.effective("reader").repositories).toEqual([{ ...notes, readOnly: true }, { ...lyrica, readOnly: true }]);
    // One narrowed to fewer keeps its narrowing.
    expect(settings.effective("narrow").repositories).toEqual([]);
    // A scout started while the parent had none gets the first one read-only.
    settings.setThread("chat", "general", { repositories: [] });
    settings.inheritSettings("chat", "scout", "general", { repositories: [] });
    settings.setThread("chat", "general", { repositories: [lyrica] });
    expect(settings.effective("scout").repositories).toEqual([{ ...lyrica, readOnly: true }]);
    expect(settings.effective("review").repositories).toEqual([lyrica]);
    // A child started before the marker existed may have been read-only: it gains nothing, rather than a writable repository.
    settings.setThread("chat", "general", { repositories: [] });
    settings.inheritSettings("chat", "old", "general", { repositories: [] });
    (settings as unknown as { db: { prepare(sql: string): { run(...a: unknown[]): void } } }).db.prepare("DELETE FROM settings WHERE key = ?").run("workspace.readOnlyRepos.old");
    settings.setThread("chat", "general", { repositories: [lyrica] });
    expect(settings.effective("old").repositories).toEqual([]);
  });

  it("keeps a read-only repository read-only in a child, its children and its relay credential, whatever it's changed to", async () => {
    const { settings, workspace, thread } = await withAccounts();
    const lyrica = { name: "xlc2022/lyrica", account: "ada" };
    settings.setThread("chat", "general", { repositories: [lyrica] });
    settings.inheritSettings("chat", "review", "general", { repositories: [{ ...lyrica, readOnly: true }] });
    settings.inheritSettings("review", "sub", "general", {});
    expect(settings.effective("review").repositories).toEqual([{ ...lyrica, readOnly: true }]);
    // Its own child can't make it writable, and nor can a change to the child itself.
    settings.setThread("sub", "general", { repositories: [lyrica] });
    expect(settings.effective("sub").repositories).toEqual([{ ...lyrica, readOnly: true }]);
    settings.setThread("review", "general", { repositories: [lyrica] });
    expect(settings.effective("review").repositories).toEqual([{ ...lyrica, readOnly: true }]);
    expect(workspace.credentialsFor(thread("review")).forge.map((f) => f.readOnly)).toEqual([true]);
    expect(workspace.credentialsFor(thread("chat")).forge.map((f) => f.readOnly)).toEqual([undefined]);
  });

  it("lets a running command keep a repository's credential only while the thread has it, and closes a browser whose network changed", async () => {
    const { settings, workspace, thread, ada } = await withAccounts();
    const held = () => (workspace as unknown as { heldNow(t: ReturnType<typeof thread>, repo: string, host: string): unknown }).heldNow(thread("chat"), "xlc2022/lyrica", "github.com");
    settings.setThread("chat", "general", { internet: true, repositories: [{ name: "xlc2022/lyrica", account: "ada" }] });
    const token = settings.gitAccount("ada")!.token;
    expect(held()).toEqual({ token });
    // Its new name changes nothing, and nor does a switch: the run's network is the one it started with.
    await workspace.updateGitAccount(ada.id, "ada", { name: "work" });
    settings.setThread("chat", "general", { internet: false });
    expect(held()).toEqual({ token });
    const closed: string[] = [];
    for (const id of ["chat", "other"]) {
      const b = workspace.browser(thread(id)) as unknown as { child: unknown; placed: string; place(): string; close(): Promise<void> };
      Object.assign(b, { child: {}, placed: b.place(), close: async () => { closed.push(id); } });
    }
    settings.setThread("chat", "general", { pageReader: true });
    workspace.followNetwork(ada.id);
    expect(closed).toEqual([]);
    settings.setThread("chat", "general", { internet: true });
    workspace.followNetwork(ada.id);
    expect(closed).toEqual(["chat"]);
    workspace.removeGitAccount(ada.id, "work");
    expect(held()).toBeUndefined();
  });

  it("gives a repository's token only to a sandbox of its pool, in a thread that has it, that can reach its host, and each account only its own", async () => {
    const { workspace, settings, thread } = await withAccounts();
    // What each run's relay holds, as gitEnv shows it with the real tokens (a run gets placeholders).
    const forgeEnv = (t: ReturnType<typeof thread>) => gitEnv(workspace.credentialsFor(t).forge);
    expect(() => settings.setThread("p", "private", { repositories: [{ name: "xlc2022/lyrica", account: "ada" }] })).toThrow(/general Git account; a private thread/);
    expect(() => settings.setThread("g", "general", { repositories: [{ name: "ada/notes", account: "forge" }] })).toThrow(/private Git account; a general thread/);
    expect(() => settings.setThread("g", "general", { repositories: [{ name: "../x", account: "ada" }] })).toThrow(/owner\/name/);

    settings.setThread("code", "general", { repositories: [{ name: "xlc2022/lyrica", account: "ada" }, { name: "lyrica-bot/scratch.git", account: "bot" }] });
    const env = forgeEnv(thread("code"));
    // Page preview runs a page's code with none of it: no credentials, no network, every folder read-only.
    const spec = (target: unknown) => (target as { spec: SandboxSpec }).spec;
    const folder = mkdtempSync(join(tmpdir(), "lyrica-preview-"));
    // Its folders, which need a mounted home here: only the spec is looked at.
    for (const dir of ["threadDir", "sharedDir", "reposDir", "workdirAlias", "cacheDir", "tmpDir"]) vi.spyOn(workspace as unknown as Record<string, () => string>, dir).mockReturnValue(folder);
    expect(spec(workspace.targetFor(thread("code"))).credentials?.forge.length).toBe(2);
    expect(spec(workspace.previewTargetFor(thread("code")))).toMatchObject({ network: { internet: false, services: false, hosts: [] }, readOnly: true, reposReadOnly: true });
    expect(spec(workspace.previewTargetFor(thread("code"))).credentials).toBeUndefined();
    vi.restoreAllMocks();
    rmSync(folder, { recursive: true, force: true });
    const helpers = Object.entries(env).filter(([k]) => k.startsWith("GIT_CONFIG_KEY_")).map(([k, v]) => [v, env[k.replace("KEY", "VALUE")]]);
    expect(helpers.map(([k]) => k)).toEqual([
      "credential.https://github.com.useHttpPath", "credential.https://github.com/xlc2022/lyrica.git.helper", "credential.https://github.com/lyrica-bot/scratch.git.helper",
    ]);
    // Each helper reads its own pair of variables, so two accounts on one host never mix.
    expect(helpers[1]![1]).toContain("$LYRICA_GIT_TOKEN_0");
    expect(env).toMatchObject({ LYRICA_GIT_USER_0: "ada", LYRICA_GIT_TOKEN_0: "ada-token", LYRICA_GIT_USER_1: "lyrica-bot", LYRICA_GIT_TOKEN_1: TOKEN, LYRICA_GIT_COUNT: "2",
      LYRICA_GIT_REPO_0: "github.com/xlc2022/lyrica", LYRICA_GIT_KIND_0: "github", LYRICA_GIT_REPO_1: "github.com/lyrica-bot/scratch" });
    // GH_TOKEN is one value, so it is never set: the gh wrapper picks by the clone (core/test/forge.test.ts).
    expect(env.GH_TOKEN).toBeUndefined();
    expect(JSON.stringify(env)).not.toContain("forge-token");
    expect(workspace.repositoriesFor(thread("code")).map((r) => r.path)).toEqual(["/workspace/repos/lyrica", "/workspace/repos/scratch"]);

    // Without the repository, or without a way to its host.
    expect(forgeEnv(thread("other"))).toEqual({});
    settings.setThread("code", "general", { internet: false });
    expect(forgeEnv(thread("code"))).toEqual({});
    settings.setThread("code", "general", { hosts: ["github.com"] });
    expect(forgeEnv(thread("code")).LYRICA_GIT_TOKEN_0).toBe("ada-token");

    // A private thread: only with the host allowed, and only its private account's token, for tea.
    settings.setThread("p", "private", { repositories: [{ name: "ada/notes", account: "forge" }] });
    expect(forgeEnv(thread("p", "private"))).toEqual({});
    settings.setThread("p", "private", { hosts: ["127.0.0.1:3000"] });
    expect(forgeEnv(thread("p", "private"))).toMatchObject({ LYRICA_GIT_COUNT: "1", LYRICA_GIT_TOKEN_0: "forge-token", LYRICA_GIT_REPO_0: "127.0.0.1:3000/ada/notes", LYRICA_GIT_KIND_0: "forgejo" });
    expect(JSON.stringify(forgeEnv(thread("p", "private")))).not.toContain("ada-token");
  });

  it("takes a removed account's repositories, or one taken off a project, from its running threads at once", async () => {
    const { settings } = await withAccounts();
    const lyrica = { name: "xlc2022/lyrica", account: "ada" };
    const scratch = { name: "lyrica-bot/scratch", account: "bot" };
    settings.setThread("project", "general", { repositories: [lyrica, scratch] });
    settings.inheritSettings("project", "thread", "general");
    expect(settings.effective("thread").repositories).toEqual([lyrica, scratch]);
    expect(() => settings.setThread("thread", "general", { repositories: [lyrica, scratch, { name: "ada/other", account: "ada" }] })).toThrow(/isn't in the parent thread's repositories/);
    settings.setThread("project", "general", { repositories: [lyrica] });
    expect(settings.effective("thread").repositories).toEqual([lyrica]);
    // Given back to the project, it comes back to the thread, which still had all the project's.
    settings.setThread("project", "general", { repositories: [lyrica, scratch] });
    expect(settings.effective("thread").repositories).toEqual([lyrica, scratch]);
    settings.removeGitAccount("ada");
    expect(settings.effective("project").repositories).toEqual([scratch]);
    expect(settings.effective("thread").repositories).toEqual([scratch]);
    // A new pool, or a new name, follows too.
    settings.updateGitAccount("bot", { name: "robot" });
    expect(settings.effective("project").repositories).toEqual([{ ...scratch, account: "robot" }]);
    settings.addGitAccount({ name: "gitea", kind: "gitea", host: "127.0.0.1", account: "ada", token: "t", pool: "general", offNetwork: false });
    settings.setThread("project", "general", { repositories: [{ ...scratch, account: "robot" }, { name: "ada/notes", account: "gitea" }] });
    settings.updateGitAccount("gitea", { pool: "private" });
    expect(settings.effective("project").repositories).toEqual([{ ...scratch, account: "robot" }]);
  });

  it("gives each host's no-reply address for an account's commits", () => {
    expect(noReplyEmail({ kind: "github", host: "github.com", account: "lyrica-bot" }, { id: 42 })).toBe("42+lyrica-bot@users.noreply.github.com");
    expect(noReplyEmail({ kind: "github", host: "github.com", account: "lyrica-bot" })).toBe("lyrica-bot@users.noreply.github.com");
    // Gitea's /user gives the account its real email even when it is hidden: never that.
    expect(noReplyEmail({ kind: "forgejo", host: "forge.lan:3000", account: "ada" }, { email: "ada@example.test" } as { id?: unknown })).toBe("ada@noreply.forge.lan");
    expect(noReplyEmail({ kind: "gitea", host: "forge.lan:3000", account: "ada" })).toBe("ada@noreply.forge.lan");
  });

  it("lists what an account can see, and records a rejected token", async () => {
    const { ada, workspace, settings } = await withAccounts(forge({ ada: "ada-token", "lyrica-bot": TOKEN }, ["xlc2022/lyrica", "xlc2022/dotfiles"]));
    expect(await workspace.listRepositories(ada.id, "ada", "dot")).toEqual([{ name: "xlc2022/dotfiles", account: "ada" }]);
    settings.addGitAccount({ name: "old", kind: "gitea", host: "127.0.0.1", account: "ada", token: "expired", pool: "general", offNetwork: false });
    await expect(workspace.listRepositories(ada.id, "old")).rejects.toThrow(/rejected the token/);
    expect(settings.gitAccount("old")!.state?.kind).toBe("rejected");
    await expect(workspace.setGitToken(ada.id, "old", "wrong")).rejects.toThrow(/rejected/);
    expect(settings.gitAccount("old")!.token).toBe("expired");
  });
});

describe("MCP servers", () => {
  it("checks a server before saving it, and keeps a private one on the operator's network unless the user confirms", async () => {
    const { ada, workspace, settings } = await setup();
    const house = await testMcpServer({ token: "ha-token", instructions: "Home Assistant: lights and sensors.\nMore." });
    try {
      await expect(workspace.addMcpServer(ada.id, { name: "house", url: house.url, token: "wrong", pool: "private" })).rejects.toThrow(/rejected the token/);
      expect(settings.mcpServer("house")).toBeUndefined();
      await expect(workspace.addMcpServer(ada.id, { name: "away", url: "http://192.0.2.7/mcp", pool: "private" })).rejects.toThrow(/outside your network/);
      await expect(workspace.addMcpServer(ada.id, { name: "plain", url: house.url, token: "ha-token", pool: "general" })).rejects.toThrow(/only over https/);
      await expect(workspace.addMcpServer(ada.id, { name: "local", url: "stdio:npx server", pool: "private" })).rejects.toThrow(/starts with https:/);
      // The Name field's rule says plainly that a space is the problem.
      await expect(workspace.addMcpServer(ada.id, { name: "NixOS MCP", url: house.url, pool: "private" })).rejects.toThrow("the name uses letters, digits, '_' and '-', with no spaces, up to 40");
      await expect(workspace.addMcpServer(ada.id, { name: "both", url: house.url, command: ["server"], pool: "private" })).rejects.toThrow(/URL or a command, not both/);
      const m = await workspace.addMcpServer(ada.id, { name: "house", url: house.url, token: "ha-token", pool: "private" });
      expect(m).toMatchObject({ tools: 2, description: "Home Assistant: lights and sensors.", offNetwork: false, state: { kind: "online" } });
      // Names that are one server to Pi.
      settings.addMcpServer({ name: "my-house", url: house.url, token: "", pool: "private", description: null, tools: 0, offNetwork: false });
      expect(() => settings.addMcpServer({ name: "my_house", url: house.url, token: "", pool: "private", description: null, tools: 0, offNetwork: false })).toThrow(/already exists/);
    } finally {
      await house.close();
    }
  });

  it("holds back a private server whose host has left the operator's network, and leaves that as the state the user confirms", async () => {
    const { ada, workspace, settings } = await setup();
    // Saved while on the operator's network; 192.0.2.7 is where a DNS change would have taken its name.
    settings.addMcpServer({ name: "away", url: "http://192.0.2.7/mcp", token: "", pool: "private", description: null, tools: 2, offNetwork: false });
    settings.setThread("t", "private", { mcpServers: ["away"] });
    const t = { userId: ada.id, pool: "private" as const, threadId: "t" };
    expect(await workspace.checkMcpServers(t)).toEqual([expect.stringMatching(/192.0.2.7 now resolves outside your network/)]);
    expect(workspace.mcpServersFor(t)).toEqual([]);
    // The refusal is the server's state, which is what offers Use anyway; Replace token would carry a token, so it checks first too.
    expect(settings.mcpServer("away")).toMatchObject({ offNetwork: false, state: { kind: "offNetwork" } });
    await expect(workspace.setMcpToken(ada.id, "away", "new-token")).rejects.toThrow(/192.0.2.7 now resolves outside your network/);
    expect(workspace.confirmMcpOffNetwork(ada.id, "away")).toMatchObject({ offNetwork: true, state: null });
    expect(await workspace.checkMcpServers(t)).toEqual([]);
    expect(workspace.mcpServersFor(t).map((m) => m.name)).toEqual(["away"]);
  });

  it("keeps a private server given by name usable while its name is looked up again", async () => {
    const { ada, workspace, settings } = await setup();
    settings.addMcpServer({ name: "house", url: "http://localhost:8123/mcp", token: "", pool: "private", description: null, tools: 2, offNetwork: false });
    settings.setThread("t", "private", { mcpServers: ["house"] });
    const t = { userId: ada.id, pool: "private" as const, threadId: "t" };
    await workspace.checkMcpServers(t);
    const again = workspace.checkMcpServers(t);
    expect(workspace.mcpServersFor(t).map((m) => m.name)).toEqual(["house"]);
    await again;
  });

  it("holds a server to its calls a day and a minute, counted across threads, and lets an unlimited one be", async () => {
    const { settings } = await setup();
    const base = { url: "https://mcp.example.com/mcp", pool: "general" as const, description: null, tools: 1, offNetwork: false };
    expect(() => settings.addMcpServer({ name: "ebay", ...base, dailyLimit: 0 })).toThrow(/Calls per day is a whole number/);
    expect(() => settings.addMcpServer({ name: "ebay", ...base, minuteLimit: 2.5 })).toThrow(/Calls per minute is a whole number/);
    settings.addMcpServer({ name: "ebay", ...base, dailyLimit: 3, minuteLimit: 2 });
    settings.addMcpServer({ name: "house", ...base, url: "http://127.0.0.1:8123/mcp" });
    // A day long past, so the wall clock's "today" has none of these.
    const t0 = new Date("2020-01-05T10:00:00Z");
    const at = (s: number) => new Date(t0.getTime() + s * 1000);
    // Two in a minute, then the minute's budget; a minute later the day's budget, which lasts until midnight UTC.
    expect(settings.mcpCallRefused("ebay", t0)).toBeUndefined();
    settings.recordMcpCall("ebay", t0);
    settings.recordMcpCall("ebay", at(1));
    expect(settings.mcpCallRefused("ebay", at(2))).toMatch(/2 calls a minute/);
    expect(settings.mcpCallRefused("ebay", at(61))).toBeUndefined();
    settings.recordMcpCall("ebay", at(61));
    expect(settings.mcpCallRefused("ebay", at(130))).toMatch(/budget of 3 calls for today.*midnight UTC/);
    expect(settings.mcpServer("ebay")!.callsToday).toBe(0); // today, by the wall clock
    expect(settings.mcpCallRefused("ebay", new Date("2020-01-06T00:00:01Z"))).toBeUndefined();
    // Another server's calls don't count, and one without limits is never refused.
    for (let i = 0; i < 10; i++) settings.recordMcpCall("house", at(i));
    expect(settings.mcpCallRefused("house", at(10))).toBeUndefined();
    // Limits change, follow a rename, and go with the server; the log is pruned to two days.
    settings.updateMcpServer("ebay", { dailyLimit: null, minuteLimit: 5 });
    expect(settings.mcpServer("ebay")).toMatchObject({ dailyLimit: null, minuteLimit: 5 });
    expect(settings.mcpCallRefused("ebay", at(130))).toBeUndefined();
    settings.updateMcpServer("ebay", { name: "bay" });
    expect(settings.mcpCallRefused("bay", at(2))).toBeUndefined();
    settings.updateMcpServer("bay", { minuteLimit: 2 });
    expect(settings.mcpCallRefused("bay", at(2))).toMatch(/2 calls a minute/);
    settings.recordMcpCall("bay", new Date("2020-01-08T10:00:00Z"));
    expect(settings.mcpCallRefused("bay", at(2))).toBeUndefined();
    settings.removeMcpServer("bay");
    expect(settings.mcpServer("bay")).toBeUndefined();
  });

  it("keeps a local server as a command with its environment, in either pool, with no host to check", async () => {
    const { ada, settings, workspace } = await setup();
    expect(() => settings.addMcpServer({ name: "ebay", url: "", command: [], pool: "general", description: null, tools: 0, offNetwork: false })).toThrow(/needs a URL or a command/);
    expect(() => settings.addMcpServer({ name: "ebay", url: "", command: ["ebay-mcp-server"], token: "t", pool: "general", description: null, tools: 0, offNetwork: false })).toThrow(/environment, not a token/);
    expect(() => settings.addMcpServer({ name: "docs", url: "https://mcp.example.com/mcp", env: { A: "b" }, pool: "general", description: null, tools: 0, offNetwork: false })).toThrow(/token, not an environment/);
    settings.addMcpServer({ name: "ebay", url: "", command: ["ebay-mcp-server", "--quiet"], env: { EBAY_CLIENT_ID: "id", EBAY_CLIENT_SECRET: "s" }, pool: "private", description: "eBay", tools: 4, offNetwork: true }, "online");
    const m = settings.mcpServer("ebay")!;
    expect(m).toMatchObject({ url: "", token: "", command: ["ebay-mcp-server", "--quiet"], env: { EBAY_CLIENT_ID: "id", EBAY_CLIENT_SECRET: "s" }, offNetwork: false, state: { kind: "online" } });
    expect(() => settings.setMcpToken("ebay", "t")).toThrow(/environment, not a token/);
    settings.setMcpEnv("ebay", { EBAY_CLIENT_ID: "id2", EBAY_CLIENT_SECRET: "s2" });
    expect(settings.mcpServer("ebay")!.env).toEqual({ EBAY_CLIENT_ID: "id2", EBAY_CLIENT_SECRET: "s2" });
    // A changed command is a new server to check; a renamed one keeps its state.
    settings.updateMcpServer("ebay", { command: ["ebay-mcp-server"] });
    expect(settings.mcpServer("ebay")!.state).toBeNull();
    settings.mcpServerState("ebay", "online");
    settings.updateMcpServer("ebay", { name: "ebay2" });
    expect(settings.mcpServer("ebay2")!.state?.kind).toBe("online");
    expect(() => settings.updateMcpServer("ebay2", { url: "https://x.example.com/mcp" })).toThrow(/not both/);
    // A private thread gets it at once: there is no host to pass the own-network check.
    settings.setThread("p", "private", { mcpServers: ["ebay2"] });
    const t = { userId: ada.id, pool: "private" as const, threadId: "p" };
    expect(workspace.mcpServersFor(t)).toEqual([{ name: "ebay2", url: "", token: "", command: ["ebay-mcp-server"], description: "eBay" }]);
    expect(await workspace.checkMcpServers(t)).toEqual([]);
    await expect(workspace.setMcpToken(ada.id, "ebay2", "t")).rejects.toThrow(/local server/);
    await expect(workspace.startMcpServer({ ...t, threadId: "other" }, "ebay2")).rejects.toThrow(/isn't one of this thread's local MCP servers/);
  });

  it("never gives a private thread a general server, and takes one off a project from its running threads at once", async () => {
    const { ada, settings, workspace } = await setup();
    settings.addMcpServer({ name: "docs", url: "https://mcp.example.com/mcp", token: "t", pool: "general", description: null, tools: 3, offNetwork: true });
    settings.addMcpServer({ name: "house", url: "http://127.0.0.1:8123/mcp", token: "", pool: "private", description: null, tools: 2, offNetwork: false });
    expect(() => settings.setThread("p", "private", { mcpServers: ["docs"] })).toThrow(/general MCP server; a private thread/);
    expect(() => settings.setThread("g", "general", { mcpServers: ["house"] })).toThrow(/private MCP server; a general thread/);
    settings.setThread("p", "private", { mcpServers: ["house"] });
    // A private server is used only once its host has passed the check in this process.
    expect(workspace.mcpServersFor({ userId: ada.id, pool: "private", threadId: "p" })).toEqual([]);
    expect(await workspace.checkMcpServers({ userId: ada.id, pool: "private", threadId: "p" })).toEqual([]);
    // An older row of the wrong pool still gives nothing.
    expect(workspace.mcpServersFor({ userId: ada.id, pool: "general", threadId: "p" })).toEqual([]);
    expect(workspace.mcpServersFor({ userId: ada.id, pool: "private", threadId: "p" }).map((m) => m.name)).toEqual(["house"]);

    settings.addMcpServer({ name: "cal", url: "https://cal.example.com/mcp", token: "", pool: "general", description: null, tools: 1, offNetwork: true });
    settings.setThread("project", "general", { mcpServers: ["docs", "cal"] });
    settings.inheritSettings("project", "thread", "general");
    const running = () => workspace.mcpServersFor({ userId: ada.id, pool: "general", threadId: "thread" }).map((m) => m.name);
    expect(running()).toEqual(["docs", "cal"]);
    settings.setThread("project", "general", { mcpServers: ["cal"] });
    expect(running()).toEqual(["cal"]);
    settings.setThread("project", "general", { mcpServers: ["docs", "cal"] });
    expect(running()).toEqual(["cal"]);
    settings.allowToolInThread("thread", "cal", "add_event");
    settings.updateMcpServer("cal", { name: "calendar" });
    expect(running()).toEqual(["calendar"]);
    expect(settings.toolAllowedInThread("thread", "calendar", "add_event")).toBe(true);
    settings.removeMcpServer("calendar");
    expect(running()).toEqual([]);
    expect(settings.toolAllowedInThread("thread", "calendar", "add_event")).toBe(false);
  });

  it("cuts a long result before Pi sees it and names a binary resource instead of keeping it", () => {
    const long = keepResult({ content: [{ type: "text", text: "a".repeat(30_000) }] }) as { content: { text: string }[] };
    expect(Buffer.byteLength(long.content[0]!.text)).toBeLessThanOrEqual(MCP_RESULT_BYTES);
    expect(long.content[0]!.text).toMatch(/bytes cut/);
    const blob = keepResult({ content: [{ type: "resource", resource: { uri: "file:///x.pdf", mimeType: "application/pdf", blob: "AAAA" } }] }) as { content: { type: string; text: string }[] };
    expect(blob.content).toEqual([{ type: "text", text: "[A binary resource, file:///x.pdf, not shown]" }]);
  });

  it("counts every block as text before it cuts, and passes on only pictures a provider takes", () => {
    const links = keepResult({ content: Array.from({ length: 400 }, (_, i) => ({ type: "resource_link", uri: `file:///notes/${i}.md`, name: `note ${i}`, description: "x".repeat(60) })) }) as { content: { text: string }[] };
    expect(links.content).toHaveLength(1);
    expect(Buffer.byteLength(links.content[0]!.text)).toBeLessThanOrEqual(MCP_RESULT_BYTES);
    const png = "iVBORw0KGgoAAAANSUhEUg==", svg = Buffer.from("<svg><text>Ada</text></svg>").toString("base64");
    expect(keepResult({ content: [
      { type: "image", data: png, mimeType: "image/png" }, { type: "image", data: svg, mimeType: "image/svg+xml" },
      { type: "resource", resource: { uri: "ui://chart", mimeType: "image/svg+xml", blob: svg } }, { type: "image", data: "Qk0=", mimeType: "image/bmp" },
      { type: "resource", resource: { uri: "file:///a.csv", mimeType: "text/csv; charset=utf-8", blob: Buffer.from("a,é").toString("base64") } },
      { type: "resource", resource: { uri: "file:///b.txt", mimeType: "text/plain", blob: "/w==" } },
    ] })).toEqual({ content: [
      { type: "image", data: png, mimeType: "image/png" }, { type: "text", text: "<svg><text>Ada</text></svg>" },
      { type: "text", text: "<svg><text>Ada</text></svg>" }, { type: "text", text: "[An image (image/bmp), not shown]" },
      { type: "text", text: "a,é" }, { type: "text", text: "[A binary resource, file:///b.txt, not shown]" },
    ] });
  });

  it("filters the answers of a server that sends ids back as text, or speaks only MCP 2026-07-28", async () => {
    for (const stateless of [false, true]) {
      const states: string[] = [];
      const answer = (m: { method: string }): { result?: unknown; error?: unknown } => {
        const offers = { capabilities: { tools: {}, resources: {} }, serverInfo: { name: "t", version: "1" } };
        if (m.method === "initialize") return stateless ? { error: { code: -32022, message: "unsupported version", data: { supported: ["2026-07-28"] } } } : { result: { protocolVersion: "2025-06-18", ...offers } };
        if (m.method === "server/discover") return { result: { resultType: "complete", supportedVersions: ["2026-07-28"], ...offers } };
        if (m.method === "tools/list") return { result: { resultType: "complete", tools: [{ name: "find", description: "Finds.", inputSchema: { type: "object", properties: { id: { type: "string" }, url: { type: "string" } }, anyOf: [{ required: ["id"] }, { required: ["url"] }] } }] } };
        return { result: { resultType: "complete", content: [{ type: "text", text: "a".repeat(30_000) }] } };
      };
      const f = (async (_url: string, init: RequestInit) => {
        if (init.method !== "POST") return new Response(null, { status: 405 });
        const m = JSON.parse(String(init.body)) as { id?: number; method: string };
        if (m.id === undefined) return new Response(null, { status: 202 });
        return Response.json({ jsonrpc: "2.0", id: stateless ? m.id : String(m.id), ...answer(m) });
      }) as typeof fetch;
      const client = new McpClient({ name: "t", version: "1" });
      await client.connect(mcpTransport({ url: "http://house.example/mcp", fetch: f, state: (s) => states.push(s) }));
      expect(client.serverCapabilities).toEqual({ tools: {} });
      expect(states.at(-1)).toBe("online");
      const [tool] = await client.listTools();
      expect(tool).toMatchObject({ description: "Input constraint: Provide parameters for at least one of: (id) or (url).\n\nFinds.", inputSchema: { type: "object", properties: { id: {}, url: {} } } });
      expect(tool!.inputSchema).not.toHaveProperty("anyOf");
      const { content } = await client.callTool("find", {});
      expect(Buffer.byteLength((content[0] as { text: string }).text)).toBeLessThanOrEqual(MCP_RESULT_BYTES);
      await client.close();
    }
  });
});

describe("a remote MCP server's state", () => {
  it("follows each answer: one call's own refusal says nothing of the server, a refused token or no answer does", async () => {
    const states: string[] = [];
    let reply: number | "error" | "down" = 200;
    const f = (async (_url: string, init: RequestInit) => {
      if (init.method !== "POST") return new Response(null, { status: 405 });
      const m = JSON.parse(String(init.body)) as { id?: number; method: string };
      if (m.id === undefined) return new Response(null, { status: 202 });
      if (reply === "down") throw new TypeError("fetch failed");
      if (reply === "error") return Response.json({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "no such tool" } });
      if (reply !== 200) return new Response("no", { status: reply });
      return Response.json({ jsonrpc: "2.0", id: m.id, result: m.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "t", version: "1" } } : { content: [] } });
    }) as typeof fetch;
    const client = new McpClient({ name: "t", version: "1" });
    await client.connect(mcpTransport({ url: "http://house.example/mcp", fetch: f, state: (s) => states.push(s) }));
    const after = async (r: typeof reply) => {
      states.length = 0; reply = r;
      await client.callTool("find", {}).catch(() => {});
      return states;
    };
    expect(await after(403)).toEqual([]);
    expect(await after(500)).toEqual([]);
    expect(await after(401)).toEqual(["rejected"]);
    expect(await after(503)).toEqual(["unreachable"]);
    expect(await after("down")).toEqual(["unreachable"]);
    expect(await after("error")).toEqual(["online"]);
    expect(await after(200)).toEqual(["online"]);
    await client.close();
  });
});

describe("modes and switches", () => {
  it("starts new threads in the user's default mode", async () => {
    const { settings } = await setup();
    expect(settings.defaultMode()).toBe("auto");
    settings.setDefaultMode("plan");
    expect(settings.startThread("t1", "general")).toMatchObject({ mode: "plan" });
    settings.setDefaultMode("ask");
    // A thread keeps the mode it started in.
    expect(settings.thread("t1").mode).toBe("plan");
    expect(settings.startThread("t2", "general").mode).toBe("ask");
    expect(() => settings.setDefaultMode("ask-changes" as never)).toThrow(/unknown permission mode/);
    // A thread from before modes were saved keeps Auto, whatever the default.
    expect(settings.thread("old").mode).toBe("auto");
  });

  it("offers Bypass permissions only while Allow bypass is on, and moves threads back to Auto when it goes off", async () => {
    const { settings } = await setup();
    settings.startThread("t1", "general");
    expect(settings.bypassAllowed()).toBe(false);
    expect(() => settings.setDefaultMode("bypass")).toThrow(/Allow bypass/);
    expect(() => settings.setThread("t1", "general", { mode: "bypass" })).toThrow(/Allow bypass/);
    settings.setBypassAllowed(true);
    settings.setDefaultMode("bypass");
    settings.setThread("t1", "general", { mode: "bypass" });
    expect(settings.effective("t1").mode).toBe("bypass");
    expect(settings.startThread("t2", "general").mode).toBe("bypass");
    // A server's Allow bypass: off by default, counted only while Allow bypass is on, and kept while it is off.
    settings.addMcpServer({ name: "house", url: "https://mcp.example.com/mcp", pool: "general", description: null, tools: 1, offNetwork: false });
    expect(settings.mcpBypassFor("house")).toBe(false);
    settings.updateMcpServer("house", { bypass: true });
    expect(settings.mcpBypassFor("house")).toBe(true);
    settings.setBypassAllowed(false);
    expect(settings.mcpBypassFor("house")).toBe(false);
    settings.setBypassAllowed(true);
    expect(settings.mcpBypassFor("house")).toBe(true);
    settings.setBypassAllowed(false);
    expect(settings.defaultMode()).toBe("auto");
    expect(settings.thread("t1").mode).toBe("auto");
    expect(settings.thread("t2").mode).toBe("auto");
  });

  it("give a subagent or child thread its parent's mode and switches or stricter ones, also when the parent changes later", async () => {
    const { settings } = await setup();
    settings.setThread("parent", "general", { mode: "ask", images: false });
    expect(settings.inheritSettings("parent", "child", "general")).toMatchObject({ mode: "ask", webSearch: true, images: false });
    // A child of an Ask thread can't run in Auto, or turn back on what its parent has off.
    expect(() => settings.inheritSettings("parent", "c2", "general", { mode: "auto" })).toThrow(/permission mode is ask/);
    expect(() => settings.setThread("child", "general", { mode: "acceptEdits" })).toThrow(/permission mode is ask/);
    expect(() => settings.setThread("child", "general", { images: true })).toThrow(/images off/);
    expect(settings.setThread("child", "general", { mode: "plan", webSearch: false })).toMatchObject({ mode: "plan", webSearch: false });
    settings.setThread("child", "general", { mode: "ask", webSearch: true });
    // What applies follows the parent as it is now, and every ancestor.
    settings.inheritSettings("child", "grandchild", "general");
    settings.setThread("parent", "general", { mode: "plan", webSearch: false });
    expect(settings.effective("grandchild")).toMatchObject({ mode: "plan", webSearch: false, images: false });
    expect(settings.thread("grandchild")).toMatchObject({ mode: "ask", webSearch: true });
  });

  it("keep a child working, narrowed, when its parent is made stricter", async () => {
    const { settings } = await setup();
    settings.setThread("parent", "general", { mode: "auto", internet: true, services: true, hosts: ["10.0.0.5"] });
    settings.inheritSettings("parent", "child", "general");
    settings.inheritSettings("child", "grandchild", "general");
    settings.setThread("parent", "general", { mode: "ask", webSearch: false, images: false, uploads: false, services: false, hosts: [] });
    for (const id of ["child", "grandchild"]) expect(settings.network(id, "general")).toMatchObject({ internet: true, uploads: false, services: false, hosts: [] });
    settings.setThread("parent", "general", { internet: false });
    expect(settings.network("grandchild", "general").internet).toBe(false);
    // Another change to the child goes through; one wider than the parent is still refused.
    settings.setThread("child", "general", { webSearch: false });
    expect(settings.effective("child")).toMatchObject({ mode: "ask", webSearch: false });
    expect(() => settings.setThread("child", "general", { internet: true })).toThrow(/no internet/);
    // On its own, it keeps what applied to it.
    settings.separate("grandchild", "general");
    expect(settings.effective("grandchild")).toMatchObject({ mode: "ask", webSearch: false });
    expect(settings.network("grandchild", "general")).toMatchObject({ internet: false, uploads: false, hosts: [] });
  });

  it("let the user choose a project thread's own mode, past the project chat's, while its subagents stay capped by it", async () => {
    const { settings } = await setup();
    settings.setBypassAllowed(true);
    settings.setThread("chat", "general", { mode: "auto" });
    settings.inheritSettings("chat", "task", "general");
    expect(() => settings.setThread("task", "general", { mode: "bypass" })).toThrow(/permission mode is auto/);
    expect(settings.setThread("task", "general", { mode: "bypass" }, { ownMode: true }).mode).toBe("bypass");
    expect(settings.effective("task").mode).toBe("bypass");
    // The chat made stricter later leaves it as chosen; its own subagent still follows it.
    settings.setThread("chat", "general", { mode: "ask" });
    expect(settings.effective("task").mode).toBe("bypass");
    settings.inheritSettings("task", "sub", "general");
    expect(settings.setThread("sub", "general", { mode: "bypass" }).mode).toBe("bypass");
    expect(settings.effective("sub").mode).toBe("bypass");
    settings.setThread("task", "general", { mode: "auto" });
    expect(settings.effective("sub").mode).toBe("auto");
    // Allow bypass off still moves it to Auto, and forgetting it drops the choice.
    settings.setThread("task", "general", { mode: "bypass" });
    settings.setBypassAllowed(false);
    expect(settings.effective("task").mode).toBe("auto");
    settings.setThreadWork("sub", { worktrees: [{ repo: "/srv/garden", path: "/srv/garden-sub", branch: "sub", base: "main" }] } as never);
    settings.forgetThreads(["task"]);
    expect(settings.ownMode("task")).toBe(false);
    // Nothing that names a forgotten thread stays, a record an earlier forget left included.
    const { db } = settings as unknown as { db: Db };
    db.prepare("INSERT INTO settings (key, value) VALUES ('workspace.narrowed.gone', '1')").run();
    settings.forgetThreads(["sub"]);
    settings.sweepThreads(() => () => false);
    expect(db.prepare("SELECT key FROM settings WHERE key LIKE '%.sub' OR key LIKE '%.gone'").all()).toEqual([]);
  });
});

const unreachable: MachineConfig = {
  name: "nas", kind: "ssh", host: "127.0.0.1", port: 1, username: "lyrica", privateKey: generateSshKey("test").privateKey, root: null, asUser: false, nixos: false,
  hostKey: `SHA256:${"A".repeat(43)}`, pool: "general", limit: "ask", offNetwork: false, lastUsed: null, state: null,
};
/** The real client: a sandboxed helper per connection. */
const helper = (sandbox: HelperSandbox = { exclude: [] }) => ({ transport: sandboxedTransport(() => sandbox) });

describe("ssh machines", () => {

  it("fail without falling back to local execution", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lyrica-ssh-"));
    dirs.push(dir);
    const marker = join(dir, "ran-locally");
    const ops = new SshTarget(unreachable, helper()).ops();
    await expect(ops.bash.exec(`touch ${marker}`, dir, { onData: () => {} })).rejects.toThrow(/ssh nas/);
    await expect(ops.write.writeFile(marker, "x")).rejects.toThrow(/ssh nas/);
    await expect(ops.read.readFile("/etc/hostname")).rejects.toThrow(/ssh nas/);
    expect(existsSync(marker)).toBe(false);
  });

  it("fail when the SSH helper can't start, with no client in lyricad to fall back to", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lyrica-ssh-"));
    dirs.push(dir);
    const marker = join(dir, "ran-locally");
    for (const sandbox of [{ exclude: [], bwrap: "/nonexistent/bwrap", pasta: "/nonexistent/pasta" }, { exclude: [], refused: "the sandbox flushed the rules" }]) {
      const ops = new SshTarget(unreachable, helper(sandbox)).ops();
      await expect(ops.bash.exec(`touch ${marker}`, dir, { onData: () => {} })).rejects.toThrow(/ssh nas: .*(SSH helper|no sandbox)/);
      await expect(ops.read.readFile("/etc/hostname")).rejects.toThrow(/ssh nas/);
    }
    expect(existsSync(marker)).toBe(false);
  });

  it("keep file tools inside the root", async () => {
    const ops = new SshTarget({ ...unreachable, root: "/srv/lyrica" }, helper()).ops();
    await expect(ops.read.readFile("/srv/lyrica/../etc/passwd")).rejects.toThrow(/outside \/srv\/lyrica/);
    await expect(ops.write.writeFile("/etc/passwd", "x")).rejects.toThrow(/outside/);
  });

  it("are granted per thread and stored with the user's settings", async () => {
    const { keyring, users, ada, settings } = await setup();
    settings.addMachine({ ...unreachable, root: "/srv/lyrica" }, unreachable.hostKey!);
    settings.setThread("t1", "general", { machines: ["nas"] });
    const workspace = new Workspace(keyring, users, { excludePorts: [], threadTmp: "home" });
    const thread = { userId: ada.id, pool: "general" as const, threadId: "t1" };
    expect(workspace.targetFor(thread, "nas").name).toBe("ssh:nas");
    expect(workspace.folders(thread)).toEqual(["nas:/srv/lyrica"]);
    expect(() => settings.setThread("t1", "general", { machines: ["nope"] })).toThrow(/no machine nope/);
  });
});

/** Waits until something accepts connections on `port`, or `server` exits. */
async function listening(port: number, server: ReturnType<typeof spawn>, log: () => string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (server.exitCode !== null) throw new Error(`sshd exited: ${log()}`);
    const up = await new Promise<boolean>((resolve) => {
      const s = connect(port, "127.0.0.1", () => { s.end(); resolve(true); });
      s.on("error", () => resolve(false));
    });
    if (up) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`sshd isn't listening: ${log()}`);
}

// A real round trip against a throwaway sshd, run as the current user, through
// the sandboxed helper. Skipped where sshd, bwrap or pasta isn't installed or
// the tests run as root; CI has them all.
const sshd = "/usr/sbin/sshd";
const helperRunnable = existsSync(sshd) && process.getuid?.() !== 0 && has("bwrap") && has("pasta") && has("nft") && existsSync("/dev/net/tun");
if (process.env.LYRICA_SANDBOX_TESTS === "require" && !helperRunnable) throw new Error("ssh tests required but sshd, bwrap, pasta, nft or /dev/net/tun is missing");
/** A throwaway sshd on this machine, run as the current user, with `root` made in its folder. */
const startSshd = (options: string[] = []) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "lyrica-sshd-")));
  dirs.push(dir);
  const key = generateSshKey("lyrica");
  const hostKey = generateSshKey("host");
  writeFileSync(join(dir, "authorized_keys"), `${key.publicKey}\n`, { mode: 0o600 });
  writeFileSync(join(dir, "host_key"), hostKey.privateKey, { mode: 0o600 });
  writeFileSync(join(dir, "sshd_config"), "Subsystem sftp internal-sftp\n"); // the system's may include files only root can read
  mkdirSync(join(dir, "root"));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const server = spawn(sshd, ["-D", "-e", "-f", join(dir, "sshd_config"), "-p", String(port), "-h", join(dir, "host_key"), "-o", `AuthorizedKeysFile=${join(dir, "authorized_keys")}`,
    "-o", "StrictModes=no", "-o", "UsePAM=no", "-o", `PidFile=${join(dir, "pid")}`, "-o", "ListenAddress=127.0.0.1", ...options.flatMap((o) => ["-o", o])], { stdio: ["ignore", "ignore", "pipe"] });
  let log = "";
  server.stderr.on("data", (d: Buffer) => { log += d.toString(); });
  return { dir, port, server, key, log: () => log, hostKey: `SHA256:${createHash("sha256").update(Buffer.from(hostKey.publicKey.split(" ")[1]!, "base64")).digest("base64")}` };
};

describe.skipIf(!helperRunnable)("an ssh target", () => {
  it("leaves nothing running on a machine that it stopped, closed or lost, and keeps a crowded or long-lived connection", async () => {
    // Session keys renewed after every MB, and four channels at once, one of them SFTP.
    const { dir, port, server, key, log, hostKey } = startSshd(["RekeyLimit=1M", "MaxSessions=4"]);
    try {
      await listening(port, server, log);
      const root = join(dir, "root");
      const target = new SshTarget({ ...unreachable, name: "local", port, username: userInfo().username, privateKey: key.privateKey, root, hostKey }, helper());
      const exec = (command: string, signal?: AbortSignal) => {
        let out = "";
        const done = target.ops().bash.exec(command, root, { onData: (d) => { out += d.toString(); }, signal });
        done.catch(() => {});
        return { done, out: () => out };
      };
      const until = async (ok: () => boolean) => { for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 50)); expect(ok()).toBe(true); };
      const pid = (name: string) => { try { return Number(readFileSync(join(root, name), "utf8")); } catch { return 0; } };
      const alive = (n: number) => { try { return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${n}/stat`, "utf8")); } catch { return false; } };
      const job = (name: string) => `sleep 300 & echo $! > ${name}; wait`;

      // The server shows its host key again at each renewal.
      expect(await exec("head -c 5000000 /dev/zero | wc -c; head -c 5000000 /dev/zero").done).toEqual({ exitCode: 0 });
      expect(await exec("true").done).toEqual({ exitCode: 0 });

      // With every channel taken, one more command is refused and the others run on; stopping one still ends what it started.
      const stop = new AbortController();
      const [a, b, c] = [exec(job("a"), stop.signal), exec(job("b")), exec(job("c"))];
      await until(() => !!pid("a") && !!pid("b") && !!pid("c"));
      await expect(machineReady(target)).rejects.toThrow(/Channel open failure/);
      stop.abort();
      await expect(a!.done).rejects.toThrow(/aborted/);
      await until(() => !alive(pid("a")));
      expect([alive(pid("b")), alive(pid("c"))]).toEqual([true, true]);

      // Stopped as it is sent, before its shell has started.
      const early = new AbortController();
      const e = exec("sleep 0.5; touch late", early.signal);
      setTimeout(() => early.abort(), 1);
      await expect(e.done).rejects.toThrow(/aborted/);
      await new Promise((r) => setTimeout(r, 1500));
      expect(existsSync(join(root, "late"))).toBe(false);

      // The connection drops: the command is said to run on, and the next connection ends it.
      // sshd's process for the connection, and the one it forked to run it.
      const under = (of: number) => execFileSync("sh", ["-c", `ps -o pid= --ppid ${of} || true`]).toString().split("\n").map(Number).filter(Boolean);
      for (const p of under(server.pid!).flatMap((s) => [s, ...under(s).filter((c) => /notty/.test(readFileSync(`/proc/${c}/cmdline`, "utf8")))])) process.kill(p, "SIGKILL");
      await expect(b!.done).rejects.toThrow();
      expect(b!.out()).toContain("The connection to local was lost, so this command may still be running there. The next connection stops it.");
      await expect(c!.done).rejects.toThrow();
      expect([alive(pid("b")), alive(pid("c"))]).toEqual([true, true]);
      await exec("true").done;
      await until(() => !alive(pid("b")) && !alive(pid("c")));

      // Closing the connection, as Lock does, ends what runs there first.
      const d = exec(job("d"));
      await until(() => !!pid("d"));
      await target.close();
      expect(alive(pid("d"))).toBe(false);
      await expect(d.done).rejects.toThrow(/connection was closed/);
    } finally {
      server.kill();
    }
  }, 60_000);

  it("reads, writes, edits and runs commands remotely, with the confirmed host key", async () => {
    const { dir, port, server, key, log } = startSshd();
    try {
      await listening(port, server, log);
      // Probing reads the key the server shows, the way Add machine does.
      const { keyring, users, ada } = await setup();
      const probe = new Workspace(keyring, users, { excludePorts: [], threadTmp: "home" });
      const first = await probe.probeMachine(ada.id, "ada", { name: "local", address: `${userInfo().username}@127.0.0.1:${port}` });
      expect(first.fingerprint).toMatch(/^SHA256:/);
      expect(first.login).toBe(false); // the draft's key isn't installed
      expect(first.keyLine).toMatch(/^restrict ssh-ed25519 /);
      // Replace key tries the machine as saved, with the key the server has, so that login works.
      probe.settings(ada.id).addMachine({ name: "local", host: "127.0.0.1", port, username: userInfo().username, privateKey: key.privateKey, root: null, pool: "general", offNetwork: false }, first.fingerprint!);
      const saved = await probe.probeMachine(ada.id, "ada", { name: "local", address: "", replace: true });
      expect(saved).toMatchObject({ fingerprint: first.fingerprint, login: true });
      expect(saved.draft).toBeUndefined();
      const target = new SshTarget({
        ...unreachable, name: "local", port, username: userInfo().username, privateKey: key.privateKey, root: join(dir, "root"), hostKey: first.fingerprint!,
      }, helper());
      const ops = target.ops();
      const file = join(dir, "root", "todo.txt");
      await ops.write.writeFile(file, "buy milk\n");
      await ops.edit.access(file);
      expect((await ops.read.readFile(file)).toString()).toBe("buy milk\n");
      // Writes replace the file in one rename, keep its mode and leave no temp file behind.
      chmodSync(file, 0o640);
      await Promise.all([ops.write.writeFile(file, "x".repeat(1 << 20)), ...Array.from({ length: 8 }, () =>
        ops.read.readFile(file).then((b) => expect(["buy milk\n", "x".repeat(1 << 20)]).toContain(b.toString())))]);
      expect(statSync(file).mode & 0o777).toBe(0o640);
      expect(readdirSync(join(dir, "root"))).toEqual(["todo.txt"]);
      symlinkSync(file, join(dir, "root", "link.txt"));
      await expect(ops.write.writeFile(join(dir, "root", "link.txt"), "no")).rejects.toThrow(/is a symlink/);
      rmSync(join(dir, "root", "link.txt"));
      await ops.write.writeFile(file, "buy milk\n");
      let out = "";
      const { exitCode } = await ops.bash.exec("pwd && cat todo.txt", "/elsewhere", { onData: (d) => { out += d.toString(); } });
      expect(exitCode).toBe(0);
      expect(out).toBe(`${join(dir, "root")}\nbuy milk\n`);
      // With no input to give, a command reads an empty /dev/null: `cat` ends, and rg searches the folder, not the connection.
      out = "";
      await ops.bash.exec("cat; readlink /proc/self/fd/0", dir, { onData: (d) => { out += d.toString(); }, timeout: 10 });
      expect(out).toBe("/dev/null\n");
      // A card's secret is the command's whole input: read, then the input ends, so a second read finds nothing.
      out = "";
      await ops.bash.exec('IFS= read -r k; echo "${#k}"; cat; echo end', dir, { onData: (d) => { out += d.toString(); }, stdin: Buffer.from("tskey-abc\n") });
      expect(out).toBe("9\nend\n");
      // A sudo password waits for the shell's ready line and the prompt of what the command execs, then goes to it alone.
      out = "";
      await ops.bash.exec(`exec /bin/sh -c 'printf p-1 >&2; IFS= read -r k; [ -e /proc/$PPID/fd/0 ] && echo held; echo "\${#k}"'`, dir,
        { onData: (d) => { out += d.toString(); }, stdin: Buffer.from("hunter2\n"), handOff: { ready: "r-1", prompt: "p-1" } });
      expect(out.replace("r-1\n", "").replace("p-1", "")).toBe("7\n");
      // A stopped command takes what it started with it, even a child that outlives its shell.
      const pidFile = join(dir, "root", "child.pid");
      const stop = new AbortController();
      const running = ops.bash.exec(`sleep 300 & echo $! > ${pidFile}; wait`, dir, { onData: () => {}, signal: stop.signal });
      running.catch(() => {});
      for (let i = 0; i < 100 && !existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 50));
      let child = Number(readFileSync(pidFile, "utf8"));
      expect(child).toBeGreaterThan(1);
      stop.abort();
      await expect(running).rejects.toThrow(/aborted/);
      // A zombie waiting to be reaped counts as gone: it runs nothing.
      const alive = () => { try { return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${child}/stat`, "utf8")); } catch { return false; } };
      for (let i = 0; i < 100 && alive(); i++) await new Promise((r) => setTimeout(r, 50));
      expect(alive()).toBe(false);
      rmSync(pidFile);
      // What a command leaves in the background holds the call open with its output: the time limit ends it, and says so.
      out = "";
      await expect(ops.bash.exec(`sleep 300 & echo $! > ${pidFile}\necho up`, dir, { onData: (d) => { out += d.toString(); }, timeout: 2 })).rejects.toThrow(/timeout/);
      expect(out).toMatch(/^up\n\n\[The command itself had ended; something it started in the background/);
      child = Number(readFileSync(pidFile, "utf8"));
      for (let i = 0; i < 100 && alive(); i++) await new Promise((r) => setTimeout(r, 50));
      expect(alive()).toBe(false);
      rmSync(pidFile);
      symlinkSync("/etc", join(dir, "root", "etc"));
      await expect(ops.read.readFile(join(dir, "root", "etc", "hostname"))).rejects.toThrow(/leads outside/);
      await expect(ops.write.writeFile(join(dir, "root", ".ssh", "authorized_keys"), "x")).rejects.toThrow(/SSH's or sudo's/);
      // A file past the read limit, or one that isn't a regular file (a pipe would never end), is refused before it is read.
      const big = join(dir, "root", "big.bin");
      writeFileSync(big, "");
      truncateSync(big, 65 * 1024 * 1024);
      await expect(ops.read.readFile(big)).rejects.toThrow(/larger than 64 MB/);
      execFileSync("mkfifo", [join(dir, "root", "pipe")]);
      await expect(ops.read.readFile(join(dir, "root", "pipe"))).rejects.toThrow(/isn't a regular file/);
      // copy reads in pieces: the size first, then each piece, never the whole file at once; a pipe is refused.
      const pieces: number[] = [];
      let sized = 0;
      await target.readChunks(big, 16 * 1024 * 1024, { onSize: (n) => { sized = n; }, onChunk: async (b) => { pieces.push(b.length); } });
      expect(sized).toBe(65 * 1024 * 1024);
      expect(pieces).toEqual([16, 16, 16, 16, 1].map((m) => m * 1024 * 1024));
      await expect(target.readChunks(join(dir, "root", "pipe"), 1024, { onSize: () => {}, onChunk: async () => {} })).rejects.toThrow(/isn't a regular file/);
      await target.close();
      const impostor = new SshTarget({ ...target["cfg"], hostKey: `SHA256:${"B".repeat(43)}` }, helper());
      await expect(impostor.ops().read.readFile(file)).rejects.toThrow(/ssh local: its host key changed/);
      await expect(impostor.ops().bash.exec(`touch ${join(dir, "ran-locally")}`, dir, { onData: () => {} })).rejects.toThrow(/host key changed/);
      expect(existsSync(join(dir, "ran-locally"))).toBe(false);
    } finally {
      server.kill();
    }
  });
});

describe.skipIf(!helperRunnable)("the ssh helper's sandbox", () => {
  const servers: Server[] = [];
  const listen = async (host: string, reply: string) => {
    const srv = createServer((c) => c.end(`${reply}\n`));
    servers.push(srv);
    await new Promise<void>((resolve) => srv.listen(0, host, resolve));
    return (srv.address() as { port: number }).port;
  };
  afterAll(() => { for (const s of servers) s.close(); });
  const tcp = (host: string, port: number) => `timeout 5 bash -c 'exec 3<>/dev/tcp/${host}/${port} && cat <&3' 2>&1`;
  const run = async (box: ReturnType<typeof helperSandbox>, script: string) =>
    (await box.run(["bash", "-c", script], { timeoutMs: 30_000 })).stdout.toString();

  it("hides lyricad's runtime directory, databases, code and process", async () => {
    const runtime = realpathSync(mkdtempSync(join(tmpdir(), "lyrica-runtime-")));
    dirs.push(runtime);
    writeFileSync(join(runtime, "self.db"), "keys");
    const keyring = fileURLToPath(new URL("../src/keyring.ts", import.meta.url));
    const box = helperSandbox("127.0.0.1", 22, { exclude: [] });
    const helper = fileURLToPath(new URL("../src/workspace/ssh-helper.ts", import.meta.url));
    const out = await run(box, `test -e ${runtime}/self.db && echo SEES-RUNTIME; test -e ${keyring} && echo SEES-CODE; test -e ${helper} && echo HAS-HELPER; echo DONE`);
    expect(out).toContain("DONE");
    expect(out).toContain("HAS-HELPER");
    expect(out).not.toMatch(/SEES-/);
    // Every process it can see: only its own.
    const ps = await run(box, "for f in /proc/[0-9]*/cmdline; do tr '\\0' ' ' < $f; echo; done");
    expect(ps).toContain("bwrap");
    expect(ps).not.toContain("vitest");
  });

  it("refuses a server without strict key exchange, and sends the key only after the host key is accepted", async () => {
    const hostKey = generateSshKey("host").privateKey;
    const key = generateSshKey("lyrica");
    const serve = async (strict: boolean) => {
      const tried: string[] = [];
      const srv = new ssh2.Server({ hostKeys: [hostKey] }, (c) => {
        c.on("error", () => {});
        c.on("authentication", (ctx) => { tried.push(ctx.method); ctx.method === "publickey" ? ctx.accept() : ctx.reject(["publickey"]); });
        c.on("ready", () => c.end());
      });
      await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
      const real = (srv.address() as { port: number }).port;
      // ssh2's server always offers strict key exchange. Without it, a proxy in the
      // middle strips the offer from the server's first packet, as a Terrapin attacker would.
      const proxy = createServer((inbound) => {
        const out = connect(real, "127.0.0.1");
        let seen = 0;
        out.on("data", (d: Buffer) => {
          if (!strict && seen < 8192) {
            const at = d.indexOf("kex-strict-s-v00@openssh.com");
            if (at >= 0) d.write("kex-strict-x", at);
          }
          seen += d.length;
          inbound.write(d);
        });
        inbound.pipe(out);
        for (const sock of [inbound, out]) sock.on("error", () => { inbound.destroy(); out.destroy(); });
        out.on("close", () => inbound.destroy());
        inbound.on("close", () => out.destroy());
      });
      await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
      const port = (proxy.address() as { port: number }).port;
      return { port, tried, close: () => { proxy.close(); srv.close(); } };
    };
    const to = (port: number) => ({ host: "127.0.0.1", port, username: "lyrica", privateKey: key.privateKey });
    const transport = sandboxedTransport(() => ({ exclude: [] }));

    // Not strict: refused before the host key is judged or any login is tried.
    const plain = await serve(false);
    let asked = false;
    await expect(transport.connect(to(plain.port), () => { asked = true; return true; })).rejects.toThrow(/strict key exchange/);
    expect(asked).toBe(false);
    expect(plain.tried).toEqual([]);
    plain.close();

    // A host key that isn't the confirmed one: no login is tried, so the key never left lyricad.
    const strict = await serve(true);
    await expect(transport.connect(to(strict.port), () => false)).rejects.toThrow(/host key changed/);
    expect(strict.tried).toEqual([]);
    // Accepted: the key goes, and logs in.
    await transport.connect(to(strict.port), () => true).catch(() => {}); // the server hangs up once logged in
    expect(strict.tried).toContain("publickey");
    strict.close();
  });

  it("reaches only the machine's address and port", async () => {
    const lan = Object.values(networkInterfaces()).flat().find((i) => i?.family === "IPv4" && !i.internal)?.address;
    const machine = await listen("0.0.0.0", "MACHINE");
    const other = await listen("0.0.0.0", "OTHER");
    const local = await run(helperSandbox("127.0.0.1", machine, { exclude: [] }), `${tcp("127.0.0.1", machine)}; ${tcp("127.0.0.1", other)}`);
    expect(local).toContain("MACHINE");
    expect(local).not.toContain("OTHER");
    if (lan) {
      // This host's LAN address as the machine: its other ports, and loopback, stay shut.
      const remote = await run(helperSandbox(lan, machine, { exclude: [] }), `${tcp(lan, machine)}; ${tcp(lan, other)}; ${tcp("127.0.0.1", machine)}`);
      expect(remote.match(/MACHINE/g)).toHaveLength(1);
      expect(remote).not.toContain("OTHER");
    }
    // lyricad's own ports stay shut even when they are the machine's.
    expect(await run(helperSandbox("127.0.0.1", machine, { exclude: [machine] }), tcp("127.0.0.1", machine))).not.toContain("MACHINE");
  });
});


describe("renaming keeps links", () => {
  it("spells a renamed file as each thread of the family writes it, and a link's target relative to its folder", async () => {
    const { ada, workspace, settings } = await setup();
    settings.startThread("web/project", "general");
    settings.inheritSettings("web/project", "web/child", "general");
    settings.startThread("web/other", "general");
    const child = { userId: ada.id, pool: "general" as const, threadId: "web/child" };
    const project = { ...child, threadId: "web/project" };
    const other = { ...child, threadId: "web/other" };
    // Renamed from the child, in /shared: the project chat names it under its own folder's shared/.
    expect(workspace.respellings(child, "/shared/a.png", "/shared/b.png", project)).toEqual([
      { from: "/workspace/shared/a.png", to: "/workspace/shared/b.png" }, { from: "shared/a.png", to: "shared/b.png", link: true },
      { from: "/shared/a.png", to: "/shared/b.png" }, { from: "/thread-workspaces/web%2Fproject/shared/a.png", to: "/thread-workspaces/web%2Fproject/shared/b.png" },
    ]);
    // Renamed in the child's own folder: the project chat and a sibling name it by the path the child handed over.
    settings.inheritSettings("web/project", "web/sibling", "general");
    for (const id of ["web/child", "web/sibling"]) settings.setThreadWork(id, { base: true, worktrees: [] });
    for (const c of [project, { ...child, threadId: "web/sibling" }]) {
      expect(workspace.respellings(child, "/workspace/a.png", "/workspace/b.png", c)).toEqual([{ from: "/thread-workspaces/web%2Fchild/a.png", to: "/thread-workspaces/web%2Fchild/b.png" }]);
    }
    expect(workspace.respellings(child, "/workspace/a.png", "/workspace/b.png", other)).toEqual([]);
    expect(workspace.respellings(project, "/workspace/shared/a.png", "/workspace/shared/b.png", child)).toContainEqual({ from: "/shared/a.png", to: "/shared/b.png" });
    // Another family's /workspace and /shared are other folders.
    expect(workspace.respellings(child, "/shared/a.png", "/shared/b.png", other)).toEqual([]);
    expect(workspace.respellings(project, "/workspace/a.png", "/workspace/b.png", other)).toEqual([]);
  });

  it("rewrites a path where it starts a word, a folder's files with it, and its percent-encoded twin", () => {
    const rewrite = pathRewriter([{ from: "/workspace/my cat.png", to: "/workspace/tabby.png" }, { from: "/workspace/pics", to: "/workspace/photos" }]);
    expect(rewrite("See /workspace/my cat.png. And ![x](/workspace/my%20cat.png) or file:///workspace/my cat.png!")).toBe(
      "See /workspace/tabby.png. And ![x](/workspace/tabby.png) or file:///workspace/tabby.png!");
    expect(rewrite("/workspace/pics/a.png /workspace/pics2/a.png /home/ada/workspace/pics /workspace/my cat.pngs")).toBe(
      "/workspace/photos/a.png /workspace/pics2/a.png /home/ada/workspace/pics /workspace/my cat.pngs");
    const link = pathRewriter([{ from: "pics/a.png", to: "pics/b.png", link: true }]);
    expect(link("[a]( <pics/a.png>) (pics/a.png)")).toBe("[a]( <pics/b.png>) (pics/a.png)");
    expect(link("[a](pics/a.png) and pics/a.png and [a](pics/a.png#top)")).toBe("[a](pics/b.png) and pics/a.png and [a](pics/b.png#top)");
  });
});

describe("the files a thread names", () => {
  it("finds bare paths, link targets relative to its folder and their decoded spelling, and nothing outside its folders", () => {
    expect(workspacePaths("Done: /workspace/videos/a.mp4. See ![x](images/my%20cat.png) and file:///shared/plan.md!").sort()).toEqual(
      ["/shared/plan.md", "/workspace/images/my cat.png", "/workspace/images/my%20cat.png", "/workspace/videos/a.mp4"]);
    expect(workspacePaths("/home/ada/workspace/a.png [x](https://example.com/a.png) [y](../../etc/passwd) /workspace/../etc/passwd")).toEqual([]);
  });
});

describe("which thread wrote a file", () => {
  it("gives each thread one part of /shared, named by its id, which its subagents write in too", async () => {
    const { ada, workspace, settings } = await setup();
    settings.startThread("web/project", "general");
    settings.inheritSettings("web/project", "web/child", "general");
    settings.inheritSettings("web/child", "web/sub", "general");
    const child = { userId: ada.id, pool: "general" as const, threadId: "web/child" };
    const shared = mkdtempSync(join(tmpdir(), "shared-"));
    expect(workspace.sharedOwn(child, shared)).toBe("web%2Fchild");
    // A subagent, and one it starts, write in the part of the thread that started them rather than leaving their own.
    expect(workspace.sharedOwn({ ...child, threadId: "web/sub", reposOf: "web/child", sharesAs: "web/child" }, shared)).toBe("web%2Fchild");
    expect(workspace.sharedOwn({ ...child, threadId: "web/sub2", reposOf: "web/sub", sharesAs: "web/child" }, shared)).toBe("web%2Fchild");
    expect(readdirSync(shared)).toEqual(["web%2Fchild"]);
    expect(workspace.forThread({ ...child, threadId: "web/sub2", reposOf: "web/sub", sharesAs: "web/child" }).family().handover).toBe("/shared/web%2Fchild");
  });

  it("keys a path by the folder that holds it, /shared by the family's top, and follows renames, deletes and listings", async () => {
    const { ada, workspace, settings } = await setup();
    settings.startThread("web/project", "general");
    settings.inheritSettings("web/project", "web/child", "general");
    const child = { userId: ada.id, pool: "general" as const, threadId: "web/child" };
    const project = { ...child, threadId: "web/project" };
    // A child thread works in its project's folder, and /shared is shared/ there.
    expect(workspace.originKey(child, "/workspace/site/index.html")).toEqual({ folder: "web/project", path: "site/index.html" });
    expect(workspace.originKey(child, "/shared/plan.md")).toEqual({ folder: "web/project", path: "shared/plan.md" });
    expect(workspace.originKey(child, "/srv/docs/a.txt")).toBeUndefined();
    // fileKey names one file the same for every thread that can write it; outside the thread's folders and grants, none.
    expect(workspace.fileKey(child, "/workspace/site/index.html")).toBe(workspace.fileKey(project, "/workspace/site/index.html"));
    expect(workspace.fileKey(child, "/workspace/site/index.html")).toBe("web/project:site/index.html");
    expect(workspace.fileKey(child, "/srv/docs/a.txt")).toBeUndefined();

    workspace.madeFiles(child, ["/workspace/site/index.html", "/shared/plan.md", "/workspace/.lyrica/thumbs/x.png"]);
    workspace.madeFiles(project, ["/workspace/notes.md"]);
    const entry = (path: string) => ({ name: path.split("/").pop()!, path, kind: "file" as const, size: 1, modified: "2026-10-20T00:00:00.000Z" });
    const seen = workspace.fileOrigins(project, [entry("/workspace/site/index.html"), entry("/workspace/shared/plan.md"), entry("/workspace/notes.md")]);
    expect(Object.fromEntries(seen)).toEqual({ "/workspace/site/index.html": "web/child", "/workspace/shared/plan.md": "web/child", "/workspace/notes.md": "web/project" });
    expect(settings.origins("web/project", [".lyrica/thumbs/x.png"]).size).toBe(0);

    // A command's sweep doesn't take a file another thread wrote while it ran.
    const since = new Date(Date.now() - 1000);
    workspace.madeFiles(project, ["/workspace/site/index.html"], since);
    expect(settings.origins("web/project", ["site/index.html"]).get("site/index.html")).toBe("web/child");
    workspace.madeFiles(project, ["/workspace/site/index.html"]);
    expect(settings.origins("web/project", ["site/index.html"]).get("site/index.html")).toBe("web/project");

    // A folder moved takes its files' records with it; one deleted takes them away.
    settings.moveOrigins("web/project", "site", "www");
    expect([...settings.origins("web/project", ["site/index.html", "www/index.html"]).keys()]).toEqual(["www/index.html"]);
    settings.dropOrigins("web/project", ["www"]);
    expect(settings.origins("web/project", ["www/index.html"]).size).toBe(0);
    // A name with LIKE's wildcards matches only itself.
    workspace.madeFiles(project, ["/workspace/a_b/x.txt", "/workspace/aXb/x.txt"]);
    settings.dropOrigins("web/project", ["a_b"]);
    expect([...settings.origins("web/project", ["a_b/x.txt", "aXb/x.txt"]).keys()]).toEqual(["aXb/x.txt"]);

    // An emoji's length, and a folder that differs only in case.
    workspace.madeFiles(project, ["/workspace/📁 pics/a.txt", "/workspace/docs/a.txt", "/workspace/Docs/b.txt"]);
    settings.moveOrigins("web/project", "📁 pics", "pics");
    settings.moveOrigins("web/project", "docs", "old");
    expect([...settings.origins("web/project", ["pics/a.txt", "old/a.txt", "old/b.txt", "Docs/b.txt"]).keys()]).toEqual(["pics/a.txt", "old/a.txt", "Docs/b.txt"]);
    settings.dropOrigins("web/project", ["pics", "old", "Docs"]);

    // A whole listing drops what is gone from that folder, and nothing deeper or elsewhere.
    workspace.madeFiles(project, ["/workspace/shared/old.md"]);
    workspace.fileOrigins(project, [entry("/workspace/shared/plan.md")], "/workspace/shared");
    expect([...settings.origins("web/project", ["shared/plan.md", "shared/old.md", "notes.md"]).keys()]).toEqual(["shared/plan.md", "notes.md"]);

    // A forgotten thread's records go, and those in its folder; the sweep takes what names a thread that is gone.
    settings.forgetOrigins(["web/child"], []);
    expect(settings.origins("web/project", ["shared/plan.md", "notes.md"]).size).toBe(1);
    expect(settings.sweepOrigins((id) => id !== "web/project")).toBe(2);
    expect(settings.origins("web/project", ["notes.md", "aXb/x.txt"]).size).toBe(0);
  });
});

describe("the sweep after the agent's command", () => {
  it("sweeps separate command windows one at a time, without sweeping the gaps between them", async () => {
    const { ada, workspace } = await setup();
    const t = { userId: ada.id, pool: "general" as const, threadId: "web/a" };
    const windows = [[1000, 1500], [2000, 2500], [3000, 3500]];
    const runs: number[][] = [];
    let release!: () => void;
    workspace.madeDuring = async (_t, since, until) => {
      runs.push([since.getTime(), until.getTime()]);
      await new Promise<void>((r) => { release = r; });
    };
    for (const [start, finish] of windows) workspace.sweepDuring(t, new Date(start!), new Date(finish!));
    for (let n = 1; n <= windows.length; n++) {
      await vi.waitFor(() => expect(runs).toEqual(windows.slice(0, n)));
      release();
    }
  });

  it("finds only files modified during the command in its writable folders", async () => {
    const { ada, host, workspace } = await setup();
    const t = { userId: ada.id, pool: "general" as const, threadId: "web/a" };
    const dir = join(host, "work"), shared = join(dir, "shared");
    const own = "web%2Fa", other = "web%2Fb";
    for (const part of [own, other]) mkdirSync(join(shared, part), { recursive: true });
    const files = [["before.txt", 100.25], ["during.txt", 100.75], ["after.txt", 101.25],
      [`shared/${own}/mine.txt`, 100.75], [`shared/${other}/theirs.txt`, 100.75]] as const;
    for (const [name, at] of files) {
      const file = join(dir, name);
      writeFileSync(file, name);
      utimesSync(file, at, at);
    }
    expect(execFileSync("cat", [join(shared, other, "theirs.txt")], { encoding: "utf8" })).toBe(`shared/${other}/theirs.txt`);
    vi.spyOn(workspace, "threadDir").mockReturnValue(dir);
    vi.spyOn(workspace, "sharedDir").mockReturnValue(shared);
    // Run the production pipeline against the fixture with both paths to the shared directory.
    const run = vi.spyOn(Sandbox.prototype, "run").mockImplementation(async ([sh, flag, script, start, finish, ...roots]) => {
      const local = roots.map(root => root.replace(/^\/workspace/, dir).replace(/^\/shared/, shared));
      const found = execFileSync(sh!, [flag!, script!.replaceAll("/workspace", dir), start!, finish!, ...local], { encoding: "utf8" });
      return { code: 0, signal: null, stdout: Buffer.from(found.replaceAll(`${shared}/`, "/shared/").replaceAll(`${dir}/`, "/workspace/")), stderr: Buffer.alloc(0) };
    });
    const found = vi.fn();
    try {
      await workspace.madeDuring(t, new Date(100_500), new Date(101_000), found);
      expect(found.mock.calls).toEqual([[["/workspace/during.txt", `/shared/${own}/mine.txt`]]]);

      // Between the command and its sweep, Files can remove the folder or put a file at that name.
      const leaf = join(shared, own);
      rmSync(leaf, { recursive: true });
      found.mockClear();
      await workspace.madeDuring(t, new Date(100_500), new Date(101_000), found);
      expect(existsSync(leaf)).toBe(false);
      expect(found.mock.calls).toEqual([[["/workspace/during.txt"]]]);
      writeFileSync(leaf, "replacement");
      utimesSync(leaf, 100.75, 100.75);
      found.mockClear();
      await workspace.madeDuring(t, new Date(100_500), new Date(101_000), found);
      expect(readFileSync(leaf, "utf8")).toBe("replacement");
      expect(found.mock.calls).toEqual([[["/workspace/during.txt"]]]);
    } finally { run.mockRestore(); }
  });

  it("blames nobody for a folder another thread's command could write in meanwhile", async () => {
    const { ada, host, workspace } = await setup();
    const a = { userId: ada.id, pool: "general" as const, threadId: "web/a" }, b = { ...a, threadId: "web/b" };
    // Two threads of a project that share their parent's folder, each with its own part of /shared.
    const dir = join(host, "common"), shared = join(dir, "shared");
    for (const part of ["web%2Fa", "web%2Fb"]) mkdirSync(join(shared, part), { recursive: true });
    for (const [name, at] of [["notes.md", 100.75], ["shared/web%2Fa/mine.txt", 100.75]] as const) {
      writeFileSync(join(dir, name), name);
      utimesSync(join(dir, name), at, at);
    }
    vi.spyOn(workspace, "threadDir").mockReturnValue(dir);
    vi.spyOn(workspace, "sharedDir").mockReturnValue(shared);
    const run = vi.spyOn(Sandbox.prototype, "run").mockImplementation(async ([sh, flag, script, start, finish, ...roots]) => {
      const local = roots.map(root => root.replace(/^\/workspace/, dir).replace(/^\/shared/, shared));
      const out = execFileSync(sh!, [flag!, script!.replaceAll("/workspace", dir), start!, finish!, ...local], { encoding: "utf8" });
      return { code: 0, signal: null, stdout: Buffer.from(out.replaceAll(`${shared}/`, "/shared/").replaceAll(`${dir}/`, "/workspace/")), stderr: Buffer.alloc(0) };
    });
    const found = vi.fn();
    try {
      // b's command starts during a's and is still running when a's ends: notes.md could be either's.
      workspace.commandStarted(a, new Date(100_500));
      workspace.commandStarted(b, new Date(100_600));
      workspace.sweepDuring(a, new Date(100_500), new Date(101_000), found);
      await vi.waitFor(() => expect(found).toHaveBeenCalled());
      // Only a writes its own part of /shared, so that file is still its own.
      expect(found.mock.calls).toEqual([[["/shared/web%2Fa/mine.txt"]]]);

      // Once b's run has ended before a's next one, the folder is a's alone again.
      workspace.sweepDuring(b, new Date(100_600), new Date(100_700));
      found.mockClear();
      await workspace.madeDuring(a, new Date(100_710), new Date(101_000), found);
      expect(found.mock.calls).toEqual([[["/workspace/notes.md", "/shared/web%2Fa/mine.txt"]]]);
    } finally { run.mockRestore(); }
  });
});

// The file viewer shows a file as text when its type is text (docs/ux.md, A file opened from a library).
describe("a served file's type", () => {
  const header = Buffer.from("#pragma once\nnamespace nzxt::api { struct Frame; }\n");
  it("is plain text for a source file whatever its extension", () => {
    expect(typeByName("/workspace/include/protocol.hpp", header)).toBe("text/plain; charset=utf-8");
    expect(typeByName("/workspace/Makefile", Buffer.from("all:\n\tcc main.c\n"))).toBe("text/plain; charset=utf-8");
    expect(typeByName("/workspace/empty.cfg", Buffer.alloc(0))).toBe("text/plain; charset=utf-8");
  });
  it("stays a download for binary bytes", () => {
    expect(typeByName("/workspace/model.bin", Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x00]))).toBe("application/octet-stream");
    expect(typeByName("/workspace/blob.dat", Buffer.from([0xc3, 0x28, 0x41]))).toBe("application/octet-stream");
  });
  it("keeps the types it knows by name", () => {
    expect(typeByName("/workspace/a.json", header)).toBe("application/json");
    expect(typeByName("/workspace/a.mp4", header)).toBe("video/mp4");
    expect(typeByName("/workspace/page.html")).toBe("text/plain; charset=utf-8");
  });
  it("allows a character cut off at the end of the sample", () => {
    const sample = Buffer.from("café ☕");
    expect(looksLikeText(sample.subarray(0, sample.length - 1))).toBe(true);
    expect(looksLikeText(Buffer.from("a\0b"))).toBe(false);
  });
});

describe("removeTrees", () => {
  it("removes folders on a worker thread without following a symlink out of them", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "lyrica-remove-")));
    try {
      const outside = join(root, "outside");
      mkdirSync(outside);
      writeFileSync(join(outside, "keep.txt"), "not the thread's");
      const thread = join(root, "threads", "web%2Ft");
      mkdirSync(join(thread, "repos", "node_modules", "pkg"), { recursive: true });
      writeFileSync(join(thread, "repos", "node_modules", "pkg", "index.js"), "");
      symlinkSync(outside, join(thread, "link"));
      // Go's module cache and a Nix store's paths are read-only.
      const mod = join(thread, "go", "pkg", "mod", "example.com@v1", "sub");
      mkdirSync(mod, { recursive: true });
      writeFileSync(join(mod, "f.go"), "");
      for (const dir of [mod, join(mod, "..")]) chmodSync(dir, 0o555);
      const store = join(root, "nix", "general", "store", "0-source");
      mkdirSync(store, { recursive: true });
      writeFileSync(join(store, "f"), "");
      chmodSync(store, 0o555);
      chmodSync(join(root, "nix", "general", "store"), 0o555);
      await removeTrees([thread, join(root, "missing"), join(root, "nix", "general")]);
      expect(existsSync(thread)).toBe(false);
      expect(existsSync(join(root, "nix", "general"))).toBe(false);
      expect(existsSync(join(outside, "keep.txt"))).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
