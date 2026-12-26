import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, constants, existsSync, lstatSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isIP } from "node:net";
import { join, posix } from "node:path";
import type { Readable, Writable } from "node:stream";
import { capOutput, maskSecrets, noInput, secretMasker, sniffImage, type ExecutionTarget, type ToolOps } from "./ops.ts";
import { randomBytes } from "node:crypto";
import { openRelay, relayPorts, type Relay } from "./relay.ts";
import type { Dialer } from "./mullvad.ts";
import { hostAddresses, nftRules, parseHost, pastaArgs, reachesHost, resolveAddresses, resolveHosts, SANDBOX_GATEWAY } from "./net.ts";
import { cleanPath, repositoryUrl, within, type GitAccountConfig, type Grant, type Network } from "./settings.ts";
import { libraryDirs, LIBS } from "./page.ts";
import { NIX_CONFIG, nixTools, registration, REGISTERED, SEED, type NixTools } from "./nix.ts";
import { CACHE_DIR, CACHE_ENV } from "./packages.ts";
import { joinCgroup } from "./cgroups.ts";

/** The thread's folder in the home workspace, as the agent sees it. */
export const WORKDIR = "/workspace";
/** The folder a thread shares with its parent, children and (in a project) every thread of the project, as the agent sees it. */
export const SHARED = "/shared";
/** Where each family member's folder is mounted for the others, and a code thread's own alias: `${FAMILY_ROOT}/<id>`. */
export const FAMILY_ROOT = "/thread-workspaces";

export interface SandboxSpec {
  /** Host path of the thread's folder in the home workspace. Mounted read-write at /workspace. None for the SSH helper. */
  workdir?: string;
  /** An additional unique sandbox path for this same folder; git records worktree paths repository-wide. */
  workdirAlias?: string;
  /** Host path of the folder its thread family shares, mounted at /shared: read-only when `sharedOwn` is set. */
  shared?: string;
  /** Its own subfolder of `shared` (which must exist), the one part of /shared it writes: /shared/<sharedOwn>. */
  sharedOwn?: string;
  /** Other family members' thread folders, mounted read-only, each at its `dest` (/thread-workspaces/<id>). */
  family?: { path: string; dest: string }[];
  /** Host folder mounted read-write at /tmp, so files there last between commands (a thread's, Workspace.tmpDir); otherwise /tmp is fresh each run. */
  tmp?: string;
  grants: Grant[];
  network: Network;
  /** Ports never reachable on any address, whatever the switches say: lyricad's own. */
  exclude?: number[];
  /** Ports never reachable on this machine's own addresses: lyricad's front door (Caddy). */
  front?: number[];
  /** The Mullvad tunnel's dialer (mullvad.ts), when one is set up: a network with Mullvad on goes out only through it. */
  mullvad?: Dialer;
  /** This machine's own addresses. Defaults to the host's, read at each run. */
  self?: string[];
  /** Other hosts (IPs or names, resolved at each run) where the front ports are never reachable: an external proxy, Lyrica's name. */
  frontHosts?: string[];
  /** Told, once per name, when a front-door name doesn't resolve on this machine: lyricad's log. */
  warn?: (line: string) => void;
  /**
   * Called with each grant's real path just before it is mounted, so the
   * grant can be checked against the current settings. Throws to refuse.
   */
  check?: (grant: Grant) => void;
  /** Host files mounted read-only at the same path: the SSH helper's code. */
  files?: string[];
  /** Loopback TCP ports forwarded to the host's loopback, whatever the services switch says: an SSH machine on 127.0.0.1. */
  forward?: number[];
  /** Host path of the thread's own clones, mounted at /workspace/repos over whatever the folder holds there. */
  repos?: string;
  /** Mount `repos` read-only: a read-only subagent's view of its parent's clones. */
  reposReadOnly?: boolean;
  /** A project chat's: its own folder and /shared are read-only too, so whatever it would build, a thread builds. /tmp stays writable for checks. */
  readOnly?: boolean;
  /**
   * The credentials its runs may use (Workspace.credentialsFor), which stay
   * in this process. Each run gets a relay (relay.ts) forwarded to its
   * loopback, a capability that opens it and placeholders in place of the
   * tokens, and the gh and tea wrappers it needs.
   */
  credentials?: Credentials;
  /** What the thread holds of one of those repositories now, asked by the relay at each request (Workspace.heldNow). */
  held?: (repo: string, host: string) => { token: string; readOnly?: boolean } | undefined;
  /** Host path of the thread's browser profile (Workspace.browserDir), mounted read-write at BROWSER_PROFILE: only its browser's run has it. */
  browserDir?: string;
  /** The relay's pull-request-create record, passed straight through (relay.ts). */
  onPullCreate?: (pr: { repo: string; number: number }) => void;
  /**
   * The user's pool's Nix store (Workspace.nixDir), mounted read-write at
   * /nix, and the Nix the tools give it (sandboxNix). Its first run after
   * the tools change registers them in it (nix.ts, SEED).
   */
  nix?: { dir: string; tools: NixTools; seeding?: true; collecting?: true };
  /**
   * The user's pool's download cache (Workspace.cacheDir), mounted read-write
   * at CACHE_DIR, with CACHE_ENV pointing npm and uv at it (packages.ts).
   */
  cache?: string;
  /**
   * Host path of the cgroup its runs join before bwrap starts (Cgroups.leaf):
   * the thread's, held to its memory.high. None in tests.
   */
  cgroup?: string;
  bwrap?: string;
  pasta?: string;
}

/** Tokens a sandbox's runs may use: its repositories' accounts'. */
export interface Credentials {
  forge: { name: string; account: Pick<GitAccountConfig, "kind" | "host" | "account" | "token">; readOnly?: boolean }[];
  /** The name and email the agent's commits carry, from the first repository's account. */
  identity?: { name: string; email: string };
  /** Where the relay sends a host's requests instead of https://host: tests. */
  upstreams?: Record<string, string>;
}

// A minimal read-only system. /etc is picked file by file, so host secrets
// that happen to be world-readable stay out.
const SYSTEM_DIRS = ["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64"];
const ETC = [
  "alternatives", "fonts", "ssl", "ca-certificates", "pki", "nsswitch.conf", "localtime",
  "passwd", "group", "ld.so.cache", "ld.so.conf", "ld.so.conf.d", "os-release",
].map((f) => `/etc/${f}`);
// /usr/sbin is for nft, which runs in the new namespaces before bwrap; the sandbox's PATH is the same.
const PATH = "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
/**
 * Lyrica's own tool prefix on Debian and Ubuntu: root-owned, mounted
 * read-only into every sandbox with its `bin` first on the PATH, so what an
 * operator installs for the agent (install.sh's Codex and headless
 * Chromium; a local MCP server with `npm install -g --prefix`) never goes
 * into the host's own trees. Absent on NixOS, whose tools are a store path.
 */
export const TOOLS_PREFIX = "/opt/lyrica/tools";
// On NixOS there's no /usr to share. The service sets LYRICA_SANDBOX_TOOLS to
// a Nix environment of the sandbox's tools, which becomes the sandbox's /usr,
// and LYRICA_SANDBOX_CLOSURE to the list of store paths it needs (closureInfo's
// store-paths): only those are mounted, never the whole store, which holds
// the system's generated configs. The tools' bin is first on the host's PATH
// too, for pasta, nft and bwrap.
const tools = () => process.env.LYRICA_SANDBOX_TOOLS || undefined;
const binPath = () => (tools() ? `${tools()}/bin:${PATH}` : `${TOOLS_PREFIX}/bin:${PATH}`);
/**
 * Usage reports off for the tools a sandbox most often installs: Hugging Face's
 * libraries (DO_NOT_TRACK too), Gradio and Next.js. Each is that tool's documented switch.
 */
const NO_TELEMETRY = { DO_NOT_TRACK: "1", HF_HUB_DISABLE_TELEMETRY: "1", GRADIO_ANALYTICS_ENABLED: "False", NEXT_TELEMETRY_DISABLED: "1" };
const env = () => ({ PATH: binPath(), HOME: WORKDIR, LANG: "C.UTF-8", TERM: "dumb", ...NO_TELEMETRY, ...toolEnv() });
/**
 * On NixOS, the usual ELF loader paths the tools provide (nix/sandbox-ld.nix):
 * nix-ld, which an unpatched program (a 7zz in an npm or NuGet package) asks
 * for, as [path in the sandbox, its link into /usr]. Debian's own loader comes with /lib64 and /usr.
 */
function loaders(): [string, string][] {
  const fhs = `${tools()}/share/nix-ld/fhs`;
  const names = (dir: string) => { try { return readdirSync(dir); } catch { return []; } };
  return tools() ? names(fhs).flatMap((dir) => names(`${fhs}/${dir}`).map((name): [string, string] => [`/${dir}/${name}`, `/usr/share/nix-ld/fhs/${dir}/${name}`])) : [];
}
// The system's CA bundle (mounted with /etc/ssl), which Node and Python don't read by themselves.
const CA_BUNDLE = "/etc/ssl/certs/ca-certificates.crt";
/**
 * The bundle's real path, as the sandbox can open it. On NixOS the /etc path
 * is a link through /etc/static, which isn't mounted, so it is resolved here
 * to its store path (in the closure as security.pki.caBundle); a path outside
 * the store isn't mounted there, so it is left out and tools use their defaults.
 */
function caBundle(): string | undefined {
  try {
    const real = realpathSync(CA_BUNDLE);
    return tools() && !real.startsWith("/nix/store/") ? undefined : real;
  } catch { return undefined; }
}
/** The system's authorities as text, for a run reached through its relay to trust beside the relay's; empty if they can't be read. */
function systemCAs(): string {
  try { const text = readFileSync(realpathSync(CA_BUNDLE), "utf8"); return text.endsWith("\n") ? text : `${text}\n`; } catch { return ""; }
}

/** Whether a network has internet with uploads off (settings.ts Network.uploads): reached only through the relay, to read. */
export const uploadsOff = (net: Network): boolean => net.internet && net.uploads === false;

/** Whether a network has internet through Mullvad (settings.ts Network.mullvad): reached only through the relay, which goes through the tunnel. */
export const throughMullvad = (net: Network): boolean => net.internet && net.mullvad === true;

/** Mullvad on with no tunnel set up: every connection is refused with the reason, never sent direct. */
const NO_TUNNEL: Dialer = () => Promise.reject(new Error("Mullvad isn't set up in Administration, so this thread has no internet"));

/** Whether an IPv4 address is `range`: an address, or a CIDR range. */
function inRange(address: string, range: string): boolean {
  const [base = "", bits] = range.split("/");
  if (bits === undefined) return address === base;
  const n = (ip: string) => ip.split(".").reduce((a, o) => (a << 8) + Number(o), 0) >>> 0;
  const mask = Number(bits) === 0 ? 0 : (~0 << (32 - Number(bits))) >>> 0;
  return isIP(address) === 4 && isIP(base) === 4 && (n(address) & mask) === (n(base) & mask);
}

/** The environment that sends a run with uploads off or Mullvad on through its relay. */
export function relayEnv(relay: Pick<Relay, "port" | "capability" | "ca">, hosts: string[]): Record<string, string> {
  const proxy = `http://lyrica:${relay.capability}@127.0.0.1:${relay.port}`;
  const direct = ["localhost", "127.0.0.1", "::1", ...hosts.flatMap((h) => { try { return [parseHost(h).host]; } catch { return []; } })].join(",");
  const bundle = `${CERTS}/bundle.pem`;
  return {
    HTTPS_PROXY: proxy, HTTP_PROXY: proxy, https_proxy: proxy, http_proxy: proxy, NO_PROXY: direct, no_proxy: direct,
    SSL_CERT_FILE: bundle, CURL_CA_BUNDLE: bundle, REQUESTS_CA_BUNDLE: bundle, PIP_CERT: bundle, GIT_SSL_CAINFO: bundle, NIX_SSL_CERT_FILE: bundle,
    ...relay.ca ? { NODE_EXTRA_CA_CERTS: `${CERTS}/run.pem` } : {}, NODE_USE_ENV_PROXY: "1",
    LYRICA_PROXY: `http://127.0.0.1:${relay.port}`,
  };
}

// Programs the agent's prompt names when present, by the name it uses.
const LISTED: [string[], string][] = [[["git"], "git"], [["curl"], "curl"], [["jq"], "jq"], [["rg"], "ripgrep"], [["node"], "Node"], [["npm"], "npm"], [["rustc"], "rustc"], [["cargo"], "cargo"], [["rustfmt"], "rustfmt"], [["cargo-clippy"], "clippy"], [["cmake"], "cmake"], [["clang"], "clang"], [["pkg-config"], "pkg-config"], [["python3"], "Python 3"], [["magick", "convert"], "ImageMagick"], [["ffmpeg"], "ffmpeg"], [["ffprobe"], "ffprobe"]];
const binDirs = () => (tools() ? [`${tools()}/bin`] : binPath().split(":"));
const find = (names: string[]) => binDirs().flatMap((d) => names.map((n) => `${d}/${n}`)).find((p) => existsSync(p));
// Python libraries the agent's prompt names when present, by import name and the name it uses
// (install.sh's python3-* packages; nix/sandbox-tools.nix's python3.withPackages).
const PYTHON_LISTED: [string, string][] = [["bs4", "beautifulsoup4"], ["lxml", "lxml"], ["requests", "requests"], ["html5lib", "html5lib"], ["yaml", "PyYAML"]];
/** The sandbox's Python library folders: Debian's dist-packages under /usr, or the Nix environment's site-packages. */
function pythonLibDirs(): string[] {
  const roots = tools() ? [`${tools()}/lib`] : ["/usr/lib/python3/dist-packages", "/usr/local/lib", "/usr/lib"];
  return roots.flatMap((root) => {
    if (root.endsWith("dist-packages")) return [root];
    let versions: string[];
    try { versions = readdirSync(root).filter((d) => /^python3(\.\d+)?$/.test(d)); } catch { return []; }
    return versions.flatMap((v) => ["site-packages", "dist-packages"].map((s) => `${root}/${v}/${s}`));
  });
}
/** The listed Python libraries the sandbox's Python can import, by the names the agent's prompt uses. */
export function pythonLibraries(dirs = pythonLibDirs()): string[] {
  return PYTHON_LISTED.filter(([mod]) => dirs.some((d) => existsSync(`${d}/${mod}`))).map(([, label]) => label);
}
/** What the sandbox has on this host: the programs and Python libraries the agent's prompt names. */
export function sandboxTools(): { programs: string[]; python?: string[] } {
  const programs = LISTED.filter(([names]) => find(names)).map(([, label]) => label);
  const python = programs.includes("Python 3") ? pythonLibraries() : [];
  return { programs, ...python.length ? { python } : {} };
}
/** Where the sandbox's libclang.so is, so clang-sys and bindgen load it: /usr/lib on NixOS, where the tools link clang's lib output, or libclang-dev's llvm lib folder on Debian and Ubuntu. */
function libclangDir(): string | undefined {
  if (tools()) return existsSync(`${tools()}/lib/libclang.so`) ? "/usr/lib" : undefined;
  if (existsSync("/usr/lib/libclang.so")) return "/usr/lib";
  try {
    const versions = readdirSync("/usr/lib").map((n) => /^llvm-(\d+)$/.exec(n)?.[1]).filter((v): v is string => !!v).sort((a, b) => Number(b) - Number(a));
    return versions.map((v) => `/usr/lib/llvm-${v}/lib`).find((d) => existsSync(`${d}/libclang.so`));
  } catch { return undefined; }
}
/** Where the sandbox's CA bundle, Chromium, libclang and (on Debian) the tool prefix's Python libraries and Tesseract files are, so npm, pip, Playwright, Puppeteer, Python, bindgen and Tesseract use them instead of failing or downloading their own. */
export function toolEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  const ca = caBundle();
  if (ca) Object.assign(env, { SSL_CERT_FILE: ca, NODE_EXTRA_CA_CERTS: ca, REQUESTS_CA_BUNDLE: ca });
  const libclang = libclangDir();
  if (libclang) env.LIBCLANG_PATH = libclang;
  // NixOS tools: pkg-config's compiled search path is in its store, so point it at the tools' .pc folders in /usr.
  if (tools() && (existsSync(`${tools()}/lib/pkgconfig`) || existsSync(`${tools()}/share/pkgconfig`))) env.PKG_CONFIG_PATH = "/usr/lib/pkgconfig:/usr/share/pkgconfig";
  // install.sh's PDF libraries Debian doesn't package, and Tesseract's large language files (the pdf skill).
  if (!tools()) {
    if (existsSync(`${TOOLS_PREFIX}/lib/python/pdfplumber`)) env.PYTHONPATH = `${TOOLS_PREFIX}/lib/python`;
    if (existsSync(`${TOOLS_PREFIX}/share/tessdata/eng.traineddata`)) env.TESSDATA_PREFIX = `${TOOLS_PREFIX}/share/tessdata`;
  }
  // nix-ld starts the tools' own loader with their libraries (nix/sandbox-ld.nix).
  if (loaders().length > 0) Object.assign(env, { NIX_LD: "/usr/share/nix-ld/lib/ld.so", NIX_LD_LIBRARY_PATH: "/usr/share/nix-ld/lib" });
  const browser = tools() ? "/usr/bin/chromium" : `${TOOLS_PREFIX}/bin/chromium-headless-shell`;
  env.LYRICA_CAMOUCAT = `${tools() ? "/usr" : TOOLS_PREFIX}/lib/camoucat`;
  Object.assign(env, { CHROME_PATH: browser, PUPPETEER_EXECUTABLE_PATH: browser, PUPPETEER_SKIP_DOWNLOAD: "1", PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1" });
  return env;
}
// The gh and tea wrappers for a run with repositories (forge.sh), first on its PATH.
const FORGE_BIN = "/run/lyrica/bin";
const FORGE = readFileSync(new URL("./forge.sh", import.meta.url), "utf8");
/**
 * A tmpfs of each run's own, gone when it ends, for what must never outlast it
 * now that a thread's /tmp lasts between commands: the forge wrappers' config
 * (tea's login file) and the temporary Camoucat profile for web_fetch.
 */
export const RUN_TMP = "/run/lyrica/tmp";
// The run's certificate authority, which git, gh and tea trust for its Git hosts (relay.ts).
const CERTS = "/run/lyrica/certs";
/** Where the thread's browser profile is mounted in its browser's run, and in no other (Workspace.browserDir). */
export const BROWSER_PROFILE = "/run/lyrica/browser";

/** Whether a program is among the sandbox's tools: in LYRICA_SANDBOX_TOOLS on NixOS, else in TOOLS_PREFIX or the host's /usr. */
export function sandboxHas(program: string): boolean {
  return binDirs().some((d) => existsSync(`${d}/${program}`));
}
const inStore = (p: string) => /^\/nix\/store\/[0-9a-z]{32}-[^/]+$/.test(p);
let closure: { file: string; paths: string[] } | undefined;
function nixSystem(dir: string): string[] {
  const file = process.env.LYRICA_SANDBOX_CLOSURE ?? "";
  if (!inStore(dir)) throw new SandboxDenied(`LYRICA_SANDBOX_TOOLS must be a /nix/store path, not ${dir}`);
  if (!file.startsWith("/nix/store/") || file.includes("..")) throw new SandboxDenied("LYRICA_SANDBOX_TOOLS needs LYRICA_SANDBOX_CLOSURE, a store-paths file in /nix/store");
  if (closure?.file !== file) {
    const paths = readFileSync(file, "utf8").split("\n").filter(Boolean);
    const bad = paths.find((p) => !inStore(p));
    if (bad) throw new SandboxDenied(`${file} lists ${bad}, which isn't a store path`);
    closure = { file, paths };
  }
  if (!closure.paths.includes(dir)) throw new SandboxDenied(`${file} doesn't contain ${dir}`);
  return closure.paths;
}
/** The Nix this host's sandboxes have (nix.ts), or undefined: none in the tools, or the tools are misconfigured. */
export function sandboxNix(): NixTools | undefined {
  const dir = tools();
  try {
    return nixTools({ tools: dir, closure: process.env.LYRICA_SANDBOX_CLOSURE, paths: dir ? nixSystem(dir) : undefined, prefix: TOOLS_PREFIX });
  } catch { return undefined; }
}
const seeding = new Map<string, Promise<void>>();

/** Runs alive now, by each pool folder they mount: a Nix store (not its seeding run) or a download cache. */
const live = new Map<string, number>();
/** How many runs that mount `dir` (a pool's Nix store or download cache) are alive now: the sweep touches neither while one is. */
export function liveRuns(dir: string): number {
  return live.get(dir) ?? 0;
}
/** Counts a run in a pool folder until the function it returns is called. */
function claim(dir: string): () => void {
  live.set(dir, liveRuns(dir) + 1);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    const n = liveRuns(dir) - 1;
    if (n > 0) live.set(dir, n); else live.delete(dir);
  };
}

/** Garbage collections under way, by store: ends one, and resolves once it has ended. */
const collecting = new Map<string, () => Promise<void>>();
/**
 * Runs `collect` (a run whose `nix` says `collecting`) while no other run uses the store, since Nix can't see what
 * another sandbox uses and would delete it. A run that starts meanwhile aborts it and waits until it has ended: Nix
 * drops a path from its database before the files, so one cut short leaves a sound store. Resolves false when a run
 * used the store, before or meanwhile.
 */
export async function collectStore(dir: string, collect: (signal: AbortSignal) => Promise<void>): Promise<boolean> {
  if (liveRuns(dir) > 0 || collecting.has(dir)) return false;
  const stop = new AbortController();
  const done = collect(stop.signal);
  collecting.set(dir, () => { stop.abort(); return done.catch(() => {}); });
  try {
    await done;
    return true;
  } catch (err) {
    if (stop.signal.aborted) return false;
    throw err;
  } finally {
    collecting.delete(dir);
  }
}
/** A file beside a pool's store, `<store>.used`, whose time is the store's last run: out of every sandbox's reach. */
export const usedMark = (nixDir: string): string => `${nixDir}.used`;

// Loads the firewall into the new namespaces (fails closed), says so on
// fd $2, waits on fd $3 until pasta is attached, then starts bwrap.
// --norc: its stdin is a socket, so bash would source the host's bashrc,
// which on NixOS resets PATH and loses nft.
const HOLD = 'printf "%s" "$1" | nft -f - || exit 125; r=$2; g=$3; shift 3; eval "echo ready >&$r; exec $r>&-; read -r _ <&$g; exec $g<&-"; exec "$@"';

/** Waits for the namespaces' "ready", or refuses with why they didn't come up. */
function signalled(child: ChildProcess, ready: Readable): Promise<void> {
  return new Promise((resolve, reject) => {
    // Its stderr is left to the caller, who reads the rest of the run's.
    const done = (e?: Error) => { ready.removeAllListeners("data"); child.off("exit", onExit); e ? reject(e) : resolve(); };
    const onExit = (code: number | null) => done(new Error(`a networked sandbox didn't start: ${code === 125 ? "its firewall didn't load" : `exit ${code}`}`));
    child.on("exit", onExit);
    child.on("error", (e) => done(new Error(`a networked sandbox didn't start: ${e.message}`)));
    ready.on("data", () => done());
  });
}

/**
 * Runs pasta, which forks into the background once the namespace is set up:
 * its exit says it's ready, and its PID file names the daemon. The file is
 * in a fresh private folder and holds only that number. Refuses with pasta's
 * stderr if it fails.
 */
function startPasta(cmd: string[]): Promise<number> {
  const dir = mkdtempSync(join(tmpdir(), "lyrica-pasta-"));
  const file = join(dir, "pid");
  return new Promise<number>((resolve, reject) => {
    const p = spawn(cmd[0]!, [...cmd.slice(1, -1), "--pid", file, cmd.at(-1)!], { env: env(), stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (d: Buffer) => { if (err.length < 2000) err += d.toString(); });
    p.on("error", (e) => reject(new Error(`a networked sandbox didn't start: pasta: ${e.message}`)));
    p.on("exit", (code) => {
      if (code !== 0) return reject(new Error(`a networked sandbox didn't start: pasta: ${err.trim() || `exit ${code}`}`));
      p.stderr.destroy();
      resolve(Number(readFileSync(file, "utf8").trim()));
    });
  }).finally(() => rmSync(dir, { recursive: true, force: true }));
}

/**
 * A run's Git credentials as its sandbox's environment, nothing on disk or
 * on a command line: for each repository, a git credential helper bound to
 * that repository's URL (git's `GIT_CONFIG_*` environment, with
 * `useHttpPath` for its host, so another repository on the same host never
 * gets it), reading the token from the environment; and `LYRICA_GIT_*` for
 * the `gh` and `tea` wrappers (forge.sh), which pick the one account whose
 * repository the current clone is. A sandbox run passes placeholders as the
 * tokens, and `proxy`: git reaches each repository's URL through the run's
 * relay (relay.ts), trusting its authority, and the wrappers send gh and tea
 * there too.
 */
export function gitEnv(repos: { name: string; account: Pick<GitAccountConfig, "kind" | "host" | "account" | "token"> }[], proxy?: { url: string; ca: string }): Record<string, string> {
  if (!repos.length) return {};
  const env: Record<string, string> = { GIT_TERMINAL_PROMPT: "0" };
  const config: [string, string][] = [];
  for (const host of new Set(repos.map((r) => r.account.host))) config.push([`credential.https://${host}.useHttpPath`, "true"]);
  repos.forEach((r, i) => {
    const url = repositoryUrl(r.account.host, r.name);
    env[`LYRICA_GIT_REPO_${i}`] = `${r.account.host}/${r.name}`.toLowerCase();
    env[`LYRICA_GIT_KIND_${i}`] = r.account.kind;
    env[`LYRICA_GIT_USER_${i}`] = r.account.account;
    env[`LYRICA_GIT_TOKEN_${i}`] = r.account.token;
    config.push([`credential.${url}.helper`,
      `!f() { test "$1" = get && printf "username=%s\\npassword=%s\\n" "$LYRICA_GIT_USER_${i}" "$LYRICA_GIT_TOKEN_${i}"; }; f`]);
    if (proxy) config.push([`http.${url}.proxy`, proxy.url], [`http.${url}.proxyAuthMethod`, "basic"], [`http.${url}.sslCAInfo`, proxy.ca]);
  });
  config.forEach(([k, v], i) => { env[`GIT_CONFIG_KEY_${i}`] = k; env[`GIT_CONFIG_VALUE_${i}`] = v; });
  env.GIT_CONFIG_COUNT = String(config.length);
  // gh and tea get no token of their own here: GH_TOKEN is one value, so the
  // wrappers (forge.sh) pick the account by the clone's origin.
  env.LYRICA_GIT_COUNT = String(repos.length);
  if (proxy) Object.assign(env, { LYRICA_GIT_PROXY: proxy.url, LYRICA_GIT_CA: proxy.ca });
  return env;
}

/** Git's author and committer, as environment, so a fresh clone commits without a config of its own. */
export function gitIdentityEnv(id: { name: string; email: string }): Record<string, string> {
  return { GIT_AUTHOR_NAME: id.name, GIT_AUTHOR_EMAIL: id.email, GIT_COMMITTER_NAME: id.name, GIT_COMMITTER_EMAIL: id.email };
}

export class SandboxDenied extends Error {}

/** A process started in a sandbox, with its three pipes. */
export type Sandboxed = ChildProcess & { stdin: Writable; stdout: Readable; stderr: Readable };

/**
 * Writes stdin to "$1". For a file the agent owns (or a new one), atomically: a
 * temp file in the same folder with the old file's mode and group (or the
 * usual mode for a new file), then a rename over the target, so a reader
 * sees the old content or the new, never a truncated file. A file someone
 * else owns, one whose group can't be kept, or one in a folder the agent can't
 * create files in is written in place, so it keeps its owner, group and
 * permissions. A symlink at the target is refused rather than followed.
 */
const WRITE = [
  't="$1"',
  'if [ -L "$t" ]; then echo "$t is a symlink; not writing through it" >&2; exit 1; fi',
  'if [ -e "$t" ] && [ ! -O "$t" ]; then exec cat > "$t"; fi',
  'tmp=$(mktemp "$(dirname -- "$t")/.$(basename -- "$t").XXXXXX" 2>/dev/null) || exec cat > "$t"',
  "trap 'rm -f -- \"$tmp\"' EXIT",
  'if [ -e "$t" ]; then',
  '  chmod --reference="$t" -- "$tmp" || exit 1',
  '  if [ "$(stat -c %g -- "$t")" != "$(stat -c %g -- "$tmp")" ] && ! chgrp --reference="$t" -- "$tmp" 2>/dev/null; then',
  '    rm -f -- "$tmp"; trap - EXIT; exec cat > "$t"',
  '  fi',
  'else',
  '  chmod "$(printf %o $((0666 & ~$(umask))))" -- "$tmp" || exit 1',
  'fi',
  'cat > "$tmp" && mv -f -T -- "$tmp" "$t"',
].join("\n");

interface RunOptions {
  cwd?: string;
  input?: string | Buffer;
  onData?: (data: Buffer) => void;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Most output bytes (stdout and stderr together) kept or passed on; past it the command is killed and the run fails. */
  maxBytes?: number;
  /** The program's own variables (`start`'s `extra`): the sandbox's own win over them. */
  vars?: Record<string, string>;
  /** No network of any kind, whatever the sandbox's: no relay, no namespace firewall, no pasta. File operations (`ops`). */
  offline?: boolean;
}

/** The largest file a read or an edit takes, as on an SSH machine (ssh-frames.ts, MAX_BODY). */
const MAX_READ = 64 * 1024 * 1024;
/** What a file check exits with when the file isn't there: Pi then tries the other spellings a Mac gives names. */
const MISSING = 44;
/** What a run says when its output passed `maxBytes`: a web page that inflates to gigabytes can't fill lyricad's memory. */
export const OUTPUT_OVER = "output over";

/** Front-door names already said not to resolve, so the log gets each once. */
const unresolvedSaid = new Set<string>();

/**
 * Runs commands in bubblewrap with every namespace unshared. Only the
 * thread's folder, its grants and a read-only system exist inside. Each
 * operation, including file reads and writes, is a fresh sandbox, so paths
 * and symlinks resolve inside it, never on the host.
 */
export class Sandbox implements ExecutionTarget {
  readonly name = "sandbox";
  private readonly grants: Grant[];
  /** What its runs hold in place of each repository's token: random, for this sandbox only, and worthless without a run's relay. */
  private readonly placeholders: string[];

  constructor(private readonly spec: SandboxSpec) {
    this.placeholders = (spec.credentials?.forge ?? []).map(() => `lyrica_${randomBytes(24).toString("base64url")}`);
    // Shallow first, so a read-only grant inside a writable one stays read-only.
    this.grants = spec.grants.map((g) => ({ ...g, path: cleanPath(g.path) }))
      .sort((a, b) => a.path.split("/").length - b.path.split("/").length);
  }

  async cwd(): Promise<string> { return WORKDIR; }
  async home(): Promise<string> { return WORKDIR; }
  async worktreeRoot(): Promise<string> { return this.spec.workdirAlias ?? WORKDIR; }

  folders(): string[] { return this.grants.map((g) => g.path); }

  /** Its tokens and their placeholders, longest first: none is in a run's environment, but a file may hold one. */
  secrets(): string[] {
    const c = this.spec.credentials;
    return [...c?.forge.map((r) => r.account.token) ?? [], ...this.placeholders]
      .filter((v) => v.length >= 8).sort((a, b) => b.length - a.length);
  }

  /**
   * Where the family's shared folder also shows inside this thread's own folder (the top thread of a family keeps it
   * there): `${WORKDIR}/shared` and the alias's, mounted read-only over the folder so it writes only its own part.
   */
  private sharedInWorkdir(): string[] {
    const { shared, workdir, sharedOwn, workdirAlias } = this.spec;
    if (!shared || !workdir || !sharedOwn || cleanPath(shared) !== join(cleanPath(workdir), "shared")) return [];
    return [`${WORKDIR}/shared`, ...workdirAlias ? [`${workdirAlias}/shared`] : []];
  }

  /** Refuses paths outside the thread's folder and grants (SandboxDenied). The mounts confine the agent regardless. */
  allow(path: string, write: boolean): string {
    const p = cleanPath(path);
    if (write && this.sharedInWorkdir().some((d) => within(p, d))) {
      throw new SandboxDenied(`${p} is the family's shared folder, read-only here: you write only in your own ${SHARED}/${this.spec.sharedOwn}`);
    }
    if (within(p, WORKDIR) || (this.spec.workdirAlias && within(p, this.spec.workdirAlias)) || (this.spec.shared && within(p, SHARED))) {
      if (write && this.spec.readOnly) throw new SandboxDenied(`${p} is read-only in a project chat: start a thread to make or change files (a code thread for code; for a report, put its text in the task), and it hands them back in its folder or /shared`);
      if (write && this.spec.sharedOwn && within(p, SHARED) && !within(p, `${SHARED}/${this.spec.sharedOwn}`)) {
        throw new SandboxDenied(`${p} is read-only: in ${SHARED} you write only in your own ${SHARED}/${this.spec.sharedOwn}`);
      }
      return p;
    }
    const sibling = this.spec.family?.find((f) => within(p, f.dest));
    if (sibling) {
      if (write) throw new SandboxDenied(`${sibling.dest} is another thread's folder, read-only to you: message that thread to change it`);
      return p;
    }
    if (this.spec.tmp && within(p, "/tmp")) return p;
    const grant = [...this.grants].reverse().find((g) => within(p, g.path));
    // The offline libraries (page.ts) are there for every thread, read-only.
    if (!grant && within(p, LIBS)) {
      if (write) throw new SandboxDenied(`${LIBS} is read-only`);
      return p;
    }
    if (!grant) throw new SandboxDenied(`${p} is outside this thread's folders`);
    if (write && !grant.writable) throw new SandboxDenied(`${grant.path} is read-only in this thread`);
    return p;
  }

  /** Runs argv inside a fresh sandbox. */
  async run(argv: string[], o: RunOptions = {}): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: Buffer; stderr: Buffer }> {
    const child = await this.start(argv, o.cwd, o.vars, { offline: o.offline });
    return new Promise((resolve, reject) => {
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let stopped: Error | undefined;
      const stop = (why: Error) => { stopped = why; child.kill("SIGKILL"); };
      // Output is counted before it is kept, so a body that inflates past the limit stops the command instead of filling memory.
      let size = 0;
      const take = (d: Buffer, into: Buffer[]) => {
        if (stopped) return;
        size += d.length;
        if (o.maxBytes !== undefined && size > o.maxBytes) return stop(new Error(`${OUTPUT_OVER} ${o.maxBytes} bytes`));
        o.onData ? o.onData(d) : into.push(d);
      };
      child.stdout.on("data", (d: Buffer) => take(d, out));
      child.stderr.on("data", (d: Buffer) => take(d, err));
      child.stdin.on("error", () => {}); // the command may exit without reading its input
      child.stdin.end(o.input ?? "");
      const timer = o.timeoutMs ? setTimeout(() => stop(new Error(`timeout:${o.timeoutMs! / 1000}`)), o.timeoutMs) : undefined;
      const onAbort = () => stop(new Error("aborted"));
      o.signal?.addEventListener("abort", onAbort, { once: true });
      if (o.signal?.aborted) onAbort();
      child.on("error", reject);
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        o.signal?.removeEventListener("abort", onAbort);
        if (stopped) reject(stopped);
        else resolve({ code, signal, stdout: Buffer.concat(out), stderr: Buffer.concat(err) });
      });
    });
  }

  /**
   * Starts argv inside a fresh sandbox and hands back the process, its stdin
   * still open: run() for one command, the SSH helper for a connection, a
   * local MCP server for a session. `extra` is the program's own environment
   * (a server's keys), set inside the sandbox only and under its own: PATH,
   * HOME and the rest stay the sandbox's, and nothing of it reaches the
   * launcher on the host.
   */
  async start(argv: string[], cwd?: string, extra: Record<string, string> = {}, o: { offline?: boolean } = {}): Promise<Sandboxed> {
    const nix = this.spec.nix;
    if (!nix || nix.seeding) return this.begin(argv, cwd, extra, o);
    // Counted before anything is awaited, so a collection never starts between here and the run.
    const release = claim(nix.dir);
    try {
      if (!nix.collecting) await collecting.get(nix.dir)?.();
      await this.seedNix(nix);
      return await this.begin(argv, cwd, extra, o);
    } finally {
      release(); // the run itself is counted by now (counted)
    }
  }

  private async begin(argv: string[], cwd: string | undefined, extra: Record<string, string>, o: { offline?: boolean }): Promise<Sandboxed> {
    // Offline: the sandbox's folders and tools as always, and no way out at all. No relay, so no credentials either.
    if (o.offline) return this.launch(argv, cwd, [], undefined, extra, true);
    let forward = this.spec.forward ?? [];
    const c = this.spec.credentials;
    const readOnly = uploadsOff(this.spec.network), mullvad = throughMullvad(this.spec.network);
    const relay = c?.forge.length || readOnly || mullvad ? await openRelay({
      forge: (c?.forge ?? []).map((r, i) => ({ repo: r.name, kind: r.account.kind, host: r.account.host, token: r.account.token, placeholder: this.placeholders[i]!, ...(r.readOnly ? { readOnly: true } : {}),
        ...this.spec.held ? { now: () => this.spec.held!(r.name, r.account.host) } : {} })),
      reaches: (host) => reachesHost(this.spec.network, host),
      internet: this.spec.network.internet,
      upstreams: c?.upstreams,
      ...readOnly ? { readOnlyInternet: { refused: await this.ownAddresses() } } : {},
      ...mullvad ? { mullvad: this.spec.mullvad ?? NO_TUNNEL } : {},
      onPullCreate: this.spec.onPullCreate,
    }) : undefined;
    try {
      return await this.launch(argv, cwd, forward, relay, extra);
    } catch (err) {
      relay?.close();
      throw err;
    }
  }

  /**
   * Registers the tools' Nix in the store before its first run with them
   * (nix.ts, SEED), in a sandbox of its own with no network. Two runs
   * starting at once share one. A failure is said and the run goes on: a
   * command that doesn't use Nix shouldn't fail for it, and the next run
   * tries again.
   */
  private async seedNix(nix: NonNullable<SandboxSpec["nix"]>): Promise<void> {
    let reg: { id: string; text: string };
    try { reg = registration(nix.tools.registration); } catch (err) { return void this.spec.warn?.(`Nix's registration can't be read: ${(err as Error).message}`); }
    let done = "";
    try { done = readFileSync(join(nix.dir, REGISTERED), "utf8").trim(); } catch { /* a new store */ }
    if (done === reg.id) return;
    const key = `${nix.dir}\0${reg.id}`;
    let p = seeding.get(key);
    if (!p) {
      const box = new Sandbox({ grants: [], network: { internet: false, services: false, hosts: [] }, nix: { ...nix, seeding: true }, cgroup: this.spec.cgroup, bwrap: this.spec.bwrap });
      p = box.run(["sh", "-c", SEED, "sh", reg.id, ...nix.tools.roots], { input: reg.text }).then((r) => {
        if (r.code !== 0) throw new Error(r.stderr.toString().trim().slice(-500) || `exit ${r.code}`);
      }).finally(() => seeding.delete(key));
      seeding.set(key, p);
    }
    try { await p; } catch (err) { this.spec.warn?.(`Nix's store in ${nix.dir} couldn't be set up: ${(err as Error).message}`); }
  }

  /** With uploads off, what the relay never goes to for the run: this machine's own addresses and its front door's, as the firewall shuts them. */
  private async ownAddresses(): Promise<(address: string) => boolean> {
    const own = [...this.spec.self ?? hostAddresses(), ...(await resolveAddresses(this.spec.frontHosts ?? [])).addresses];
    return (address) => /^(127\.|0\.)/.test(address) || own.some((o) => inRange(address, o));
  }

  private async launch(argv: string[], cwd: string | undefined, forward: number[], relay: Relay | undefined, extra: Record<string, string>, offline = false): Promise<Sandboxed> {
    let { internet } = this.spec.network;
    const { services, hosts } = offline ? { services: false, hosts: [] } : this.spec.network;
    if (offline) internet = false;
    // Uploads off or Mullvad on: no way out of its own but the relay, which only reads, or goes through Mullvad, or both.
    const viaRelay = (uploadsOff(this.spec.network) || throughMullvad(this.spec.network)) && !!relay;
    if (viaRelay) internet = false;
    if (relay) forward = [...forward, relay.port];
    // Another run's relay is never reachable from here, even with local services on: it would be that run's way out.
    const exclude = [...this.spec.exclude ?? [], ...relayPorts().filter((p) => p !== relay?.port)];
    // The front door's names, resolved now or before. One that has never resolved on this machine is said once, and the run
    // keeps its network: the front ports are shut on this machine's own addresses and the listed proxies whatever the name says.
    const front = internet || services || hosts.length || forward.length ? await resolveAddresses(this.spec.frontHosts ?? []) : { addresses: [], unresolved: [] };
    for (const h of front.unresolved) {
      if (unresolvedSaid.has(h)) continue;
      unresolvedSaid.add(h);
      this.spec.warn?.(`${h} doesn't resolve on this machine, so sandboxes can't shut the front door at its addresses until it does`);
    }
    const networked = internet || services || hosts.length > 0 || forward.length > 0;
    const resolved = await resolveHosts(hosts);
    // Files written into the sandbox's /etc. Hostnames are pinned when it starts;
    // with internet off there is no resolver at all, so DNS can't carry data out.
    const c = this.spec.credentials;
    const forge = !!(relay && c?.forge.length);
    // The relay's address, its capability and placeholders, never a token.
    const runEnv = {
      ...forge ? gitEnv(c!.forge.map((r, i) => ({ name: r.name, account: { ...r.account, token: this.placeholders[i]! } })),
        { url: `http://lyrica:${relay!.capability}@127.0.0.1:${relay!.port}`, ca: `${CERTS}/run.pem` }) : {},
      ...forge && c!.identity ? gitIdentityEnv(c!.identity) : {},
    };
    // Uploads off or Mullvad on: every tool that reads proxy variables goes through the relay and trusts its authority
    // beside the system's; allowed hosts and loopback go direct. Camoucat imports the run CA via its packaged policy symlink.
    const proxyEnv = viaRelay ? relayEnv(relay!, hosts) : {};
    const data: (readonly [string, string, string?])[] = [
      ["/etc/hosts", ["127.0.0.1 localhost", "::1 localhost", ...resolved.pinned].join("\n") + "\n"],
      ["/etc/resolv.conf", internet ? `nameserver ${SANDBOX_GATEWAY}\n` : ""],
      ...forge ? [[`${FORGE_BIN}/gh`, FORGE, "0555"], [`${FORGE_BIN}/tea`, FORGE, "0555"]] as const : [],
      ...relay?.ca && (forge || viaRelay) ? [[`${CERTS}/run.pem`, relay.ca]] as const : [],
      ...viaRelay && relay?.ca ? [[`${CERTS}/policies.json`, JSON.stringify({ policies: { Certificates: { Install: [`${CERTS}/run.pem`] } } })]] as const : [],
      ...viaRelay ? [[`${CERTS}/bundle.pem`, `${systemCAs()}${relay!.ca ?? ""}`]] as const : [],
    ];
    const fds: number[] = [];
    let args: string[];
    try {
      args = this.args(fds, cwd ?? WORKDIR, networked);
    } catch (err) {
      for (const fd of fds) closeSync(fd);
      throw err;
    }
    data.forEach(([dest, , perms], i) => args.push(...perms ? ["--perms", perms] : [], "--ro-bind-data", String(3 + fds.length + i), dest));
    // With network on, `unshare` makes the user and network namespaces and
    // bash loads the firewall into them, then waits while pasta attaches by
    // PID, then starts bwrap, which keeps the network. pasta can't start bwrap
    // itself: since 2024 it closes every file it inherits, and bwrap needs the
    // folders and data above.
    // The program's own environment goes in through a pipe of bwrap arguments
    // (`--setenv`), set inside the sandbox only: never in the environment of
    // bwrap, unshare or bash, which run on the host (a server's `LD_PRELOAD`
    // or `BASH_ENV` would run code as lyricad's user there), and never on a
    // host command line. The sandbox's own variables win over it.
    const nix = this.spec.nix;
    const path = `${forge ? `${FORGE_BIN}:` : ""}${env().PATH}${nix?.tools.bin ? `:${nix.tools.bin}` : ""}`;
    const ca = caBundle();
    const own = { ...runEnv, ...env(), LYRICA_SANDBOX: "1", PATH: path, ...nix ? { NIX_CONFIG, ...ca ? { NIX_SSL_CERT_FILE: ca } : {} } : {}, ...this.spec.cache ? CACHE_ENV : {}, ...proxyEnv };
    const setenv = Object.entries(extra).filter(([k]) => !(k in own)).map(([k, v]) => `--setenv\0${k}\0${v}\0`).join("");
    const envFd = setenv ? 3 + fds.length + data.length : undefined;
    if (envFd !== undefined) args.push("--args", String(envFd));
    const ready = 3 + fds.length + data.length + (envFd === undefined ? 0 : 1);
    let cmd = [this.spec.bwrap ?? "bwrap", ...args, "--", ...argv];
    if (networked) {
      const rules = nftRules(internet, resolved.rules, exclude, {
        addresses: this.spec.self ?? hostAddresses(), services, front: this.spec.front ?? [],
        frontAddresses: front.addresses,
      });
      cmd = ["unshare", "--user", "--map-root-user", "--net", "--", "bash", "--norc", "-c", HOLD, "bash", rules, String(ready), String(ready + 1), ...cmd];
    }
    // Into the thread's cgroup first, so everything the command starts is charged there (cgroups.ts).
    if (this.spec.cgroup) cmd = joinCgroup(this.spec.cgroup, cmd);
    let child: ChildProcess;
    try {
      child = spawn(cmd[0]!, cmd.slice(1), {
        // LYRICA_SANDBOX tells a command it is in here, as the sandbox tests check before nesting one.
        env: own,
        stdio: ["pipe", "pipe", "pipe", ...fds, ...data.map(() => "pipe" as const), ...(envFd === undefined ? [] : ["pipe"] as const), ...(networked ? ["pipe", "pipe"] as const : [])],
      });
    } catch (err) {
      // Linux takes at most 128 KB in one argument.
      throw (err as NodeJS.ErrnoException).code === "E2BIG" ? new Error("this command is too long to start: it can be at most 128 KB. Write its text to a file with write and use the file in the command") : err;
    } finally {
      for (const fd of fds) closeSync(fd);
    }
    child.on("error", () => {}); // reported to the caller's own listener; never an uncaught error
    if (relay) child.on("close", () => relay.close());
    this.counted(child, nix && !nix.seeding ? nix.dir : undefined);
    data.forEach(([, text], i) => {
      const pipe = child.stdio[3 + fds.length + i] as Writable;
      pipe.on("error", () => {}); // if bwrap never starts, the spawn error is what's reported
      pipe.end(text);
    });
    if (envFd !== undefined) {
      const pipe = child.stdio[envFd] as Writable;
      pipe.on("error", () => {});
      pipe.end(setenv);
    }
    if (!networked) return child as Sandboxed;

    const go = child.stdio[ready + 1] as Writable;
    go.on("error", () => {});
    try {
      await signalled(child, child.stdio[ready] as Readable);
      // The front ports are never forwarded from loopback either, in case the proxy listens on every address.
      const pastaPid = await startPasta([this.spec.pasta ?? "pasta", ...pastaArgs({ internet, services, hosts: hosts.length > 0, forward },
        [...exclude, ...(this.spec.front ?? [])]), String(child.pid)]);
      // pasta also quits by itself within a second of the namespace going.
      if (Number.isInteger(pastaPid) && pastaPid > 1) child.on("exit", () => { try { process.kill(pastaPid, "SIGTERM"); } catch { /* already gone */ } });
    } catch (err) {
      child.kill("SIGKILL");
      throw err;
    }
    go.end("go\n");
    return child as Sandboxed;
  }

  /** bwrap arguments. Opens each folder to mount and appends its fd to `fds` (child fd 3, 4, …). */
  private args(fds: number[], cwd: string, networked: boolean): string[] {
    const args = ["--unshare-all", "--die-with-parent", "--new-session", "--cap-drop", "ALL"];
    // With network on, bwrap runs inside the namespace pasta serves and keeps it.
    // The host's network is never shared. That namespace makes lyricad's user
    // root, so a nested one gives commands lyricad's own uid and gid back, as
    // without network: tools that act differently as root (npm's install
    // scripts chown what they unpack) see an ordinary user.
    if (networked) args.push("--share-net", "--unshare-user", "--uid", String(process.getuid?.() ?? 1000), "--gid", String(process.getgid?.() ?? 1000));

    // Folders are opened here and mounted by fd. The path the fd really
    // points to is checked, so a symlink swapped in by a running command
    // can't redirect a mount.
    const mount = (path: string, writable: boolean, dest: string, granted?: () => void) => {
      let fd: number;
      try {
        fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      } catch (err) {
        // Not left out: a write meant for it would land in the sandbox and be lost.
        if (granted && (err as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`the folder ${path}, which this thread may use, isn't there any more (renamed, deleted or its drive not connected), so nothing can run here. Tell the user to bring it back or to remove it in Thread settings → Access`);
        throw err;
      }
      fds.push(fd);
      const real = readlinkSync(`/proc/self/fd/${fd}`);
      if (real !== path) throw new SandboxDenied(`${path} now resolves to ${real}; refusing to mount it`);
      granted?.();
      args.push(writable ? "--bind-fd" : "--ro-bind-fd", String(fds.length + 2), dest);
    };
    // The pool's Nix store first, so the tools' own store paths are mounted over it, read-only.
    if (this.spec.nix) {
      mount(cleanPath(this.spec.nix.dir), true, "/nix");
      for (const [host, dest] of this.spec.nix.tools.binds) args.push("--ro-bind", host, dest);
    }
    const nix = tools();
    if (nix) {
      for (const p of nixSystem(nix)) args.push("--ro-bind", p, p);
      args.push("--ro-bind", nix, "/usr", "--symlink", "usr/bin", "/bin", "--symlink", "usr/bin", "/sbin");
      for (const [path, target] of loaders()) args.push("--symlink", target, path);
    } else {
      for (const dir of SYSTEM_DIRS) {
        if (!existsSync(dir)) continue;
        const stat = lstatSync(dir);
        if (stat.isSymbolicLink()) args.push("--symlink", readlinkSync(dir), dir);
        else args.push("--ro-bind", dir, dir);
      }
      args.push("--ro-bind-try", TOOLS_PREFIX, TOOLS_PREFIX);
    }
    for (const f of ETC) args.push("--ro-bind-try", f, f);
    args.push("--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--tmpfs", RUN_TMP);

    if (this.spec.workdir) mount(cleanPath(this.spec.workdir), !this.spec.readOnly, WORKDIR);
    if (this.spec.workdir && this.spec.workdirAlias) mount(cleanPath(this.spec.workdir), !this.spec.readOnly, this.spec.workdirAlias);
    if (this.spec.workdir && this.spec.repos) mount(cleanPath(this.spec.repos), !this.spec.reposReadOnly, `${WORKDIR}/repos`);
    for (const dest of this.sharedInWorkdir()) mount(cleanPath(this.spec.shared!), false, dest);
    if (this.spec.browserDir) mount(cleanPath(this.spec.browserDir), true, BROWSER_PROFILE);
    if (this.spec.shared) mount(cleanPath(this.spec.shared), !this.spec.readOnly && !this.spec.sharedOwn, SHARED);
    if (this.spec.shared && this.spec.sharedOwn) mount(cleanPath(join(this.spec.shared, this.spec.sharedOwn)), !this.spec.readOnly, `${SHARED}/${this.spec.sharedOwn}`);
    for (const f of this.spec.family ?? []) mount(cleanPath(f.path), false, f.dest);
    if (this.spec.tmp) mount(cleanPath(this.spec.tmp), true, "/tmp");
    if (this.spec.cache) mount(cleanPath(this.spec.cache), true, CACHE_DIR);
    for (const g of this.grants) mount(g.path, g.writable, g.path, () => this.spec.check?.(g));
    for (const f of this.spec.files ?? []) args.push("--ro-bind", f, f);
    for (const l of libraryDirs()) args.push("--ro-bind", l.dir, `${LIBS}/${l.name}`);

    const visible = (this.spec.workdir && (within(cwd, WORKDIR) || (this.spec.workdirAlias && within(cwd, this.spec.workdirAlias)))) || (this.spec.shared && within(cwd, SHARED)) || this.grants.some((g) => within(cwd, g.path))
      || !!this.spec.family?.some((f) => within(cwd, f.dest));
    args.push("--chdir", visible ? cwd : this.spec.workdir ? WORKDIR : "/");
    return args;
  }

  /** Counts the run as alive in each pool folder it mounts until it closes, and marks the store's last run. */
  private counted(child: ChildProcess, store: string | undefined): void {
    const dirs = [store, this.spec.cache].filter((d): d is string => !!d);
    if (!dirs.length) return;
    const claims = dirs.map(claim);
    const end = () => { for (const release of claims) release(); };
    // A run that never started may say only "error".
    child.once("close", end);
    child.once("error", end);
    if (store) {
      const now = new Date();
      try { utimesSync(usedMark(store), now, now); } catch { try { writeFileSync(usedMark(store), ""); } catch { /* the sweep then reads the store as unused, and waits */ } }
    }
  }

  /**
   * Runs a file operation and throws its error output if it fails. Offline, whatever the sandbox's network: reading or
   * writing a file needs none, and a run without the relay, firewall and pasta starts several times faster. A file
   * read this way is held in lyricad's memory, so one over MAX_READ is refused.
   */
  private async file(argv: string[], input?: string | Buffer): Promise<Buffer> {
    const r = await this.run(argv, { input, offline: true, maxBytes: MAX_READ }).catch((err: Error) => {
      throw err.message.startsWith(OUTPUT_OVER) ? new Error(`${argv.at(-1)} is larger than ${MAX_READ / 1024 / 1024} MB: read the part you need with bash (head, tail, sed -n)`) : err;
    });
    if (r.code !== 0) throw Object.assign(new Error(r.stderr.toString().trim() || `${argv[0]} failed`), r.code === MISSING ? { code: "ENOENT" } : {});
    return r.stdout;
  }

  /**
   * One tool call's file operations (the extension asks for them once per call). Pi's read checks a file, sniffs its
   * type and then reads it, and its edit checks it and then reads it: here the check reads the file in the same run,
   * and the type and the read take those bytes, so a read is one sandbox run instead of three and an edit's check and
   * read are one. The bytes are kept only by this call's object, so another call reads the file afresh.
   */
  ops(): ToolOps {
    const checked = new Map<string, Promise<Buffer>>();
    const check = (key: string, script: string, p: string) => {
      const read = this.file(["sh", "-c", script, "sh", p]);
      checked.set(key, read);
      read.catch(() => checked.delete(key));
      return read;
    };
    const take = (key: string) => { const read = checked.get(key); checked.delete(key); return read; };
    const rawRead = async (p: string) => this.file(["cat", "--", this.allow(p, false)]);
    // read hides the run's tokens; edit reads the file as it is, so writing it back keeps them.
    const readFile = async (p: string) => maskSecrets(await (take(`read\0${p}`) ?? rawRead(p)), this.secrets());
    const writeFile = async (p: string, content: string | Buffer) => {
      await this.file(["sh", "-c", WRITE, "sh", this.allow(p, true)], content);
    };
    return {
      read: {
        readFile,
        access: async (p) => { await check(`read\0${p}`, `test -e "$1" || { echo "no such file yet: $1" >&2; exit ${MISSING}; }; test -r "$1" || { echo "cannot read $1" >&2; exit 1; }; exec cat -- "$1"`, this.allow(p, false)); },
        detectImageMimeType: async (p) => sniffImage((await checked.get(`read\0${p}`))?.subarray(0, 16) ?? await this.file(["head", "-c", "16", "--", this.allow(p, false)])),
      },
      write: {
        writeFile,
        // Never through a symlink, as WRITE.
        appendFile: async (p, content) => { await this.file(["sh", "-c", 'if [ -L "$1" ]; then echo "$1 is a symlink; not writing through it" >&2; exit 1; fi; exec cat >> "$1"', "sh", this.allow(p, true)], content); },
        mkdir: async (dir) => { await this.file(["mkdir", "-p", "--", this.allow(dir, true)]); },
      },
      edit: {
        readFile: async (p) => take(`edit\0${p}`) ?? rawRead(p),
        writeFile,
        access: async (p) => {
          await check(`edit\0${p}`, `test -e "$1" || [ -L "$1" ] || { echo "no such file: $1" >&2; exit ${MISSING}; }; test -r "$1" && test -w "$1" || { echo "cannot edit $1" >&2; exit 1; }; exec cat -- "$1"`, this.allow(p, true));
        },
      },
      bash: {
        exec: async (command, cwd, { onData, onRaw, signal, timeout, vars }) => {
          // The run's tokens are hidden before anything reaches the agent or is kept (a token split across chunks too).
          const out = capOutput(onData);
          const masked = secretMasker(this.secrets(), (d) => { out.push(d); onRaw?.(d); });
          try {
            const r = await this.run(["bash", "-c", noInput(command)], {
              cwd: posix.normalize(cwd), onData: (d) => masked.push(d), signal, timeoutMs: timeout ? timeout * 1000 : undefined, ...(vars ? { vars } : {}),
            });
            return { exitCode: r.code ?? (r.signal ? 128 + (signalNumbers[r.signal] ?? 0) : null) };
          } finally {
            // Timed out or stopped too: what was held back, and how much was left out.
            masked.end();
            out.end();
          }
        },
      },
    };
  }
}

const signalNumbers: Partial<Record<NodeJS.Signals, number>> = { SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGSEGV: 11, SIGPIPE: 13, SIGTERM: 15 };
