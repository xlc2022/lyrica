import { makeWorktrees, removeWorktrees, unsaved } from "./worktree.ts";
import { ThreadImages } from "./images.ts";
export * from "./images.ts";
import { randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, statfsSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { removeTrees } from "../remove-tree.ts";
import { isIP } from "node:net";
import type { Writable } from "node:stream";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { Locked, type Keyring } from "../keyring.ts";
import { inOwnNetwork } from "../models/http.ts";
import { tailnetName } from "../models/tailnet.ts";
import type { Pool } from "../types/index.ts";
import type { Users } from "../users.ts";
import { FileChanges, type NewChange } from "./changes.ts";
import { cleanUploadName, freeName, PANEL_DIR, saveStdin, ThreadFiles, type FileEntry, type FolderCounts } from "./files.ts";
import { isMounted, isTmpfs, mountGocryptfs, unmountGocryptfs } from "./home.ts";
import { maskSecrets, type ExecutionTarget } from "./ops.ts";
import { Browser, browseArgv, type BrowserProcess } from "../browse.ts";
import { BROWSER_PROFILE, collectStore, FAMILY_ROOT, liveRuns, Sandbox, sandboxHas, sandboxNix, SHARED, usedMark, WORKDIR, type Credentials, type Sandboxed, type SandboxSpec } from "./sandbox.ts";
import { CACHE_DIR, CACHE_LIMIT_KIB, CLEAN_SCRIPT, cleanupReason, HOME_CACHES, TRIM_SCRIPT } from "./packages.ts";
import { NIX_MIN_FREE } from "./nix.ts";
export { FAMILY_ROOT } from "./sandbox.ts";
export { Cgroups, type CgroupMemory } from "./cgroups.ts";
import type { Dialer } from "./mullvad.ts";
import { SETUP_SCRIPT, SetupFailures, setupOutcome } from "./setup.ts";
import type { CodexBox } from "../models/codex.ts";
import { authorizedKeysLine, machineSetup, machineSudo } from "./machines.ts";
import {
  beyondPower, certFingerprint, ownAddress, ownNode, parseProxmoxAddress, ProxmoxAnswer, proxmoxAction, proxmoxHttps, proxmoxSetup, proxmoxUser, thisComputer, tokenId,
  type ProxmoxAction, type ProxmoxCall, type ProxmoxTransport, type Self,
} from "./proxmox.ts";
import { lostAccess, NETWORK_ACCESS, parseHost, reachesHost, sharedNetwork } from "./net.ts";
import { mcpHost, mcpUrl, probeMcp, probeMcpCommand, type McpBudget, type McpProbe, type McpProcess, type McpStateKind } from "./mcp.ts";
import {
  checkGrant, gitHost, type McpServerConfig, repositoryDir, repositoryName, repositoryUrl, stricterMode, WorkspaceSettings, type GitAccountConfig, type GitAccountState, type GitKind, type Grant,
  type MachineConfig, type MachineKind, type MachineLimit, type MachineState, type Network, type NewMachine, type PermissionMode, type ThreadRepository, type ThreadWorkspace,
} from "./settings.ts";
import { AllowedPaths } from "./paths.ts";
import type { Respelling } from "./renames.ts";
import { generateSshKey, publicKeyOf, SshTarget } from "./ssh.ts";
import { JOB_LIMITS, jobName, Jobs, machineReady, secretMasks, type JobInfo, type JobThread } from "./jobs.ts";
import { scriptRunner, secretCommand, sudoRunCommand } from "./root.ts";

/** The longest a sudo password may be kept, in minutes (Keep for on a root step's card). */
export const KEEP_PASSWORD_MINUTES = 60;
import { KeptOutput, LiveText, readSearch, searchTest, sortOutputs, type CommandOutput, type CommandOutputs, type OutputSort } from "../store/outputs.ts";
import { sandboxedTransport, type SshTransport } from "./transport.ts";
import { OTHER, type CgroupMemory, type Cgroups } from "./cgroups.ts";
import { foldOutput } from "./terminal.ts";
import type { MachineProbe, NetworkAccess, OutputEvent, RunningCommand } from "../types/index.ts";
export type { MachineProbe, OutputEvent } from "../types/index.ts";

export * from "./worktree.ts";
export * from "./changes.ts";
export * from "./git-changes.ts";
export * from "./files.ts";
export * from "./home.ts";
export * from "./jobs.ts";
export * from "./root.ts";
export * from "./machines.ts";
export * from "./terminal.ts";
export * from "./shellcheck.ts";
export * from "./rules.ts";
export * from "./mcp.ts";
export * from "./net.ts";
export * from "./paths.ts";
export * from "./renames.ts";
export * from "./ops.ts";
export * from "./page.ts";
export * from "./proxmox.ts";
export * from "./relay.ts";
export * from "./sandbox.ts";
export * from "./settings.ts";
export * from "./ssh.ts";
export * from "./transport.ts";

/** One part of a thread's files as a Lyrica file takes them (`Workspace.bundleFiles`): its size in bytes, and its tar stream. `dir` "shared": its family's /shared. */
export interface BundledFiles { dir: "" | "shared"; size(): Promise<number>; read(): Promise<Sandboxed> }

/** The parts of a thread the workspace needs. */
export interface WorkspaceThread {
  userId: string;
  pool: Pool;
  threadId: string;
  /** A subagent's: the thread whose clones it works in, its parent's. Otherwise its own. */
  project?: string;
  reposOf?: string;
  /** A subagent's: the thread that started its run, past any subagents, whose part of /shared it writes in. Otherwise its own. */
  sharesAs?: string;
  /** A read-only subagent's: its parent's clones are mounted read-only, so it can't change their working trees or commits. */
  reposReadOnly?: boolean;
  /** A project chat's: its folders, clones, own folder and /shared are read-only to it, so a change goes through one of its threads, which inherit them as given. */
  coordinates?: boolean;
}


/** Grants as the thread itself sees them: read-only in a project chat. */
const ownGrants = (t: WorkspaceThread, grants: Grant[]): Grant[] => (t.coordinates ? grants.map((g) => ({ ...g, writable: false })) : grants);

/** One user's Claude Code folders (Workspace.claudePlanDirs). */
export interface ClaudePlanDirs {
  /** CLAUDE_CONFIG_DIR: Claude Code's sign-in and its session transcripts. */
  config: string;
  /** The pointers from the agent's thread sessions to Claude Code's sessions. */
  sessions: string;
  /** The empty folder Claude Code runs in, the same for every thread, so their prompts share a prefix. */
  work: string;
  /** TMPDIR, so nothing Claude Code writes lands outside the encrypted home. */
  tmp: string;
}

export interface FrontDoor { ports: number[]; hosts: string[]; exclude: number[] }

export interface WorkspaceOptions {
  /**
   * Where threads keep their lasting /tmp: the tmpfs lyricad's unit mounts
   * (THREAD_TMP under LYRICA_HOME, TemporaryFileSystem=), which must be a
   * tmpfs when a command starts, or "home" (tmp/ in the encrypted home,
   * slower) for tests and dev tools. Without it, commands are refused.
   */
  threadTmp?: string | "home";
  /**
   * lyricad's delegated cgroups (cgroups.ts), where each thread's commands
   * run under a memory.high, or why there are none: then every command is
   * refused with that reason. None at all in tests and dev tools.
   */
  cgroups?: Cgroups | { refused: string };
  /**
   * lyricad's own ports (its HTTP API): never reachable from a sandbox, on any
   * address. Required, so forgetting it can't leave them open; pass [] for none.
   */
  excludePorts: number[];
  /** Where a sandbox says that a front-door name doesn't resolve: lyricad's log. */
  log?: (line: string) => void;
  /**
   * Where lyricad's front door is now, read at every sandbox start: its ports,
   * the hosts it answers on besides this machine (an external proxy, Lyrica's
   * name), and extra ports to refuse on every address (an extra listener).
   * Without it, port 443 on this machine's addresses.
   */
  frontDoor?: () => FrontDoor;
  /**
   * The Mullvad tunnel, read at every sandbox start (mullvad.ts): its dialer while one is set up, and wireproxy's
   * port, never reachable from a sandbox. Without one, a thread with Mullvad on has no internet.
   */
  mullvad?: () => { dial: Dialer; port?: number } | undefined;
  bwrap?: string;
  pasta?: string;
  /** The SSH client for machines. Default: sandboxedTransport, a sandboxed helper per connection. */
  sshTransport?: SshTransport;
  /** The HTTPS client for Proxmox machines. Default: Node's, in this process. */
  proxmoxTransport?: ProxmoxTransport;
  /** This computer's name, network cards, addresses and gateways, for refusing the Proxmox that runs it. Default: read now. */
  self?: () => Self;
  /** How lyricad asks a Git host's API about a token and its repositories. Default: fetch. */
  forgeFetch?: typeof fetch;
  /**
   * Whether a thread's model calls must stay local (private or local-only).
   * Without it, every thread counts as restricted.
   */
  restricted?: (userId: string, pool: Pool, threadId: string) => boolean;
  /**
   * Which threads are only in `pool`, read once per sandbox start that has a family member's folder to mount: a family
   * member's folder is mounted only when it is (familyFolders), so nothing of
   * a private thread reaches a general one. Without it, no member's is.
   */
  onlyIn?: (userId: string, pool: Pool) => (threadId: string) => boolean;
  /** Where a run's relay sends a host's requests instead of https://host: tests. */
  upstreams?: Record<string, string>;
  /** A pull request the run's relay opened, for that run's thread: watched for CI and reviews (DESIGN.md, "CI wakes"). */
  onPullCreate?: (t: WorkspaceThread, pr: { repo: string; number: number }) => void;
  /** A Git account got a new name, in the same tick, so what is stored under the old one can follow. */
  onGitRename?: (userId: string, from: string, to: string) => void;
  /** A background command ended (docs/workspace.md, "Background commands"): lyricad tells its thread. Without it, threads get no background commands. */
  onJobEnd?: (t: WorkspaceThread, job: JobInfo, output: string) => void;
  /**
   * The thread pool's kept command output (docs/workspace.md, "Command output"), for `fn` to read or write. Without
   * it, output is kept only while its command runs.
   */
  outputs?: <T>(t: { userId: string; pool: Pool; threadId: string }, fn: (o: CommandOutputs) => T) => T;
  /** A running command printed `data`, `at` bytes into its output: for the thread's open views, never kept by this. */
  onOutput?: (t: { userId: string; pool: Pool; threadId: string }, e: OutputEvent) => void;
  /** A background command started or ended: the thread's Jobs list changed. */
  onJobs?: (t: { userId: string; pool: Pool; threadId: string }) => void;
}


/** A repository as one thread sees it: where it is cloned, and through which account. */
export interface ThreadGitRepository extends ThreadRepository {
  kind: GitKind;
  host: string;
  /** Where the clone is, inside the sandbox: /workspace/repos/<last part of the name>. */
  path: string;
  /** Whether this thread's sandbox gets the account's token now: its network reaches the host, and a private host hasn't left the operator's network. */
  reachable: boolean;
}

/** One repository an account can see, for Add repository. */
export interface GitRepositoryInfo { name: string; account: string }

/** An MCP server as one thread's session registers it: granted, of its pool, and on the operator's network if private. A local one has a command and no URL. */
export interface ThreadMcpServer { name: string; url: string; token: string; command?: string[]; description: string | null }

/** What `Workspace.addMcpServer` and `probeMcpServer` take: a URL with an optional token, or a command with its environment. */
export interface McpServerInput { name: string; url?: string; token?: string; command?: string[]; env?: Record<string, string>; pool: Pool; dailyLimit?: number | null; minuteLimit?: number | null; offNetworkConfirmed?: boolean }

/** A machine as one thread sees it: granted, of its pool, with its limit. */
export interface ThreadMachine { name: string; kind: MachineKind; limit: MachineLimit; root: string | null; asUser?: boolean }

const DRAFT_MS = 60 * 60_000;
/** An upload that gets a random name instead of its own: the image types the web UI shows inline. */
const UPLOAD_IMAGE = /^\.(png|jpe?g|gif|webp|avif|bmp|heic)$/i;

/** account@host or account@host:port, with [v6] in brackets. */
export function parseMachineAddress(address: string): { username: string; host: string; port: number } {
  const m = /^([^@\s]+)@(\[[0-9a-fA-F:.]+\]|[^:\s@\[\]]+)(?::(\d+))?$/.exec(address.trim());
  const port = Number(m?.[3] ?? 22);
  if (!m || port < 1 || port > 65535) throw new Error("the address looks like account@host or account@host:port");
  // The account goes unquoted into the setup block and the sudoers lines the user pastes, so it is a plain POSIX user name.
  if (!/^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/.test(m[1]!)) throw new Error("the account is a user name: letters, digits, _, . and -, starting with a letter or _");
  return { username: m[1]!, host: m[2]!.replace(/^\[|\]$/g, ""), port };
}

/**
 * A host's addresses, and whether any is outside the operator's own network.
 * A resolver that never answers is no answer. A name in the harness's tailnet is for its
 * tailscaled to resolve (this machine's resolver doesn't know MagicDNS
 * names), and is on the operator's own network by definition.
 */
export async function resolveHost(host: string): Promise<{ addresses: string[]; outside: boolean }> {
  // The name itself stands for its address: the SSH and Proxmox connections take it through the harness's tailscaled (models/tailnet.ts).
  if (tailnetName(host)) return { addresses: [host], outside: false };
  const addresses = isIP(host) ? [host] : await Promise.race([
    lookup(host, { all: true }).then((all) => all.map((a) => a.address)),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${host} doesn't resolve`)), 5000).unref()),
  ]);
  if (!addresses.length) throw new Error(`${host} doesn't resolve`);
  return { addresses, outside: addresses.some((a) => !inOwnNetwork(a)) };
}

/** The address SSH connects to: the first IPv4 one, since the SSH client's sandbox has no IPv6. Without one, the first, which is refused saying so. */
const sshAddress = (addresses: string[]): string => addresses.find((a) => isIP(a) === 4) ?? addresses[0]!;

interface CommandSweep { since: Date; until: Date; found?: (paths: string[]) => void }
/** A sandbox command or background command, and the folders it could write (host paths). Open until `until`. */
interface CommandRun { thread: string; since: number; until?: number; scopes: string[] }

/**
 * Where Lyrica's file and command tools run, and what they may touch. One per
 * lyricad. Thread settings come from each user's user.db, so the user must be
 * unlocked; the folders each user may grant are in self.db.
 */
export class Workspace {
  private readonly worktreeCleanup = new Map<string, Promise<string>>();
  /** Each thread's running sweep and the command windows queued behind it. */
  private readonly sweeps = new Map<string, CommandSweep[]>();
  /** Each user's recent sandbox runs, so a sweep can tell when another thread could have written the same files meanwhile. */
  private readonly runs = new Map<string, CommandRun[]>();
  private readonly settingsByUser = new Map<string, WorkspaceSettings>();
  private readonly changesByUser = new Map<string, FileChanges>();
  private readonly sshTargets = new Map<string, SshTarget>();
  /** Private Git accounts whose host has newly left the operator's network, by `<userId>/<name>`: no token goes out until the user confirms. */
  private readonly gitRefused = new Set<string>();
  /** The email each account's commits carry, asked of its host once per daemon run, by `user/account/host/login`. */
  private readonly gitEmails = new Map<string, string>();
  /** Each clone's last failed install, by its repos/ folder and name (setup.ts). */
  private readonly setupFailed = new SetupFailures();
  /** The clone or fetch running in each clone's folder: threads that share it (a subagent's) take turns. */
  private readonly cloning = new Map<string, Promise<unknown>>();
  /** Package removals under way, by `user/thread` (removePackages): a turn's clone run waits for its thread's. */
  private readonly packageCleanup = new Map<string, Promise<number | undefined>>();
  /**
   * Private MCP servers whose host passed the own-network check in this
   * process, by `<userId>/<name>/<url>`. A private server is used only once
   * it is here, so after a restart none is registered, connected or sent its
   * token before its host has been checked again.
   */
  private readonly mcpChecked = new Set<string>();
  /** Each thread's browser, by `user/pool/thread`; the process behind one comes and goes. */
  private readonly browsers = new Map<string, Browser>();
  /** Key pairs for machines being added, by draft id, never saved before the machine is. */
  private readonly drafts = new Map<string, { userId: string; privateKey: string; publicKey: string; expires: number }>();
  /**
   * The SSH client: a sandboxed helper per connection, under the same front
   * door and self-test as the sandbox. Tests may pass their own.
   */
  readonly sshTransport: SshTransport;
  /** Which folders each user may grant. Only administrators change them. */
  readonly allowedPaths: AllowedPaths;
  /** Every thread's background commands, in memory only. */
  readonly jobs: Jobs;

  constructor(private readonly keyring: Keyring, private readonly users: Users, private readonly opts: WorkspaceOptions) {
    this.allowedPaths = new AllowedPaths(keyring.self(), users, keyring.home);
    const thread = (t: JobThread) => t as WorkspaceThread;
    this.jobs = new Jobs((t, job, output) => this.opts.onJobEnd?.(thread(t), job, output), undefined, {
      seed: (t) => this.opts.outputs?.(thread(t), (o) => o.lastNumber(t.threadId, "j")) ?? 0,
      data: (t, job, at, data) => {
        const k = `${t.userId}/${t.pool}/${t.threadId}/${job.id}`;
        let live = this.liveJobs.get(k);
        if (!live) this.liveJobs.set(k, (live = new LiveText()));
        this.opts.onOutput?.(thread(t), { id: job.id, ...(job.call ? { call: job.call } : {}), job: true, ...live.piece(at, data) });
      },
      changed: (t) => this.opts.onJobs?.(thread(t)),
      save: (t, job, output) => {
        this.liveJobs.delete(`${t.userId}/${t.pool}/${t.threadId}/${job.id}`);
        this.opts.outputs?.(thread(t), (o) => o.save(t.threadId, job, output));
      },
    });
    this.sshTransport = opts.sshTransport
      ?? sandboxedTransport(() => ({ ...this.door(), ...this.cg(), bwrap: this.opts.bwrap, pasta: this.opts.pasta, refused: this.networkRefused }));
  }

  settings(userId: string): WorkspaceSettings {
    let s = this.settingsByUser.get(userId);
    if (!s) {
      s = new WorkspaceSettings(() => this.users.userDb(userId), () => this.allowedPaths.list(userId));
      this.settingsByUser.set(userId, s);
    }
    return s;
  }

  // --- Command output (docs/workspace.md, "Command output") ---

  /** Bash calls running now, by `<user>/<pool>/<thread>/<id>`, with their output so far. */
  private readonly calls = new Map<string, { info: CommandOutput; kept: KeptOutput; thread: JobThread; network?: Network; controller: AbortController }>();
  /** Running jobs' text for the open views, by the same key. */
  private readonly liveJobs = new Map<string, LiveText>();
  /** Sudo passwords the person chose to keep for a while, in memory only, by user and machine (docs/workspace.md, "Root steps"). */
  private readonly keptPasswords = new Map<string, { password: Buffer; until: number; timer: NodeJS.Timeout }>();
  /** The last `c<n>` used in each thread since lyricad started. */
  private readonly lastCall = new Map<string, number>();

  /**
   * A bash call starts: numbers it, keeps its output as it comes and tells the open views, and keeps it with the
   * thread when it ends. `signal` aborts when the user stops the command (`stopRunning`), with the reason.
   */
  keepCall(t: WorkspaceThread, o: { call: string; place: string; command: string; cwd: string }): {
    id: string; signal: AbortSignal; push(data: Buffer): void; end(r: { state: CommandOutput["state"]; exitCode?: number | null; reason?: string }): { bytes: number; dropped: number };
  } {
    const tk = `${t.userId}/${t.pool}/${t.threadId}`;
    let stored = 0;
    try { stored = this.opts.outputs?.(t, (x) => x.lastNumber(t.threadId, "c")) ?? 0; } catch { /* locked: memory alone */ }
    const n = Math.max(this.lastCall.get(tk) ?? 0, stored) + 1;
    this.lastCall.set(tk, n);
    const info: CommandOutput = { id: `c${n}`, call: o.call, kind: "call", place: o.place, command: o.command, cwd: o.cwd, startedAt: new Date().toISOString(), state: "running", bytes: 0, dropped: 0 };
    const kept = new KeptOutput();
    const live = new LiveText();
    const k = `${tk}/${info.id}`;
    const controller = new AbortController();
    this.calls.set(k, { info, kept, thread: { userId: t.userId, pool: t.pool, threadId: t.threadId }, controller, ...(o.place === "sandbox" ? { network: this.network(t) } : {}) });
    return {
      id: info.id,
      signal: controller.signal,
      push: (data) => {
        const at = kept.bytes;
        kept.push(data);
        try { this.opts.onOutput?.(t, { id: info.id, call: o.call, ...live.piece(at, data) }); } catch { /* no view */ }
      },
      end: (r) => {
        this.calls.delete(k);
        Object.assign(info, { endedAt: new Date().toISOString(), state: r.state, bytes: kept.bytes, dropped: kept.dropped },
          r.exitCode !== undefined ? { exitCode: r.exitCode } : {}, r.reason ? { reason: r.reason } : {});
        try { this.opts.outputs?.(t, (x) => x.save(t.threadId, info, kept.buffer())); } catch { /* the thread is gone or locked */ }
        return { bytes: kept.bytes, dropped: kept.dropped };
      },
    };
  }

  /** A command's kept output by its id (`c<n>` or `j<n>`): running ones from memory, the rest from the thread. */
  outputOf(t: { userId: string; pool: Pool; threadId: string }, id: string): { job: CommandOutput; output: string } {
    const call = this.calls.get(`${t.userId}/${t.pool}/${t.threadId}/${id}`);
    if (call) return { job: { ...call.info, bytes: call.kept.bytes, dropped: call.kept.dropped }, output: call.kept.buffer().toString("utf8") };
    const job = this.jobs.output(t, id);
    if (job && job.job.state === "running" && !job.job.kind) return this.jobs.runningOutputs(t).find((r) => r.job.id === id)!;
    const stored = this.opts.outputs?.(t, (x) => { const j = x.get(t.threadId, id); return j && { job: j, output: x.text(t.threadId, id) ?? "" }; });
    if (stored) return stored;
    throw new Error(`no command ${id} in this thread`);
  }

  /** The output a tool call's command printed, by the call: what a conversation's bash row opens to. */
  outputByCall(t: { userId: string; pool: Pool; threadId: string }, call: string): { job: CommandOutput; output: string } | undefined {
    const prefix = `${t.userId}/${t.pool}/${t.threadId}/`;
    for (const [k, c] of this.calls) if (k.startsWith(prefix) && c.info.call === call) return this.outputOf(t, c.info.id);
    const running = this.jobs.runningOutputs(t).find((r) => r.job.call === call);
    if (running) return running;
    return this.opts.outputs?.(t, (x) => { const j = x.byCall(t.threadId, call); return j && { job: j, output: x.text(t.threadId, j.id) ?? "" }; });
  }

  /** The thread's background commands for the Jobs dropdown: running ones and kept ones, matching `q`, in `sort`'s order. */
  jobList(t: { userId: string; pool: Pool; threadId: string }, q = "", sort: OutputSort = "newest"): CommandOutput[] {
    const hit = searchTest(readSearch(q), false);
    const running = this.jobs.runningOutputs(t)
      .filter((r) => !q.trim() || [r.job.name ?? "", r.job.command, r.output].some(hit)).map((r) => r.job);
    const ids = new Set(running.map((j) => j.id));
    const kept = (this.opts.outputs?.(t, (x) => x.list(t.threadId, "job", q)) ?? []).filter((j) => !ids.has(j.id));
    return sortOutputs([...running, ...kept], sort);
  }

  /** What the agent's write and edit calls did to the user's files, with snapshots in their home workspace. */
  changes(userId: string): FileChanges {
    let c = this.changesByUser.get(userId);
    if (!c) {
      c = new FileChanges(() => this.users.userDb(userId), () => {
        const home = this.homeDir(userId);
        if (!isMounted(home)) throw new Locked("the home workspace is not mounted");
        return home;
      });
      this.changesByUser.set(userId, c);
    }
    return c;
  }

  /**
   * The cgroup a sandbox's runs join (cgroups.ts): its thread's, keyed like
   * its /tmp (a subagent in its parent's folder shares it), or OTHER for one
   * that belongs to no thread. Throws while lyricad has no cgroups to give.
   */
  private cg(t?: WorkspaceThread): { cgroup?: string } {
    const c = this.opts.cgroups;
    if (!c) return {};
    if ("refused" in c) throw new Error(c.refused);
    return { cgroup: c.leaf(t ? this.cgroupKey(t) : OTHER) };
  }

  private cgroupKey(t: WorkspaceThread): string {
    return `${t.userId}:${this.settings(t.userId).folderThread(t.threadId)}`;
  }

  /** What a thread's commands use in memory now (its cgroup's figures), or nothing while it has none. */
  memoryOf(t: WorkspaceThread): CgroupMemory | undefined {
    const c = this.opts.cgroups;
    return c && !("refused" in c) ? c.usage(this.cgroupKey(t)) : undefined;
  }

  /** The front door and excluded ports as they are now. */
  private door(): { exclude: number[]; front: number[]; frontHosts: string[]; mullvad?: Dialer; warn?: (line: string) => void } {
    const d = this.opts.frontDoor?.();
    const m = this.opts.mullvad?.();
    return {
      exclude: [...new Set([...this.opts.excludePorts, ...(d?.exclude ?? []), ...(m?.port ? [m.port] : [])])],
      ...m ? { mullvad: m.dial } : {},
      front: d?.ports ?? [443],
      frontHosts: d?.hosts ?? [],
      ...(this.opts.log ? { warn: this.opts.log } : {}),
    };
  }

  /** Where the user's home workspace is mounted. */
  homeDir(userId: string): string { return join(realpathSync(this.users.userDir(userId)), "home"); }

  /** Mounts the user's encrypted home workspace. Call when their key becomes available. */
  async mountHome(userId: string): Promise<string> {
    const key = this.keyring.subkey(userId, "home");
    try {
      await mountGocryptfs(join(this.users.userDir(userId), "home.crypt"), this.homeDir(userId), key);
    } finally {
      key.fill(0);
    }
    return this.homeDir(userId);
  }

  /** Unmounts it and drops the user's open settings and SSH connections. Call when their key is dropped. */
  async unmountHome(userId: string): Promise<void> {
    const open = [...this.sshTargets].filter(([k]) => k.startsWith(`${userId}/`));
    for (const [k] of open) this.sshTargets.delete(k);
    // Each ends what still runs on its machine before its connection goes.
    await Promise.all(open.map(([, t]) => t.close()));
    this.settingsByUser.delete(userId);
    this.changesByUser.delete(userId);
    await unmountGocryptfs(this.homeDir(userId));
    // A locked user's lasting /tmp must not stay readable in memory.
    if (this.opts.threadTmp && this.opts.threadTmp !== "home") await removeTrees([join(this.opts.threadTmp, encodeURIComponent(userId))]);
  }

  /** The thread's folder in the home workspace, on the host. */
  threadDir(t: WorkspaceThread, create = true): string {
    return this.folderDir(t.userId, this.settings(t.userId).folderThread(t.threadId), create);
  }

  /** The folder `id` has in the home workspace, optionally made if it isn't there yet. */
  private folderDir(userId: string, id: string, create = true): string {
    const home = this.homeDir(userId);
    if (!isMounted(home)) throw new Locked("the home workspace is not mounted");
    // Thread IDs may contain "/"; encoding keeps each one a single path component.
    const name = encodeURIComponent(id);
    if (!name || name === "." || name === "..") throw new Error(`unusable thread id: ${id}`);
    const dir = join(home, "threads", name);
    if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  /**
   * A daughter leaving its family (Detach, or kept when its parent is deleted) takes copies of the files it would
   * lose: each file in the folder it worked in, or in the family's /shared, that its messages name (`mentioned`,
   * paths as it sees them) or that it wrote there, copied to the same path in its own folder (its own shared/ for
   * /shared), with its thumbnail or a clip's poster, so its links still open. Nothing is moved, so the parent's
   * links still open too, and a file already at the new path is left. Runs in a sandbox with no network, the old
   * folders read-only, so a symlink the agent left can't point a copy anywhere else. Call before its settings lose the
   * parent. Returns how many files it copied.
   */
  async keepFiles(t: WorkspaceThread, mentioned: string[]): Promise<number> {
    const s = this.settings(t.userId);
    const folder = s.folderThread(t.threadId), root = s.familyRoot(t.threadId);
    const moving = folder !== t.threadId;
    const shared = root !== t.threadId && this.sharesFamilyFolder(t);
    if (!moving && !shared) return 0;
    const sharedFolder = s.folderThread(root);
    const wrote = s.writtenBy(t.threadId).flatMap(({ folder: f, path }) =>
      f === sharedFolder && path.startsWith("shared/") && shared ? [posix.join(SHARED, path.slice("shared/".length))] : f === folder ? [posix.join(WORKDIR, path)] : []);
    const OLD = `${FAMILY_ROOT}/from`, OLD_SHARED = `${FAMILY_ROOT}/from-shared`;
    const pairs: string[] = [];
    let n = 0;
    const inside = (p: string, base: string) => (p.startsWith(`${base}/`) ? p.slice(base.length + 1) : undefined);
    for (const p of new Set([...mentioned, ...wrote].map((p) => posix.normalize(p)))) {
      const own = moving ? inside(p, WORKDIR) : undefined;
      if (own && !own.split("/").includes(PANEL_DIR)) {
        pairs.push(`${OLD}/${own}`, `${WORKDIR}/${own}`);
        for (const ext of ["", ".png", ".jpg"]) pairs.push(`${OLD}/${PANEL_DIR}/thumbs/${own}${ext}`, `${WORKDIR}/${PANEL_DIR}/thumbs/${own}${ext}`);
      }
      const common = shared ? inside(p, SHARED) : undefined;
      if (common) pairs.push(`${OLD_SHARED}/${common}`, `${WORKDIR}/shared/${common}`);
      if (++n >= KEEP_FILES_LIMIT) break;
    }
    if (!pairs.length) return 0;
    const sharedDir = shared ? this.sharedDir(t) : undefined;
    const family = [...moving ? [{ path: this.threadDir(t), dest: OLD }] : [], ...sharedDir ? [{ path: sharedDir, dest: OLD_SHARED }] : []];
    const box = new Sandbox({ workdir: this.folderDir(t.userId, t.threadId), family, grants: [], network: { internet: false, services: false, hosts: [] }, ...this.cg(t), bwrap: this.opts.bwrap });
    // Only a regular file, never one already at the new path; each copy made is printed, NUL-ended.
    const copy = 'if [ -f "$1" ] && [ ! -L "$1" ] && [ ! -e "$2" ] && [ ! -L "$2" ]; then mkdir -p -- "$(dirname -- "$2")" && cp -p -- "$1" "$2" && printf "%s\\0" "$2"; fi; exit 0';
    const r = await box.run(["xargs", "-0", "-n", "2", "sh", "-c", copy, "sh"], { input: Buffer.from(pairs.map((p) => `${p}\0`).join("")), timeoutMs: KEEP_FILES_TIMEOUT_MS });
    if (r.code !== 0) throw new Error(r.stderr.toString().trim() || "copying the thread's files failed");
    const copied = r.stdout.toString().split("\0").filter(Boolean).filter((p) => !p.startsWith(`${WORKDIR}/${PANEL_DIR}/`));
    // What it wrote stays its own in its new folder.
    const mine = new Set(wrote.map((p) => (p.startsWith(`${SHARED}/`) ? `${WORKDIR}/shared/${p.slice(SHARED.length + 1)}` : p)));
    s.recordOrigins(t.threadId, copied.filter((p) => mine.has(p)).map((p) => p.slice(WORKDIR.length + 1)), t.threadId);
    return copied.length;
  }

  /**
   * What a Lyrica file takes of a thread's files (docs/daemon.md, "Export and import"), as parts: a thread with a
   * folder of its own gives all of it but its clones (`repos/`), worktrees, `node_modules` and the panel's own
   * folder; one working in a folder the file doesn't hold (`covered` says which threads it holds) gives the files
   * its messages name or it wrote there and in /shared, as Detach copies them; one whose folder the file holds
   * gives nothing more. Each part is read as a tar stream in a sandbox with no network and the folder read-only,
   * regular files only, so nothing lands on disk and a symlink the agent left is never followed.
   */
  bundleFiles(t: WorkspaceThread, mentioned: string[], covered: (threadId: string) => boolean): BundledFiles[] {
    const s = this.settings(t.userId);
    const folder = s.folderThread(t.threadId);
    const part = (dir: BundledFiles["dir"], from: string, names?: string[]): BundledFiles => {
      const FROM = `${FAMILY_ROOT}/from`;
      const box = new Sandbox({ family: [{ path: from, dest: FROM }], grants: [], network: { internet: false, services: false, hosts: [] }, ...this.cg(t), bwrap: this.opts.bwrap });
      const list = names
        ? `xargs -0 -r -n 1 sh -c '[ -f "$1" ] && [ ! -L "$1" ] && printf "%s\\0" "$1"; exit 0' sh`
        : `find . -mindepth 1 '(' -path ./repos -o -path ./worktrees -o -name node_modules -o -name ${PANEL_DIR} ')' -prune -o -type f -print0`;
      const input = names ? Buffer.from(names.map((n) => `./${n}\0`).join("")) : undefined;
      return {
        dir,
        async size() {
          const r = await box.run(["sh", "-c", `cd "$1" && ${list} | xargs -0 -r stat -c %s -- | awk '{ s += $1 } END { print s + 0 }'`, "sh", FROM], { input, timeoutMs: KEEP_FILES_TIMEOUT_MS });
          if (r.code !== 0) throw new Error(r.stderr.toString().trim() || "measuring the thread's files failed");
          return Number(r.stdout.toString().trim()) || 0;
        },
        async read() {
          const child = await box.start(["sh", "-c", `cd "$1" && ${list} | tar --create --file=- --format=gnu --null --no-recursion --ignore-failed-read --files-from=-`, "sh", FROM]);
          child.stdin.on("error", () => {});
          child.stdin.end(input);
          return child;
        },
      };
    };
    if (folder === t.threadId) return [part("", this.threadDir(t))];
    if (covered(folder)) return [];
    const root = s.familyRoot(t.threadId);
    const sharedDir = this.sharesFamilyFolder(t) ? this.sharedDir(t) : undefined;
    const sharedFolder = s.folderThread(root);
    const wrote = s.writtenBy(t.threadId).flatMap(({ folder: f, path }) =>
      f === sharedFolder && path.startsWith("shared/") && sharedDir ? [posix.join(SHARED, path.slice("shared/".length))] : f === folder ? [posix.join(WORKDIR, path)] : []);
    const own = new Set<string>(), common = new Set<string>();
    for (const p of [...mentioned, ...wrote].map((x) => posix.normalize(x)).slice(0, KEEP_FILES_LIMIT)) {
      if (p.startsWith(`${WORKDIR}/`) && !p.split("/").includes(PANEL_DIR)) own.add(p.slice(WORKDIR.length + 1));
      else if (sharedDir && p.startsWith(`${SHARED}/`)) common.add(p.slice(SHARED.length + 1));
    }
    return [...(own.size ? [part("", this.threadDir(t), [...own])] : []), ...(sharedDir && common.size ? [part("shared", sharedDir, [...common])] : [])];
  }

  /**
   * Unpacks one part of a Lyrica file's files into an imported thread's own folder (`dir` "shared": its shared/),
   * in a sandbox with no network whose one writable folder is that folder: whatever the file's tar names, it lands
   * there or nowhere. Write the tar to `stdin`; `done` settles when it is unpacked.
   */
  async unbundleFiles(t: WorkspaceThread, dir: BundledFiles["dir"]): Promise<{ stdin: Writable; done: Promise<void> }> {
    const box = new Sandbox({ workdir: this.folderDir(t.userId, t.threadId), grants: [], network: { internet: false, services: false, hosts: [] }, ...this.cg(t), bwrap: this.opts.bwrap });
    const child = await box.start(["sh", "-c", 'mkdir -p -- "$1" && exec tar --extract --file=- -C "$1" --no-same-owner --no-same-permissions', "sh", dir ? `${WORKDIR}/${dir}` : WORKDIR]);
    const err: Buffer[] = [];
    child.stderr.on("data", (d: Buffer) => { if (err.length < 16) err.push(d); });
    child.stdout.resume();
    child.stdin.on("error", () => {});
    const done = new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => (code === 0 ? resolve() : reject(new Error("the file's files could not be unpacked"))));
    });
    done.catch(() => {});
    return { stdin: child.stdin, done };
  }

  /** Whether the user's home workspace is mounted: without it no thread's files can be read (a failed mount leaves it so). */
  homeMounted(userId: string): boolean {
    return isMounted(this.homeDir(userId));
  }

  /** Removes the folder an import that failed made for a thread that was never stored. */
  async dropThreadFolder(userId: string, threadId: string): Promise<void> {
    const home = this.homeDir(userId);
    if (!isMounted(home)) return;
    await removeTrees([join(home, "threads", encodeURIComponent(threadId))]);
  }

  /**
   * Whether the thread gets its family's /shared: not a local-only thread
   * (itself or below the top) under a topmost thread that may call the cloud,
   * since what it put there would reach that thread's model.
   */
  sharesFamilyFolder(t: WorkspaceThread): boolean {
    const s = this.settings(t.userId);
    const root = s.familyRoot(t.threadId);
    const restricted = this.opts.restricted ?? (() => true);
    if (restricted(t.userId, t.pool, root)) return true;
    for (let id: string | null = t.threadId; id && id !== root; id = s.thread(id).parent) if (restricted(t.userId, t.pool, id)) return false;
    return true;
  }

  /**
   * The folder a thread shares with its family (docs/workspace.md, "Handing
   * files over"): `shared/` in its topmost thread's folder (the project
   * folder, for a project's chat and threads), so the person sees it there
   * and it goes with that thread. None where sharesFamilyFolder says no.
   */
  sharedDir(t: WorkspaceThread, create = true): string | undefined {
    if (!this.sharesFamilyFolder(t)) return undefined;
    const root = this.settings(t.userId).familyRoot(t.threadId);
    const dir = join(this.threadDir({ userId: t.userId, pool: t.pool, threadId: root }, create), "shared");
    if (create) {
      try { mkdirSync(dir, { mode: 0o700 }); } catch (err) { if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err; }
    }
    // A thread can put a file or a link there instead: then the family goes without, rather than every sandbox failing.
    return lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() ? dir : undefined;
  }

  /**
   * The thread's own part of /shared (docs/workspace.md, "Handing files
   * over"): `shared/<id>/`, made for it, the one part of /shared it writes.
   * A subagent writes in the part of the thread that started it (past any
   * subagents), as it works in that thread's folder, so
   * the person sees one folder per thread there, named by its title.
   * Whatever another thread left at that name is replaced by the folder.
   */
  sharedOwn(t: WorkspaceThread, shared: string): string {
    const name = encodeURIComponent(t.sharesAs ?? t.threadId);
    const dir = join(shared, name);
    try { if (!lstatSync(dir).isDirectory()) rmSync(dir, { force: true }); } catch { /* not there yet */ }
    try { mkdirSync(dir, { mode: 0o700 }); } catch (err) { if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err; }
    return name;
  }

  /**
   * The other members of the thread's family whose folders it may read, each
   * mounted read-only where that thread sees its own folder's alias
   * (`/thread-workspaces/<id>`), so a path one reports works in the others.
   * A local-only member's folder (it, or a thread between it and the top,
   * local-only under a top that may call the cloud) reaches only a member
   * that is local-only too, as with /shared (sharesFamilyFolder).
   */
  familyFolders(t: WorkspaceThread): { path: string; dest: string }[] {
    const s = this.settings(t.userId);
    const home = this.homeDir(t.userId);
    const root = s.familyRoot(t.threadId);
    const restricted = this.opts.restricted ?? (() => true);
    const allLocal = restricted(t.userId, t.pool, root);
    const local = (thread: string) => {
      if (allLocal) return true;
      for (let id: string | null = thread, i = 0; id && id !== root && i < 100; id = s.thread(id).parent, i++) if (restricted(t.userId, t.pool, id)) return true;
      return false;
    };
    // A member started narrowed (fewer folders or repositories) mustn't read what it was narrowed away from.
    if (s.narrowed(t.threadId)) return [];
    const own = s.folderThread(t.threadId);
    const mayRead = local(t.threadId) ? () => true : (id: string) => !local(id);
    const folders = new Set(s.family(root).map((id) => s.folderThread(id)));
    folders.delete(own);
    // Asked only when there is a member's folder to mount: it reads both pools' threads.
    if (!folders.size) return [];
    const inPool = this.opts.onlyIn?.(t.userId, t.pool) ?? (() => false);
    return [...folders].filter((id) => inPool(id) && mayRead(id)).flatMap((id) => {
      const path = join(home, "threads", encodeURIComponent(id));
      try { if (!lstatSync(path).isDirectory()) return []; } catch { return []; }
      return [{ path, dest: `${FAMILY_ROOT}/${encodeURIComponent(id)}` }];
    });
  }

  /**
   * Where a user's threads keep their lasting /tmp: `threadTmp`/<user> (a
   * tmpfs, emptied on Lock and gone when lyricad restarts), or tmp/ in the
   * encrypted home with "home". Throws while the home isn't mounted, and,
   * loudly, when `threadTmp` is missing or isn't a tmpfs: never a quiet
   * fallback to the disk.
   */
  tmpRoot(userId: string): string {
    const home = this.homeDir(userId);
    if (!isMounted(home)) throw new Locked("the home workspace is not mounted");
    const root = this.opts.threadTmp;
    if (root === "home") return join(home, "tmp");
    if (!root || !isTmpfs(root)) throw new Error(`threads' /tmp needs lyricad's tmpfs at ${root ?? "THREAD_TMP"}, and it isn't there: re-run daemon/deploy/install.sh (Debian) or rebuild NixOS, then restart lyricad (docs/daemon.md, "Deployment")`);
    return join(root, encodeURIComponent(userId));
  }

  /**
   * A thread's /tmp, which lasts between commands: <id> in tmpRoot, outside
   * the thread folder, keyed like the folder (a subagent that works in its
   * parent's folder shares its /tmp too). Emptied when the thread's work ends
   * (emptyTmp) and gone when the thread is forgotten.
   */
  tmpDir(t: WorkspaceThread): string {
    const dir = join(this.tmpRoot(t.userId), encodeURIComponent(this.settings(t.userId).folderThread(t.threadId)));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  /**
   * Empties a thread's lasting /tmp once its work has ended, alongside
   * removePackages: only its own (never the parent's it shares), and not
   * while one of its background commands runs. It is renamed away in the tick
   * of the call, so a turn that starts during the removal has a /tmp of its
   * own. Returns whether it removed one.
   */
  async emptyTmp(t: WorkspaceThread): Promise<boolean> {
    if (this.settings(t.userId).folderThread(t.threadId) !== t.threadId) return false;
    if (this.jobs.list(t).some((j) => j.state === "running")) return false;
    // Its cgroup goes too, once nothing runs in it; what it held is charged to the sandboxes' cgroup.
    const c = this.opts.cgroups;
    if (c && !("refused" in c)) c.drop(this.cgroupKey(t));
    const name = encodeURIComponent(t.threadId);
    if (!name || name === "." || name === "..") return false;
    const dir = join(this.tmpRoot(t.userId), name);
    if (!existsSync(dir)) return false;
    const going = join(this.tmpRoot(t.userId), `.removing-${randomBytes(8).toString("hex")}`);
    renameSync(dir, going);
    await removeTrees([going]);
    return true;
  }

  /**
   * One thread's target, settings, internet switch and folders, each read
   * fresh when called. Its settings are what applies now: the strictest mode
   * and switches of it and its ancestors.
   */
  forThread(t: WorkspaceThread) {
    return {
      prepareWorktrees: () => this.prepareWorktrees(t),
      /** The user's own command rules and, in a project, the project's: each list decides, and the strictest wins. */
      commandRules: () => { const s = this.settings(t.userId); return [s.userCommandRules(), ...t.project ? [s.commandRules(t.pool, t.project)] : []]; },
      /** The project's checks, read when a code turn ends; none outside a project or in its read-only chat. */
      checks: () => t.project && !t.coordinates ? this.settings(t.userId).checks(t.pool, t.project) : [],
      target: (machine?: string) => this.targetFor(t, machine),
      /** Where its family reads its folder, whether it has /shared, and the one part of /shared it writes (none in a project chat, or without /shared). */
      family: () => {
        const shared = this.sharesFamilyFolder(t);
        return {
          folder: `${FAMILY_ROOT}/${encodeURIComponent(this.settings(t.userId).folderThread(t.threadId))}`,
          shared,
          ...!t.coordinates && shared ? { handover: `${SHARED}/${encodeURIComponent(t.sharesAs ?? t.threadId)}` } : {},
        };
      },
      settings: () => { const s = this.settings(t.userId).effective(t.threadId); return { ...s, grants: ownGrants(t, s.grants), ...(t.coordinates ? { coordinates: true } : {}) }; },
      machines: () => this.machinesFor(t),
      /** The thread's repositories, where each is cloned and whether its token reaches the sandbox now. */
      repositories: () => this.repositoriesFor(t),
      /** Clones or fetches the thread's repositories, at the start of a turn: what failed, in plain words. */
      cloneRepositories: () => this.cloneFor(t),
      /** The agent adds a repository to the thread, after the user approved it. */
      addRepository: (r: ThreadRepository) => this.addRepository(t, r),
      /** What the thread's pool's Git accounts can see, for the agent to pick from. */
      gitAccounts: () => this.settings(t.userId).gitAccounts().filter((a) => a.pool === t.pool).map((a) => ({ name: a.name, kind: a.kind, host: a.host })),
      /** One action on one of the thread's Proxmox machines. */
      proxmox: (machine: string, action: ProxmoxAction, vm?: string) => this.proxmox(t, machine, action, vm),
      /** Whether the user allowed this exact suspect command on this machine in this thread. */
      allowedInThread: (machine: string, command: string) =>
        this.settings(t.userId).allowedInThread(t.threadId).some((a) => a.machine === machine && a.command === command),
      /** Uses the person's yes to a held approval, once, if it is for exactly this call; a locked database has none. */
      takeGrant: (key: string) => { try { return this.settings(t.userId).takeGrant(t.threadId, key); } catch { return false; } },
      /** The MCP servers the thread may use now, read at every call. */
      mcpServers: () => this.mcpServersFor(t),
      /** Checks each private server's host at the start of a turn: one that left the operator's network is held back until the user confirms. */
      checkMcpServers: () => this.checkMcpServers(t),
      /** How a connection to one of its servers went, for Settings. */
      mcpServerState: (name: string, kind: McpStateKind) => {
        try {
          const s = this.settings(t.userId);
          // A server held back stays so whatever a connection still open says: only checkMcpHost or the user ends that.
          if (s.mcpServer(name)?.state?.kind !== "offNetwork") s.mcpServerState(name, kind);
        } catch { /* locked: shown only */ }
      },
      /** Its browser, for the `browse` tool and the gate that asks before it sends a form. */
      browser: () => this.browser(t),
      /** Starts one of its local servers in its sandbox, for the session's transport. */
      startMcpServer: (name: string) => this.startMcpServer(t, name),
      /** The server's call budget: refused says why a call may not go now; record counts one that went. A locked database refuses nothing. */
      mcpBudget: (name: string): McpBudget => ({
        refused: () => { try { return this.settings(t.userId).mcpCallRefused(name); } catch { return undefined; } },
        record: () => { try { this.settings(t.userId).recordMcpCall(name); } catch { /* locked: uncounted */ } },
      }),
      /** Whether the user allowed this MCP tool on this server in this thread. */
      toolAllowedInThread: (server: string, tool: string) => this.settings(t.userId).toolAllowedInThread(t.threadId, server, tool),
      /** Whether this server's tools skip the card in Bypass permissions (its own Allow bypass), read at every call. A locked database says no. */
      mcpBypass: (server: string) => { try { return this.settings(t.userId).mcpBypassFor(server); } catch { return false; } },
      /** An approved plan switching the thread's mode. */
      setMode: (mode: PermissionMode) => { this.settings(t.userId).setThread(t.threadId, t.pool, { mode }); },
      network: (): Network => this.network(t),
      folders: () => this.folders(t),
      /** Called after the agent's write or edit tool changed a file, so removing the turn can undo it. */
      recordChange: (c: NewChange) => { this.changes(t.userId).record(t.pool, t.threadId, c); },
      /** A bash call starts: its whole output is kept as it comes, and with the thread once it ends (`c<n>`). */
      keepOutput: (o: { call: string; place: string; command: string; cwd: string }) => this.keepCall(t, o),
      /** The file whichever thread names it (`fileKey`). */
      fileKey: (path: string) => this.fileKey(t, path),
      /** The agent's write or edit call wrote this file (as it sees the path). */
      madeFiles: (paths: string[]) => { try { this.madeFiles(t, paths); } catch { /* locked: unrecorded */ } },
      /** The agent's sandbox command starts: until it ends, another thread's sweep of the same folders can't tell whose a change is. */
      commandStarted: (since: Date) => { this.commandStarted(t, since); },
      /** In the background, estimate file origins from mtimes within the command's run. */
      madeDuring: (since: Date, until: Date, found?: (paths: string[]) => void) => { this.sweepDuring(t, since, until, found); },
      /** A sandbox for page preview: no network or credentials, folders read-only (previewTargetFor). */
      previewTarget: () => this.previewTargetFor(t),
      /** Files the panel added or removed since the agent's last turn, names only; taking them clears them. */
      fileNotes: () => this.settings(t.userId).takeFileNotes(t.threadId),
      ...(this.opts.onJobEnd ? {
        /** Starts a background command in the sandbox or on one of the thread's machines; the call was approved already. */
        startJob: async (command: string, machine?: string, timeoutS?: number, o?: { name?: string; call?: string }) => {
          const target = this.targetFor(t, machine);
          // A machine's job connects in the background, so one started while the machine reboots waits for it.
          if (machine) return this.jobs.start(t, machine, () => this.targetFor(t, machine), command, machineReady, timeoutS, o);
          // A sandbox job gets no sweep of its own, but it writes in the thread's folders while it runs.
          const run = this.commandStarted(t, new Date());
          const network = this.network(t);
          try {
            return this.jobs.start(t, "sandbox", target, command, await target.cwd(), timeoutS, { ...o, network, done: () => this.commandEnded(run, new Date()) });
          } catch (err) { this.commandEnded(run, new Date()); throw err; }
        },
        jobs: () => this.jobs.list(t),
        // The agent reads what a terminal would have shown (foldOutput), not every frame of a progress bar.
        jobOutput: (id: string) => { const { job: { kind: _k, bytes: _b, dropped: _d, ...job }, output } = this.outputOf(t, id); return { job, output: foldOutput(output) }; },
        stopJob: (id: string) => this.jobs.stop(t, id),
      } : {}),
    };
  }

  private imageHome(userId: string): string {
    this.keyring.userKey(userId);
    const home = this.homeDir(userId);
    if (!isMounted(home)) throw new Locked("the home workspace is not mounted");
    return home;
  }

  imageFiles(t: WorkspaceThread): ThreadImages {
    return new ThreadImages(() => this.imageHome(t.userId), () => {
      const id = encodeURIComponent(this.settings(t.userId).folderThread(t.threadId));
      if (!id || id === "." || id === "..") throw new Error("unusable thread id");
      return ["threads", id];
    }, path => this.files(t).read(path), (paths) => this.madeFiles(t, paths),
    // A project chat's go in its shared/, as its uploads do (saveUpload), so its threads can read them at /shared.
    () => this.sharesOwnFolder(t),
    // A rejected or picked image keeps the record of the thread that made it, as a rename in Files does.
    (from, to) => {
      const s = this.settings(t.userId), f = this.originKey(t, from), k = this.originKey(t, to);
      if (f && k && f.folder === k.folder) s.moveOrigins(f.folder, f.path, k.path);
    },
    // Cleared rejects take their records with them, as a delete in Files does.
    (paths) => { const s = this.settings(t.userId); for (const p of paths) { const key = this.originKey(t, p); if (key) s.dropOrigins(key.folder, [key.path]); } },
    () => this.files(t));
  }

  /** A project chat whose shared/ is its own folder's (it is its family's top): what it makes goes there. */
  private sharesOwnFolder(t: WorkspaceThread): boolean {
    return !!t.coordinates && this.sharedDir(t) === join(this.threadDir(t), "shared");
  }

  /**
   * Where a path the agent sees lies among the thread folders, for the record of which thread wrote it: the thread whose
   * folder holds it and the path inside that folder. /shared is `shared/` in the thread family's topmost folder. A grant's
   * path, or one outside every folder, has none.
   */
  originKey(t: WorkspaceThread, path: string): { folder: string; path: string } | undefined {
    const s = this.settings(t.userId);
    const p = posix.normalize(path);
    const inside = (root: string) => (p.startsWith(`${root}/`) ? p.slice(root.length + 1) : undefined);
    const alias = this.workdirAlias(t);
    const own = inside(WORKDIR) ?? (alias ? inside(alias) : undefined);
    if (own) return { folder: s.folderThread(t.threadId), path: own };
    const shared = inside(SHARED);
    if (shared) return { folder: s.folderThread(s.familyRoot(t.threadId)), path: `shared/${shared}` };
    return undefined;
  }

  /**
   * The same file whichever thread names it, for telling threads that change one file apart: a file in a thread's
   * folder or /shared by its folder, a file in a writable grant (mounted at its own path) by that path. A machine's,
   * a worktree's own or anything else is undefined: no other thread writes it there.
   */
  fileKey(t: WorkspaceThread, path: string): string | undefined {
    const origin = this.originKey(t, path);
    if (origin) return `${origin.folder}:${origin.path}`;
    const p = posix.normalize(path);
    return this.grantsFor(t).some((g) => g.writable && p.startsWith(`${g.path.replace(/\/$/, "")}/`)) ? `grant:${p}` : undefined;
  }

  /**
   * How thread `c` writes the file thread `t` renamed or moved from `from` to `to` (both as `t` sees them), old and
   * new: by the thread folder when `c` works in that folder, by /shared when the file is in its family's, by the
   * folder's path in FAMILY_ROOT when its thread is of `c`'s family, by the path itself in a grant `c` has, and relative to its folder
   * as a link's target. None when `c` can't reach the file; a move into another folder only respells it in `t`.
   */
  respellings(t: WorkspaceThread, from: string, to: string, c: WorkspaceThread): Respelling[] {
    const k = this.originKey(t, from), n = this.originKey(t, to);
    if (!k) {
      const p = posix.normalize(from), under = (g: Grant) => p === g.path || p.startsWith(`${g.path.replace(/\/$/, "")}/`);
      return this.grantsFor(c).some(under) ? [{ from: p, to: posix.normalize(to) }] : [];
    }
    if (!n || n.folder !== k.folder) return c.threadId === t.threadId ? [{ from: posix.normalize(from), to: posix.normalize(to) }] : [];
    const s = this.settings(c.userId);
    const out: Respelling[] = [];
    const add = (prefix: string, strip: string, link?: true) => {
      if (k.path.startsWith(strip) && n.path.startsWith(strip)) out.push({ from: prefix + k.path.slice(strip.length), to: prefix + n.path.slice(strip.length), ...(link ? { link } : {}) });
    };
    if (s.folderThread(c.threadId) === k.folder) {
      add(`${WORKDIR}/`, "");
      add("", "", true);
    }
    const root = s.familyRoot(c.threadId);
    if (s.folderThread(root) === k.folder) add(`${SHARED}/`, "shared/");
    // The path any thread of the family reads the folder at, which is how threads hand each other files.
    if (s.familyRoot(k.folder) === root) add(`${FAMILY_ROOT}/${encodeURIComponent(k.folder)}/`, "");
    return out;
  }

  /** Thread `t` wrote these files (as the agent sees them). With `since`, estimated by the sweep over a command's run. */
  madeFiles(t: WorkspaceThread, paths: string[], since?: Date): void {
    const s = this.settings(t.userId);
    const byFolder = new Map<string, string[]>();
    for (const path of paths) {
      const key = this.originKey(t, path);
      if (key && !key.path.split("/").includes(PANEL_DIR)) byFolder.set(key.folder, [...(byFolder.get(key.folder) ?? []), key.path]);
    }
    for (const [folder, inFolder] of byFolder) s.recordOrigins(folder, inFolder, t.threadId, since?.toISOString());
  }

  /** The host folders a sandbox command of `t` can write: its folder and its own part of /shared. None it can't. */
  private writeScopes(t: WorkspaceThread): string[] {
    if (t.coordinates) return [];
    try {
      const dir = this.threadDir(t, false), shared = this.sharedDir(t, false);
      return [dir, ...shared ? [join(shared, encodeURIComponent(t.sharesAs ?? t.threadId))] : []];
    } catch { return []; }
  }

  /** A sandbox command or job of `t` starts at `since`: noted until it ends, so overlapping sweeps can tell. */
  commandStarted(t: WorkspaceThread, since: Date): CommandRun | undefined {
    const scopes = this.writeScopes(t);
    if (!scopes.length) return undefined;
    const now = Date.now();
    // Ended runs matter only to sweeps of runs that overlapped them; a run left open (a lost end) is dropped after a day.
    const list = (this.runs.get(t.userId) ?? []).filter((r) => r.until === undefined ? now - r.since < RUN_OPEN_MS : now - r.until < RUN_KEPT_MS);
    const run: CommandRun = { thread: t.threadId, since: since.getTime(), scopes };
    list.push(run);
    this.runs.set(t.userId, list.slice(-RUN_LIMIT));
    return run;
  }

  private commandEnded(run: CommandRun | undefined, until: Date): void {
    if (run && run.until === undefined) run.until = until.getTime();
  }

  /**
   * Of `t`'s writable roots (host paths), the ones another thread's command or job could also have written in
   * [since, until]: a modification time there can't say whose a change is.
   */
  private sharedRuns(t: WorkspaceThread, scopes: string[], since: Date, until: Date): Set<string> {
    const out = new Set<string>();
    for (const r of this.runs.get(t.userId) ?? []) {
      if (r.thread === t.threadId || r.since > until.getTime() || (r.until !== undefined && r.until < since.getTime())) continue;
      // The same folder only: a /shared inside a folder is read-only there, and the sweep skips it.
      for (const s of scopes) if (r.scopes.includes(s)) out.add(s);
    }
    return out;
  }

  /** One sweep at a time per thread. Keep the windows separate: gaps between commands are not time they ran. */
  sweepDuring(t: WorkspaceThread, since: Date, until: Date, found?: (paths: string[]) => void): void {
    const run = this.runs.get(t.userId)?.find((r) => r.thread === t.threadId && r.since === since.getTime() && r.until === undefined);
    this.commandEnded(run, until);
    if (t.coordinates || since >= until) return;
    const key = `${t.userId}/${t.threadId}`;
    const sweep: CommandSweep = { since, until, found };
    const pending = this.sweeps.get(key);
    if (pending) { if (pending.length < SWEEP_QUEUE_LIMIT) pending.push(sweep); return; }
    const queue: CommandSweep[] = [];
    this.sweeps.set(key, queue);
    void (async () => {
      for (let next: typeof sweep | undefined = sweep; next; next = queue.shift()) {
        await this.madeDuring(t, next.since, next.until, next.found).catch(() => {});
      }
      this.sweeps.delete(key);
    })();
  }

  /** Estimates origins and overlap from mtimes within the run, only where its sandbox could write. */
  async madeDuring(t: WorkspaceThread, since: Date, until: Date, found?: (paths: string[]) => void): Promise<void> {
    const dir = this.threadDir(t, false), shared = this.sharedDir(t, false);
    const workdir = lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() ? dir : undefined;
    // Look through the read-only bind; a part removed or replaced since the command must stay that way.
    const part = encodeURIComponent(t.sharesAs ?? t.threadId);
    // Where another thread's run overlapped this one in the same folder, a modification time is nobody's for sure: skip it.
    const overlapped = this.sharedRuns(t, [dir, ...shared ? [join(shared, part)] : []], since, until);
    const roots = [...workdir && !overlapped.has(dir) ? [WORKDIR] : [], ...shared && !overlapped.has(join(shared, part)) ? [`${SHARED}/${part}`] : []];
    if (!roots.length) return;
    const box = new Sandbox({ workdir, shared, readOnly: true, grants: [], network: { internet: false, services: false, hosts: [] }, ...this.cg(t), bwrap: this.opts.bwrap });
    // When /workspace also holds /shared, this alias is entirely read-only in the command's sandbox.
    const skipSharedAlias = shared === join(dir, "shared") ? ` -o -path ${WORKDIR}/shared` : "";
    const stamp = (at: Date) => (at.getTime() / 1000).toFixed(3);
    const script = `end=$1; shift; find "$@" -mindepth 1 -xdev \\( -name .git -o -name node_modules -o -name .lyrica -o -path ${WORKDIR}/repos${skipSharedAlias} \\) -prune -o -type f -newermt "@$0" ! -newermt "@$end" -print0 2>/dev/null | head -z -n ${NEW_FILES_LIMIT}`;
    const r = await box.run(["sh", "-c", script, stamp(since), stamp(until), ...roots], { timeoutMs: 10_000 });
    const paths = r.stdout.toString().split("\0").filter(Boolean);
    if (!paths.length) return;
    this.madeFiles(t, paths, since);
    found?.(paths);
  }

  /**
   * Which thread wrote each entry of a listing, by its path; a whole listing of one folder (`dir`, not cut short)
   * also drops the records of what it no longer holds, since the agent's commands can delete files the panel never sees go.
   */
  fileOrigins(t: WorkspaceThread, entries: FileEntry[], dir?: string): Map<string, string> {
    const s = this.settings(t.userId);
    const out = new Map<string, string>();
    const listed = dir !== undefined ? this.originKey(t, posix.join(dir, "x")) : undefined;
    if (listed) s.pruneOrigins(listed.folder, posix.dirname(listed.path) === "." ? "" : posix.dirname(listed.path), entries.map((e) => e.name));
    const byFolder = new Map<string, { path: string; key: string }[]>();
    for (const e of entries) {
      const key = this.originKey(t, e.path);
      if (key) byFolder.set(key.folder, [...(byFolder.get(key.folder) ?? []), { path: e.path, key: key.path }]);
    }
    for (const [folder, items] of byFolder) {
      const found = s.origins(folder, items.map((i) => i.key));
      for (const i of items) { const thread = found.get(i.key); if (thread) out.set(i.path, thread); }
    }
    return out;
  }


  /**
   * The thread's Files panel: its folder, its family's /shared (a root of its
   * own unless that is inside the folder it works in, as for the family's top
   * thread and those working in its folder, which still reach it at /shared,
   * as the agent's tools do) and grants, every operation in
   * a fresh sandbox with no network. Grants are checked against the allowed
   * paths as they are now, as for the agent's tools. In a project chat each of its
   * threads' folders the agent may read (familyFolders) is a read-only root too,
   * so the person finds every thread's files from the chat.
   */
  files(t: WorkspaceThread): ThreadFiles {
    const s = this.settings(t.userId);
    const tw = s.effective(t.threadId);
    const shared = this.sharedDir(t);
    const own = shared === join(this.threadDir(t), "shared");
    const family = this.familyFolders(t);
    const box = new Sandbox({
      // Its family's folders too, read-only, so a link to another thread's file (/thread-workspaces/<id>/…) opens.
      workdir: this.threadDir(t), workdirAlias: this.workdirAlias(t), shared, family, grants: tw.grants, network: { internet: false, services: false, hosts: [] },
      check: (g) => checkGrant(s.allowed(), t.pool, g), ...this.cg(t), bwrap: this.opts.bwrap,
    });
    // What the panel uploads is the panel's thread's; what it renames or deletes takes its record along.
    return new ThreadFiles(box, tw.grants, (kind, names) => s.noteFiles(t.threadId, kind, names), WORKDIR, {
      added: (paths) => this.madeFiles(t, paths),
      moved: (from, to) => {
        const f = this.originKey(t, from), k = this.originKey(t, to);
        if (f && k && f.folder === k.folder) s.moveOrigins(f.folder, f.path, k.path);
        else if (f) s.dropOrigins(f.folder, [f.path]);
      },
      removed: (paths) => { for (const p of paths) { const key = this.originKey(t, p); if (key) s.dropOrigins(key.folder, [key.path]); } },
    }, !!shared && !own, (t.coordinates ? family : []).map((f) => ({ threadId: decodeURIComponent(f.dest.slice(FAMILY_ROOT.length + 1)), dest: f.dest })),
    this.folderCounts(t));
  }

  /** Each thread's folder counts for its Files panel, for the threads opened most recently. */
  private readonly counts = new Map<string, FolderCounts>();
  private folderCounts(t: WorkspaceThread): FolderCounts {
    const key = `${t.userId}/${t.pool}/${t.threadId}`;
    const counts = this.counts.get(key) ?? new Map();
    this.counts.delete(key);
    this.counts.set(key, counts);
    for (const old of this.counts.keys()) { if (this.counts.size <= COUNTED_THREADS) break; this.counts.delete(old); }
    return counts;
  }

  /** What the thread's tools may reach: its settings, or nothing while the self-test has refused network. */
  network(t: WorkspaceThread): Network {
    if (this.networkRefused) return { internet: false, services: false, hosts: [], pageReader: this.settings(t.userId).network(t.threadId, t.pool).pageReader };
    return this.settings(t.userId).network(t.threadId, t.pool);
  }

  /** Why network modes are refused on this host, if the self-test found a reason. */
  networkRefused: string | undefined;
  /** Whether that reason is an escape, which stands: a sandbox that only didn't start may start later (the network wasn't up yet). */
  networkUnsafe = false;

  /**
   * Checks, on this host, that a sandbox can't undo its own firewall: it
   * tries a nested user namespace followed by `nft flush ruleset`, and a
   * connection the rules block. If any of it works, or a networked sandbox
   * can't start at all, every thread runs with network off and the reason is
   * kept in `networkRefused`. lyricad calls this at startup, and again while
   * a networked sandbox only didn't start.
   */
  async selfTest(): Promise<string | undefined> {
    const dir = mkdtempSync(join(tmpdir(), "lyrica-selftest-"));
    const probe = [
      "unshare -r nft flush ruleset >/dev/null 2>&1 && echo ESCAPE:flushed the rules from a nested user namespace",
      "nft flush ruleset >/dev/null 2>&1 && echo ESCAPE:flushed the rules",
      "timeout 3 bash -c 'exec 3<>/dev/tcp/1.1.1.1/443' 2>/dev/null && echo ESCAPE:reached a blocked address",
      "echo DONE",
    ].join("; ");
    try {
      // One allowed host that answers nothing: enough to start pasta and load the rules.
      const box = new Sandbox({
        workdir: dir, grants: [], network: { internet: false, services: false, hosts: ["192.0.2.1:9"] },
        ...this.door(), ...this.cg(), bwrap: this.opts.bwrap, pasta: this.opts.pasta,
      });
      const r = await box.run(["bash", "-c", probe], { timeoutMs: 30_000 });
      const out = r.stdout.toString();
      const escape = /ESCAPE:(.*)/.exec(out)?.[1];
      this.networkUnsafe = !!escape;
      if (escape) this.networkRefused = `the sandbox ${escape}`;
      else if (r.code !== 0 || !out.includes("DONE")) this.networkRefused = `a networked sandbox didn't start: ${r.stderr.toString().trim() || `exit ${r.code}`}`;
      else this.networkRefused = undefined;
    } catch (err) {
      this.networkRefused = `a networked sandbox didn't start: ${(err as Error).message}`;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    return this.networkRefused;
  }

  /** A subagent's thread gets its parent's settings, or stricter ones. See WorkspaceSettings.inheritSettings. */
  inheritSettings(parent: WorkspaceThread, childThreadId: string, narrower?: Parameters<WorkspaceSettings["inheritSettings"]>[3]): ThreadWorkspace {
    return this.settings(parent.userId).inheritSettings(parent.threadId, childThreadId, parent.pool, narrower);
  }

  /** The folders the thread may use now: its own, as far as every ancestor still grants them. */
  grantsFor(t: WorkspaceThread): Grant[] { return this.settings(t.userId).effective(t.threadId).grants; }

  /** What the thread works in: host folders, and `<machine>:<root>` for its machines with a root. Memory loads pages about them. */
  folders(t: WorkspaceThread): string[] {
    return [...this.grantsFor(t).map((g) => g.path), ...this.machinesFor(t).filter((m) => m.root).map((m) => `${m.name}:${m.root}`)];
  }

  /**
   * The machines the thread may use now: granted by it and every ancestor,
   * and of its pool, whatever an older row says.
   */
  machinesFor(t: WorkspaceThread): ThreadMachine[] {
    const s = this.settings(t.userId);
    return s.effective(t.threadId).machines.map((name) => s.machine(name))
      .filter((m): m is MachineConfig => !!m && m.pool === t.pool).map((m) => ({ name: m.name, kind: m.kind, limit: m.limit, root: m.root, ...(m.asUser ? { asUser: true } : {}) }));
  }

  /** The mode a call runs in: the thread's, or on a machine the stricter of it and the machine's limit, read now. */
  callMode(t: WorkspaceThread, machine?: string): PermissionMode {
    const mode = this.settings(t.userId).effective(t.threadId).mode;
    if (!machine) return mode;
    const m = this.machinesFor(t).find((x) => x.name === machine);
    if (!m) throw new Error(`${machine} isn't one of this thread's machines`);
    return stricterMode(mode, m.limit);
  }

  /**
   * Where the thread's clones are on the host: its own folder's repos/, in
   * the home workspace, so a child thread that shares its project's folder
   * still has clones of its own (a subagent works in its parent's). The
   * sweep removes it with the thread.
   */
  reposDir(t: WorkspaceThread): string {
    const home = this.homeDir(t.userId);
    if (!isMounted(home)) throw new Locked("the home workspace is not mounted");
    const dir = join(home, "threads", encodeURIComponent(t.reposOf ?? t.threadId), "repos");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Where it is mounted, in the folder the thread works in (its project's, for a project's thread).
    mkdirSync(join(this.threadDir(t), "repos"), { recursive: true, mode: 0o700 });
    return dir;
  }

  /**
   * Codex's home for ChatGPT Images (docs/models.md, "Image canvases"): its
   * sign-in and anything it writes, `codex/` in the user's encrypted home
   * workspace. Throws while that isn't mounted.
   */
  codexDir(userId: string): string {
    const home = this.homeDir(userId);
    if (!isMounted(home)) throw new Locked("the home workspace is not mounted");
    const dir = join(home, "codex");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  /**
   * Where Codex runs (docs/models.md, "Image canvases"): a sandbox of its own
   * holding only `codexDir`, at /workspace, and the internet, never the
   * machine's services or another folder. Throws while the home isn't
   * mounted, and refuses to start while networked sandboxes are refused.
   */
  codexBox(userId: string): CodexBox {
    const home = this.codexDir(userId);
    const spec = codexSandbox(home, { ...this.door(), bwrap: this.opts.bwrap, pasta: this.opts.pasta });
    return {
      home, inner: WORKDIR, installed: sandboxHas("codex"),
      start: async (args, cwd) => {
        if (this.networkRefused) throw new Error(`Codex needs the network: ${this.networkRefused}`);
        return new Sandbox({ ...spec, ...this.cg() }).start(["env", `CODEX_HOME=${WORKDIR}`, "codex", ...args], cwd);
      },
    };
  }

  /**
   * The user's Claude plan's folders (docs/models.md, "Claude on the user's
   * plan"): `claude-plan/` in their encrypted home workspace, which no
   * thread's sandbox mounts. Claude Code's sign-in and transcripts are in
   * `config`, the pointers from the agent's threads to its sessions in `sessions`;
   * it runs in the empty `work` and writes temporary files in `tmp`. Throws
   * while the home isn't mounted.
   */
  claudePlanDirs(userId: string): ClaudePlanDirs {
    const home = this.homeDir(userId);
    if (!isMounted(home)) throw new Locked("the home workspace is not mounted");
    const root = join(home, "claude-plan");
    const dirs = { config: join(root, "config"), sessions: join(root, "sessions"), work: join(root, "work"), tmp: join(root, "tmp") };
    for (const dir of [root, ...Object.values(dirs)]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dirs;
  }

  /**
   * Where the thread's browser keeps its profile on the host (cookies, so a
   * login lasts): in the home workspace, under browser/ and never in a
   * thread's folder, mounted only into the browser's own run. Forgetting the
   * thread removes it (`forgetFiles`), and the sweep takes one left behind.
   */
  browserDir(t: WorkspaceThread): string {
    const home = this.homeDir(t.userId);
    if (!isMounted(home)) throw new Locked("the home workspace is not mounted");
    const dir = join(home, "browser", encodeURIComponent(t.threadId));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  /**
   * The pool's Nix store on the host (docs/workspace.md, "Nix"): in the home
   * workspace, under nix/<pool>, mounted at /nix in every run of the pool's
   * threads, so a build lasts between commands and threads. Each pool has its
   * own, since a flake's build copies its source into the store.
   */
  nixDir(userId: string, pool: Pool): string {
    const home = this.homeDir(userId);
    if (!isMounted(home)) throw new Locked("the home workspace is not mounted");
    const dir = join(home, "nix", pool);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  /**
   * The pool's download cache on the host (docs/workspace.md, "Dependencies"):
   * in the home workspace, under cache/<pool>, beside nix/<pool>, mounted in
   * every run of the pool's threads that may install. Each pool has its own.
   */
  cacheDir(userId: string, pool: Pool): string {
    const home = this.homeDir(userId);
    if (!isMounted(home)) throw new Locked("the home workspace is not mounted");
    const dir = join(home, "cache", pool);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  /**
   * Removes what installs put in a thread's clones and its HOME, once its work
   * has ended (docs/workspace.md, "Dependencies"): CLEAN_SCRIPT, in a sandbox
   * with no network that mounts only the thread's own folder (or only its
   * repos/, when it works in its parent's folder, whose caches aren't its
   * own). Undefined when it was skipped: a background command of the thread
   * is running. Returns how many folders went; throws with the reason (never
   * a path) when the run failed.
   */
  removePackages(t: WorkspaceThread): Promise<number | undefined> {
    const key = `${t.userId}/${t.threadId}`;
    const active = this.packageCleanup.get(key);
    if (active) return active;
    if (this.jobs.list(t).some((j) => j.state === "running")) return Promise.resolve(undefined);
    const home = this.homeDir(t.userId);
    if (!isMounted(home)) return Promise.reject(new Locked("the home workspace is not mounted"));
    const name = encodeURIComponent(t.threadId);
    if (!name || name === "." || name === "..") return Promise.resolve(0);
    const own = join(home, "threads", name);
    const repos = join(own, "repos");
    const ownHome = this.settings(t.userId).folderThread(t.threadId) === t.threadId;
    const installed = (() => { try { return readdirSync(repos).some((r) => existsSync(join(repos, r, ".git", "lyrica-setup"))); } catch { return false; } })();
    if (!installed && !(ownHome && HOME_CACHES.some((c) => existsSync(join(own, c))))) return Promise.resolve(0);
    const job = (async () => {
      const box = new Sandbox({ workdir: ownHome ? own : repos, grants: [], network: { internet: false, services: false, hosts: [] }, ...this.cg(), bwrap: this.opts.bwrap });
      const out = await box.run(["sh", "-c", CLEAN_SCRIPT, "sh", ownHome ? `${WORKDIR}/repos` : WORKDIR, ownHome ? WORKDIR : ""], { timeoutMs: 30 * 60_000 });
      if (out.code !== 0) throw new Error(cleanupReason(out.code, out.stderr.toString()));
      return Number(/^lyrica-clean (\d+)$/m.exec(out.stdout.toString())?.[1] ?? 0);
    })().finally(() => this.packageCleanup.delete(key));
    this.packageCleanup.set(key, job);
    return job;
  }

  /**
   * Empties the pool's download cache when it holds more than CACHE_LIMIT_KIB,
   * in a sandbox with no network, when no run uses it as it starts (a run
   * that starts meanwhile may lose entries, which npm or uv download again). Returns whether it
   * did; throws with the reason when the run failed.
   */
  async trimCache(userId: string, pool: Pool): Promise<boolean> {
    const home = this.homeDir(userId);
    const dir = join(home, "cache", pool);
    if (!isMounted(home) || !existsSync(dir) || liveRuns(dir) > 0) return false;
    const box = new Sandbox({ grants: [], network: { internet: false, services: false, hosts: [] }, cache: dir, ...this.cg(), bwrap: this.opts.bwrap });
    const out = await box.run(["sh", "-c", TRIM_SCRIPT, "sh", CACHE_DIR, String(CACHE_LIMIT_KIB)], { timeoutMs: 30 * 60_000 });
    if (out.code !== 0) throw new Error(cleanupReason(out.code, out.stderr.toString()));
    return /^lyrica-cache emptied$/m.test(out.stdout.toString());
  }

  /**
   * Collects the garbage of the pool's Nix store (docs/workspace.md, "Nix"),
   * with `nix-collect-garbage` in a sandbox with no network and no thread's
   * folder, while no run uses the store, and only when the home has less
   * free space than NIX_MIN_FREE or the store's last run is `idleMs` old and
   * came after the last collection. A run that starts meanwhile ends it
   * (collectStore). Returns whether it collected; throws with the reason when
   * the run failed.
   */
  async collectNix(userId: string, pool: Pool, idleMs: number, now = new Date()): Promise<boolean> {
    const tools = sandboxNix();
    const home = this.homeDir(userId);
    const dir = join(home, "nix", pool);
    if (!tools || !isMounted(home) || !existsSync(dir) || liveRuns(dir) > 0) return false;
    const time = (f: string) => { try { return statSync(f).mtimeMs; } catch { return undefined; } };
    const used = time(usedMark(dir));
    // A store from before the mark existed counts as used now, so it waits its idle days.
    if (used === undefined) { writeFileSync(usedMark(dir), ""); }
    const { bavail, bsize } = statfsSync(home);
    const low = bavail * bsize < NIX_MIN_FREE;
    const collected = time(`${dir}.collected`) ?? 0;
    const idle = used !== undefined && now.getTime() - used >= idleMs && collected < used;
    if (!low && !idle) return false;
    const box = new Sandbox({ grants: [], network: { internet: false, services: false, hosts: [] }, nix: { dir, tools, collecting: true }, ...this.cg(), bwrap: this.opts.bwrap });
    const whole = await collectStore(dir, async (signal) => {
      const out = await box.run(["nix-collect-garbage"], { timeoutMs: 60 * 60_000, signal });
      if (out.code !== 0) throw new Error(cleanupReason(out.code, out.stderr.toString()));
    });
    if (!whole) return false;
    // Marked after the run's own use mark, so an idle store isn't collected again until a thread uses it.
    const done = new Date();
    try { utimesSync(`${dir}.collected`, done, done); } catch { writeFileSync(`${dir}.collected`, ""); }
    return true;
  }

  /** The thread's browser for the `browse` tool, started in its sandbox at the first call that needs it (DESIGN.md, "The `browse` tool"). */
  browser(t: WorkspaceThread): Browser {
    const k = `${t.userId}/${t.pool}/${t.threadId}`;
    let b = this.browsers.get(k);
    if (!b) this.browsers.set(k, b = new Browser(() => this.startBrowser(t), undefined, undefined, (file, name) => this.saveDownload(t, file, name), (path) => this.stageAttachment(t, path), () => this.browserPlace(t)));
    return b;
  }

  /** What the thread's browser reaches when it starts: a running one keeps that, so a change closes it (`Browser.follow`). */
  private browserPlace(t: WorkspaceThread): string {
    const { pageReader: _, ...network } = this.network(t);
    const { exclude, front, frontHosts, mullvad } = this.door();
    return JSON.stringify([network, exclude, front, frontHosts, !!mullvad]);
  }

  /** The user's network settings changed: every open browser that has another network than its thread now does closes at once, since a page's own scripts go on without any call. */
  followNetwork(userId: string): void {
    for (const [key, b] of this.browsers) if (key.startsWith(`${userId}/`)) void b.follow().catch((err: Error) => this.opts.log?.(`closing a browser after a network change failed: ${err.message}`));
  }

  /**
   * The sandbox commands running now, in the background or in a turn, that go on reaching what `change` to the user's
   * settings takes from their thread, and what that is. A command's network is fixed when it starts. `change` isn't kept.
   */
  runningBeyond(userId: string, pool: Pool, change: () => void): { access: NetworkAccess[]; commands: RunningCommand[] } {
    const running = [
      ...this.jobs.networked(userId, pool),
      ...[...this.calls.values()].flatMap((c) => (c.network && c.thread.userId === userId && c.thread.pool === pool ? [{ thread: c.thread, job: c.info, network: c.network }] : [])),
    ];
    if (!running.length) return { access: [], commands: [] };
    const networks = this.settings(userId).networksAfter([...new Set(running.map((r) => r.thread.threadId))], pool, change);
    const access = new Set<NetworkAccess>();
    const commands: RunningCommand[] = [];
    for (const { thread, job, network } of running) {
      const { before, after } = networks.get(thread.threadId)!;
      const lost = lostAccess(sharedNetwork(network, before), after);
      if (!lost.length) continue;
      for (const a of lost) access.add(a);
      commands.push({ threadId: thread.threadId, id: job.id, ...(job.name && job.name !== jobName(undefined, job.command) ? { name: job.name } : {}), command: job.command, startedAt: job.startedAt });
    }
    return { access: NETWORK_ACCESS.filter((a) => access.has(a)), commands: commands.sort((a, b) => a.startedAt.localeCompare(b.startedAt)) };
  }

  /** Stops commands `runningBeyond` found; the agent is told `reason`, in the job's notice or the call's result. */
  stopRunning(userId: string, pool: Pool, commands: RunningCommand[], reason: string): void {
    for (const { threadId, id } of commands) {
      const call = this.calls.get(`${userId}/${pool}/${threadId}/${id}`);
      if (call) call.controller.abort(new Error(reason));
      else void this.jobs.stop({ userId, pool, threadId }, id, reason);
    }
  }

  /**
   * Starts the thread's browser driver in a sandbox with the thread's
   * network (its switches and allowed hosts, as the agent's bash has them) and
   * the profile, and nothing else of the thread's: no folders, grants or
   * credentials, so a page has no file or token to reach. It holds one of
   * the thread's background-command slots while it runs, so Lock, a
   * forgotten thread and `jobs stop` end it.
   */
  private async startBrowser(t: WorkspaceThread): Promise<BrowserProcess> {
    const box = new Sandbox({ grants: [], network: this.network(t), browserDir: this.browserDir(t), ...this.door(), ...this.cg(t), bwrap: this.opts.bwrap, pasta: this.opts.pasta });
    let child: BrowserProcess | undefined;
    const slot = this.jobs.hold(t, "browser", () => child?.kill("SIGKILL"), "browser");
    try {
      child = await box.start(browseArgv(), "/");
    } catch (err) {
      slot.release();
      throw err;
    }
    child.on("close", () => slot.release());
    return child;
  }

  /** The thread's repositories now: granted by it and every ancestor, of an account of its pool. */
  repositoriesFor(t: WorkspaceThread): ThreadGitRepository[] {
    const s = this.settings(t.userId);
    const net = this.network(t);
    return s.effective(t.threadId).repositories.flatMap((r) => {
      const a = s.gitAccount(r.account);
      if (!a || a.pool !== t.pool) return [];
      const refused = this.gitRefused.has(`${t.userId}/${a.name}`) || (a.pool === "private" && a.kind === "github");
      return [{ ...r, kind: a.kind, host: a.host, path: `${WORKDIR}/repos/${repositoryDir(r.name)}`, reachable: !refused && reachesHost(net, a.host) }];
    });
  }

  /**
   * Where the thread's code lives, for the changes view: its own worktrees (a project thread's, or an ancestor's
   * that it works in), its cloned repositories, and the writable granted folders no worktree replaces. A grant is
   * named by its folder; whether it is a git repository is found out when it is read.
   */
  checkouts(t: WorkspaceThread): { name: string; path: string; kind: "worktree" | "clone" | "grant" }[] {
    const s = this.settings(t.userId);
    const trees = s.threadWork(s.folderThread(t.threadId))?.worktrees ?? [];
    const grants = this.grantsFor(t).filter((g) => g.writable && !trees.some((w) => w.repo === g.path));
    return [
      ...trees.map((w) => ({ name: posix.basename(w.repo), path: w.path, kind: "worktree" as const })),
      ...this.repositoriesFor(t).map((r) => ({ name: r.name, path: r.path, kind: "clone" as const })),
      ...grants.map((g) => ({ name: posix.basename(g.path), path: g.path, kind: "grant" as const })),
    ];
  }

  private workdirAlias(t: WorkspaceThread): string | undefined {
    const settings = this.settings(t.userId);
    const id = settings.folderThread(t.threadId);
    return settings.threadWork(id) ? `${FAMILY_ROOT}/${encodeURIComponent(id)}` : undefined;
  }

  /** Serialize cleanup with reopening, so a new turn cannot lose its checkout to an earlier resolve. */
  removeThreadWorktrees(t: WorkspaceThread, force = false): Promise<string> {
    const key = `${t.userId}/${t.threadId}`;
    const active = this.worktreeCleanup.get(key);
    if (active && !force) return active;
    const ws = this.settings(t.userId);
    const work = ws.threadWork(t.threadId);
    if (!work?.worktrees.length || (work.cleaned && !force)) return active ?? Promise.resolve("");
    const job = (async () => {
      await active;
      const { note, worktrees } = await removeWorktrees(this.targetFor(t), work.worktrees, force);
      // The branch it ended on is the one a reopened thread gets back.
      ws.setThreadWork(t.threadId, { ...work, worktrees, cleaned: true });
      return note;
    })().finally(() => this.worktreeCleanup.delete(key));
    this.worktreeCleanup.set(key, job);
    return job;
  }

  /** Each checkout a project thread works in (its worktrees, or the base checkout it holds) with work no remote has, and what. */
  async unsavedWork(t: WorkspaceThread): Promise<string[]> {
    const ws = this.settings(t.userId);
    const work = ws.threadWork(t.threadId);
    if (!work) return [];
    const paths = work.base ? ws.effective(t.threadId).grants.filter((g) => g.writable).map((g) => g.path) : work.cleaned ? [] : work.worktrees.map((w) => w.path);
    if (!paths.length) return [];
    const target = this.targetFor(t);
    const out: string[] = [];
    for (const p of paths) {
      const u = await unsaved(target, p).catch(() => undefined);
      if (u) out.push(`${p}: ${u}`);
    }
    return out;
  }

  /** Reopening a resolved part restores its checkout on the saved branch before tools run. */
  async prepareWorktrees(t: WorkspaceThread): Promise<void> {
    await this.worktreeCleanup.get(`${t.userId}/${t.threadId}`);
    const ws = this.settings(t.userId);
    const work = ws.threadWork(t.threadId);
    if (!work?.cleaned || !work.worktrees.length) return;
    const grants = ws.effective(t.threadId).grants;
    const target = this.targetFor(t);
    for (const w of work.worktrees) {
      if (!grants.some((g) => g.path === `${w.repo}/.git` && g.writable)) continue;
      const made = await makeWorktrees(target, [{ path: w.repo, writable: true }], t.threadId, 1, undefined,
        { branch: w.branch, directory: w.path.slice(0, w.path.lastIndexOf("/")), reuse: true });
      if (typeof made === "string") throw new Error(made);
    }
    ws.setThreadWork(t.threadId, { ...work, cleaned: false });
  }

  /** Where a call runs: the sandbox, or one of the thread's machines. `fetching` is the daemon's own clone run, which may write repos/. */
  targetFor(t: WorkspaceThread, machine?: string, fetching = false): ExecutionTarget {
    const s = this.settings(t.userId);
    if (machine) {
      const m = this.machinesFor(t).find((x) => x.name === machine);
      if (!m) throw new Error(`${machine} isn't one of this thread's machines`);
      if (m.kind === "proxmox") throw new Error(`${machine} is a Proxmox machine, reached only with the proxmox tool`);
      return this.ssh(t.userId, machine);
    }
    const credentials = this.credentialsFor(t);
    const shared = this.sharedDir(t);
    // A project chat's runs change nothing, so they have no store to write.
    const nix = t.coordinates ? undefined : sandboxNix();
    // The download cache goes where installs may run: a thread's runs, and the clone run, a project chat's included.
    const cache = !t.coordinates || fetching ? this.cacheDir(t.userId, t.pool) : undefined;
    return new Sandbox({
      workdir: this.threadDir(t),
      workdirAlias: this.workdirAlias(t),
      shared,
      ...shared && !t.coordinates ? { sharedOwn: this.sharedOwn(t, shared) } : {},
      family: this.familyFolders(t),
      tmp: this.tmpDir(t),
      grants: ownGrants(t, s.effective(t.threadId).grants),
      network: this.network(t),
      repos: this.reposDir(t),
      reposReadOnly: !fetching && (t.reposReadOnly || t.coordinates),
      readOnly: t.coordinates,
      credentials,
      held: (repo, host) => this.heldNow(t, repo, host),
      ...nix ? { nix: { dir: this.nixDir(t.userId, t.pool), tools: nix } } : {},
      ...cache ? { cache } : {},
      onPullCreate: this.opts.onPullCreate && ((pr) => this.opts.onPullCreate!(t, pr)),
      ...this.door(),
      check: (g) => checkGrant(s.allowed(), t.pool, g),
      ...this.cg(t),
      bwrap: this.opts.bwrap,
      pasta: this.opts.pasta,
    });
  }

  /**
   * Where page preview runs a page's code (page.ts): the thread's folders and clones, all read-only, with no network
   * and no credentials or relay, whatever the thread's own sandbox has. A page's requests are failed as well, but that
   * only reports them: this sandbox is what keeps its code from reaching anything.
   */
  previewTargetFor(t: WorkspaceThread): ExecutionTarget {
    const s = this.settings(t.userId);
    return new Sandbox({
      workdir: this.threadDir(t),
      workdirAlias: this.workdirAlias(t),
      shared: this.sharedDir(t),
      grants: ownGrants(t, s.effective(t.threadId).grants).map((g) => ({ ...g, writable: false })),
      network: { internet: false, services: false, hosts: [] },
      repos: this.reposDir(t),
      reposReadOnly: true,
      readOnly: true,
      check: (g) => checkGrant(s.allowed(), t.pool, g),
      ...this.cg(t),
      bwrap: this.opts.bwrap,
    });
  }

  /**
   * The credentials the thread's sandbox runs may use, for their relay
   * (relay.ts), which keeps them in this process: the token of each
   * repository the thread has, of an account of its pool, whose host its
   * network reaches (a private account whose host has left the operator's network
   * gives nothing until the user confirms). Anywhere else none.
   */
  credentialsFor(t: WorkspaceThread): Credentials {
    const s = this.settings(t.userId);
    const forge = this.repositoriesFor(t).filter((r) => r.reachable).map((r) => ({ name: r.name, account: s.gitAccount(r.account)!, ...(r.readOnly ? { readOnly: true } : {}) }));
    // The agent's commits carry the first repository's account, so a fresh clone can commit without picking a name.
    const a = forge[0]?.account;
    return {
      forge,
      ...a ? { identity: { name: a.account, email: this.gitEmails.get(this.gitEmailKey(t.userId, a)) ?? noReplyEmail(a) } } : {},
      ...this.opts.upstreams ? { upstreams: this.opts.upstreams } : {},
    };
  }

  /**
   * What the thread holds of a repository now, for a run that started with it: nothing once the repository or its
   * account is taken away. The run's network is its own, so a switch turned off meanwhile doesn't count here.
   */
  private heldNow(t: WorkspaceThread, repo: string, host: string): { token: string; readOnly?: boolean } | undefined {
    const s = this.settings(t.userId);
    const r = this.repositoriesFor(t).find((x) => x.name === repo && x.host === host);
    if (!r || this.gitRefused.has(`${t.userId}/${r.account}`)) return undefined;
    return { token: s.gitAccount(r.account)!.token, ...r.readOnly ? { readOnly: true } : {} };
  }

  /**
   * Clones each of the thread's repositories into its repos/ (or fetches it,
   * once cloned), in the thread's sandbox with that run's credentials, and
   * records how each account did. A private account's host is checked first:
   * one that has left the operator's network gets no token until the user confirms. Returns
   * what failed, one plain line each; nothing failing returns none.
   */
  async cloneFor(t: WorkspaceThread): Promise<string[]> {
    const s = this.settings(t.userId);
    // A package removal for the thread finishes before this turn uses or installs its clones.
    await this.packageCleanup.get(`${t.userId}/${t.threadId}`)?.catch(() => undefined);
    const wanted = s.effective(t.threadId).repositories;
    if (!wanted.length) return [];
    const problems: string[] = [];
    for (const name of new Set(wanted.map((r) => r.account))) {
      const a = s.gitAccount(name);
      if (!a || a.pool !== t.pool) continue;
      const refused = await this.checkGitHost(t.userId, a).then(() => undefined, (err: Error) => err.message);
      if (refused) problems.push(refused);
      else await this.learnGitEmail(t.userId, a);
    }
    // The daemon fetches even a project chat's clones, which are read-only to the chat itself.
    const box = this.targetFor(t, undefined, true) as Sandbox;
    for (const r of this.repositoriesFor(t)) {
      const a = s.gitAccount(r.account)!;
      if (!r.reachable) {
        if (!this.gitRefused.has(`${t.userId}/${a.name}`)) problems.push(`${r.name}: this thread can't reach ${a.host}; allow it in the thread's hosts (or turn the internet on) to use it.`);
        continue;
      }
      let out: { code: number | null; stderr: Buffer };
      const key = `${this.reposDir(t)}\0${r.name}`;
      const run = (this.cloning.get(key) ?? Promise.resolve()).catch(() => {})
        .then(() => box.run(["sh", "-c", CLONE_SCRIPT, "sh", r.path, repositoryUrl(a.host, r.name)], { timeoutMs: 10 * 60_000 }));
      this.cloning.set(key, run);
      try {
        out = await run;
      } catch (err) {
        problems.push(`${r.name}: ${(err as Error).message}`);
        continue;
      } finally {
        if (this.cloning.get(key) === run) this.cloning.delete(key);
      }
      const err = out.stderr.toString();
      const state = out.code === 0 ? "signedIn" : gitFailure(err);
      if (state) s.gitAccountState(a.name, state);
      if (out.code !== 0) problems.push(`${r.name} couldn't be ${/fetch/.test(err) ? "fetched" : "cloned"}: ${gitWhy(a.host, err)}`);
      else {
        const problem = await this.setupClone(t, box, r.name, r.path);
        if (problem) problems.push(problem);
      }
    }
    return problems;
  }

  /**
   * Installs a clone's dependencies, with the project's setup command or what
   * its lockfile names, when the clone hasn't got them for its lockfile yet
   * (setup.ts). A failure is a line for the agent's prompt; the same failure isn't
   * tried again for an hour, unless the command or a lockfile changes.
   */
  private async setupClone(t: WorkspaceThread, box: Sandbox, repo: string, path: string): Promise<string | undefined> {
    const command = t.project ? this.settings(t.userId).setup(t.pool, t.project) ?? "" : "";
    const id = `${this.reposDir(t)}\0${repo}`;
    const before = this.setupFailed.before(id);
    if ("problem" in before) return before.problem;
    const mask = (text: string) => maskSecrets(Buffer.from(text), box.secrets()).toString();
    let out: { code: number | null; stderr: Buffer };
    try {
      out = await box.run(["sh", "-c", SETUP_SCRIPT, "sh", path, command, before.skip], { timeoutMs: SETUP_TIMEOUT_MS });
    } catch (err) {
      const timedOut = (err as Error).message.startsWith("timeout:");
      const problem = `${repo}: dependencies didn't install: ${timedOut ? `took more than ${SETUP_TIMEOUT_MS / 60_000} minutes and was stopped` : mask((err as Error).message)}.`;
      return timedOut ? this.setupFailed.after(id, { kind: "timeout", problem }) : problem;
    }
    return this.setupFailed.after(id, setupOutcome(repo, { code: out.code, stderr: out.stderr.toString() }, mask));
  }

  /** The agent adds a repository to the thread, once the user approved it: checked like any change to the thread's settings. */
  addRepository(t: WorkspaceThread, r: ThreadRepository): ThreadRepository[] {
    const s = this.settings(t.userId);
    const now = s.thread(t.threadId).repositories;
    return s.setThread(t.threadId, t.pool, { repositories: [...now, { name: repositoryName(r.name), account: r.account }] }).repositories;
  }

  private gitEmailKey(userId: string, a: Pick<GitAccountConfig, "name" | "host" | "account">): string {
    return `${userId}/${a.name}/${a.host}/${a.account}`;
  }

  /** Asks GitHub once for the account's numeric id, which its no-reply address needs; a failure keeps the address without it. */
  private async learnGitEmail(userId: string, a: GitAccountConfig): Promise<void> {
    const key = this.gitEmailKey(userId, a);
    if (a.kind !== "github" || this.gitEmails.has(key)) return;
    try {
      const me = await this.forgeApi(a, "/user") as { id?: unknown };
      this.gitEmails.set(key, noReplyEmail(a, me));
    } catch {
      // The guessed address still lets the agent commit.
    }
  }

  /**
   * Checks a Git account's host before it is used. A private account whose
   * host has newly left the operator's network is refused until the user confirms, so a DNS
   * change can't get past the warning; a general one only records it. The
   * refusal is the account's state, which is where Settings offers Use anyway.
   */
  private async checkGitHost(userId: string, a: GitAccountConfig): Promise<void> {
    const s = this.settings(userId);
    const key = `${userId}/${a.name}`;
    let outside: boolean;
    try {
      outside = (await resolveHost(parseHost(a.host).host)).outside;
    } catch {
      s.gitAccountState(a.name, "unreachable");
      return;
    }
    if (outside && a.pool === "private" && !a.offNetwork) {
      this.gitRefused.add(key);
      s.gitAccountState(a.name, "offNetwork");
      throw new Error(`${a.host} now resolves outside your network, so ${a.name}'s token isn't used; confirm it in Settings → Git accounts to use it again.`);
    }
    this.gitRefused.delete(key);
    if (outside !== a.offNetwork) s.setGitOffNetwork(a.name, outside);
    if (a.state?.kind === "offNetwork") s.gitAccountState(a.name, null);
  }

  /** The HTTPS client for Git hosts: `forgeApi` and the CI-watch poller both use it. Tests pass their own. */
  forgeFetch(): typeof fetch { return this.opts.forgeFetch ?? fetch; }

  /** One account's forge API base URL and Authorization header, shared by `forgeApi` and the poller. */
  forgeBase(a: Pick<GitAccountConfig, "kind" | "host" | "token">): { base: string; authorization: string } {
    const base = a.kind === "github" ? (a.host === "github.com" ? "https://api.github.com" : `https://${a.host}/api/v3`) : `https://${a.host}/api/v1`;
    return { base, authorization: a.kind === "github" ? `Bearer ${a.token}` : `token ${a.token}` };
  }

  /** Whether a Git account's host resolves entirely into the operator's own network now; webhooks are offered only then (DESIGN.md, "CI wakes"). */
  async forgeHostPrivate(a: Pick<GitAccountConfig, "host">): Promise<boolean> {
    try {
      const { outside } = await resolveHost(parseHost(a.host).host);
      return !outside;
    } catch {
      return false;
    }
  }

  /** Whether the CI-watch poller may use an account's token now: the same gate a run's relay goes through. */
  async forgeAccountUsable(userId: string, name: string): Promise<boolean> {
    const a = this.settings(userId).gitAccount(name);
    if (!a || this.gitRefused.has(`${userId}/${name}`)) return false;
    try {
      await this.checkGitHost(userId, a);
    } catch {
      return false;
    }
    return !this.gitRefused.has(`${userId}/${name}`);
  }

  /** One call to a Git host's API with an account's token: GitHub's REST API, or Gitea's (which Forgejo shares). */
  private async forgeApi(a: Pick<GitAccountConfig, "kind" | "host" | "token">, path: string): Promise<unknown> {
    const { base, authorization } = this.forgeBase(a);
    let res: Response;
    try {
      res = await this.forgeFetch()(`${base}${path}`, {
        headers: { Accept: "application/json", "User-Agent": "lyrica", Authorization: authorization },
        signal: AbortSignal.timeout(15_000), redirect: "error",
      });
    } catch (err) {
      throw new GitAccountProblem("unreachable", whyUnreachable(a.host, err));
    }
    if (res.status === 401 || res.status === 403) throw new GitAccountProblem("rejected", `${a.host} rejected the token`);
    if (!res.ok) throw new GitAccountProblem("unreachable", `${a.host} answered ${res.status}`);
    return res.json();
  }

  /**
   * Checks a token against its host before anything is saved: GitHub's and
   * Gitea's (Forgejo's) user endpoint, which must name the account; for
   * Other, only that the host answers HTTPS. Throws GitAccountProblem.
   */
  async probeGitAccount(a: Pick<GitAccountConfig, "kind" | "host" | "account" | "token">): Promise<void> {
    const host = gitHost(a.host);
    if (a.kind === "other") {
      try {
        await this.forgeFetch()(`https://${host}/`, { method: "HEAD", signal: AbortSignal.timeout(15_000), redirect: "manual" });
      } catch (err) {
        throw new GitAccountProblem("unreachable", whyUnreachable(host, err));
      }
      return;
    }
    const me = await this.forgeApi({ ...a, host }, "/user") as { login?: string };
    if (String(me.login ?? "").toLowerCase() !== a.account.trim().toLowerCase()) {
      throw new GitAccountProblem("rejected", `that token is ${me.login ? `${me.login}'s` : "no account's"}, not ${a.account}'s`);
    }
  }

  /**
   * Saves a Git account once its token works. A private account's host must
   * resolve on the operator's own network, or `offNetworkConfirmed` (the Add anyway
   * dialog); a GitHub account is general only.
   */
  async addGitAccount(userId: string, input: Omit<GitAccountConfig, "offNetwork" | "state" | "webhookSecret"> & { offNetworkConfirmed?: boolean }): Promise<GitAccountConfig> {
    const s = this.settings(userId);
    if (s.gitAccount(input.name)) throw new Error(`Git account ${input.name} already exists`);
    if (input.kind === "github" && input.pool === "private") throw new Error("a GitHub account is general. Private threads use only self-hosted accounts on your own network.");
    const host = gitHost(input.host);
    const { outside } = await resolveHost(parseHost(host).host);
    if (outside && input.pool === "private" && !input.offNetworkConfirmed) throw new Error(`${host} resolves outside your network; confirm adding it anyway`);
    await this.probeGitAccount({ ...input, host });
    const { offNetworkConfirmed: _, ...a } = input;
    return s.addGitAccount({ ...a, host, offNetwork: outside }, "signedIn");
  }

  /** Changes a Git account's name, host, account or pool; a private one moved to a host off the operator's network needs `offNetworkConfirmed`. */
  async updateGitAccount(userId: string, name: string, change: Partial<Pick<GitAccountConfig, "name" | "host" | "account" | "pool">> & { offNetworkConfirmed?: boolean }): Promise<GitAccountConfig> {
    const s = this.settings(userId);
    const before = s.gitAccount(name);
    if (!before) throw new Error(`no Git account ${name}`);
    const { offNetworkConfirmed, ...rest } = change;
    const host = rest.host === undefined ? before.host : gitHost(rest.host);
    const pool = rest.pool ?? before.pool;
    let outside = before.offNetwork;
    if (host !== before.host || pool !== before.pool) {
      outside = (await resolveHost(parseHost(host).host)).outside;
      if (outside && pool === "private" && !offNetworkConfirmed) throw new Error(`${host} resolves outside your network; confirm it anyway`);
    }
    const a = s.updateGitAccount(name, rest);
    if (a.name !== name) this.opts.onGitRename?.(userId, name, a.name);
    s.setGitOffNetwork(a.name, outside);
    this.gitRefused.delete(`${userId}/${name}`);
    return s.gitAccount(a.name)!;
  }

  /** Replace token: the new one is checked against the host before it replaces the old, and the host against the operator's network before that. */
  async setGitToken(userId: string, name: string, token: string): Promise<GitAccountConfig> {
    const s = this.settings(userId);
    const a = s.gitAccount(name);
    if (!a) throw new Error(`no Git account ${name}`);
    await this.checkGitHost(userId, a);
    await this.probeGitAccount({ ...a, token });
    return s.setGitToken(name, token, "signedIn");
  }

  confirmGitOffNetwork(userId: string, name: string): GitAccountConfig {
    this.gitRefused.delete(`${userId}/${name}`);
    return this.settings(userId).confirmGitOffNetwork(name);
  }

  removeGitAccount(userId: string, name: string): void {
    this.settings(userId).removeGitAccount(name);
    this.gitRefused.delete(`${userId}/${name}`);
  }

  /**
   * The repositories a Git account can see, matching `q`, for Add
   * repository: from its forge's API. Other has none to list; the person
   * pastes a URL. Records the account's state. The host is checked first,
   * as before a clone, since the question carries the account's token.
   */
  async listRepositories(userId: string, name: string, q = ""): Promise<GitRepositoryInfo[]> {
    const s = this.settings(userId);
    const a = s.gitAccount(name);
    if (!a) throw new Error(`no Git account ${name}`);
    if (a.kind === "other") return [];
    await this.checkGitHost(userId, a);
    let names: string[];
    try {
      const path = a.kind === "github" ? "/user/repos?per_page=100&sort=pushed" : `/repos/search?limit=50&q=${encodeURIComponent(q)}`;
      const body = await this.forgeApi(a, path) as { full_name?: string }[] | { data?: { full_name?: string }[] };
      names = (Array.isArray(body) ? body : body.data ?? []).map((r) => String(r.full_name ?? "")).filter(Boolean);
      s.gitAccountState(a.name, "signedIn");
    } catch (err) {
      if (err instanceof GitAccountProblem) s.gitAccountState(a.name, err.state);
      throw err;
    }
    const want = q.trim().toLowerCase();
    return names.filter((n) => n.toLowerCase().includes(want)).slice(0, 50).map((n) => ({ name: n, account: a.name }));
  }

  /**
   * The MCP servers the thread may use now: granted by it and every
   * ancestor, of its pool, and, if private, with a host that passed the
   * own-network check in this process (`checkMcpServers`). Its session
   * registers exactly these.
   */
  mcpServersFor(t: WorkspaceThread): ThreadMcpServer[] {
    const s = this.settings(t.userId);
    return s.effective(t.threadId).mcpServers.flatMap((name) => {
      const m = s.mcpServer(name);
      if (!m || m.pool !== t.pool) return [];
      if (m.pool === "private" && !m.command.length && !this.mcpChecked.has(`${t.userId}/${m.name}/${m.url}`)) return [];
      return [{ name: m.name, url: m.url, token: m.token, command: m.command, description: m.description }];
    });
  }

  /**
   * Starts one of the thread's local servers in its sandbox (its folders,
   * grants and network, as the agent's bash has them), with the server's own
   * environment under the sandbox's, holding one of the thread's
   * background-command slots while it runs (docs/workspace.md, "MCP servers").
   */
  async startMcpServer(t: WorkspaceThread, name: string): Promise<McpProcess> {
    const m = this.mcpServersFor(t).find((x) => x.name === name);
    const cfg = this.settings(t.userId).mcpServer(name);
    if (!m || !cfg || !cfg.command.length) throw new Error(`${name} isn't one of this thread's local MCP servers`);
    const target = this.targetFor(t);
    if (!(target instanceof Sandbox)) throw new Error("a local MCP server runs only in the sandbox");
    let child: McpProcess | undefined;
    const slot = this.jobs.hold(t, name, () => child?.kill("SIGKILL"));
    try {
      child = await target.start(cfg.command, WORKDIR, cfg.env);
    } catch (err) {
      slot.release();
      throw err;
    }
    // Closed by the session: no notice. Gone on its own: told like a failed job, without its output.
    child.on("close", (code, signal) => (child!.stdin.writableEnded ? slot.release() : slot.died(code === null ? `${signal ?? "killed"}` : `exit ${code}`)));
    return child;
  }

  /** Checks the thread's private servers' hosts, as for a private Git account: what is held back, one plain line each. */
  async checkMcpServers(t: WorkspaceThread): Promise<string[]> {
    const s = this.settings(t.userId);
    const problems: string[] = [];
    for (const name of s.effective(t.threadId).mcpServers) {
      const m = s.mcpServer(name);
      if (!m || m.pool !== t.pool || m.command.length) continue;
      const refused = await this.checkMcpHost(t.userId, m).then(() => undefined, (err: Error) => err.message);
      if (refused) problems.push(refused);
    }
    return problems;
  }

  private async checkMcpHost(userId: string, m: McpServerConfig): Promise<void> {
    const s = this.settings(userId);
    const key = `${userId}/${m.name}/${m.url}`;
    // An earlier check's mark stays while the name is looked up: a connection may be starting on it.
    let outside: boolean;
    try {
      outside = (await resolveHost(parseHost(mcpHost(m.url)).host)).outside;
    } catch {
      // Not resolved: not checked, so a private server stays unused this turn.
      this.mcpChecked.delete(key);
      s.mcpServerState(m.name, "unreachable");
      return;
    }
    if (outside && m.pool === "private" && !m.offNetwork) {
      this.mcpChecked.delete(key);
      // The server's state, which is where Settings offers Use anyway.
      s.mcpServerState(m.name, "offNetwork");
      throw new Error(`${mcpHost(m.url)} now resolves outside your network, so the MCP server ${m.name} isn't used; confirm it in Settings → MCP servers to use it again.`);
    }
    this.mcpChecked.add(key);
    if (outside !== m.offNetwork) s.setMcpOffNetwork(m.name, outside);
    if (m.state?.kind === "offNetwork") s.mcpServerState(m.name, null);
  }

  /**
   * A server's check before anything is saved: `initialize` and `tools/list`
   * must answer. A local server is started in a sandbox of its own: an empty
   * folder, no grants, no network (its keys are for its calls, not its
   * start). Throws McpServerProblem.
   */
  probeMcpServer(input: { url?: string; token?: string; command?: string[]; env?: Record<string, string> }): Promise<McpProbe> {
    if (input.command?.length) {
      const command = input.command;
      const env = input.env ?? {};
      return probeMcpCommand(async () => {
        const dir = mkdtempSync(join(tmpdir(), "lyrica-mcp-"));
        const box = new Sandbox({ workdir: dir, grants: [], network: { internet: false, services: false, hosts: [] }, ...this.door(), ...this.cg(), bwrap: this.opts.bwrap, pasta: this.opts.pasta });
        const child = await box.start(command, WORKDIR, env);
        child.on("close", () => rmSync(dir, { recursive: true, force: true }));
        return child;
      });
    }
    return probeMcp(mcpUrl(input.url ?? ""), input.token?.trim() || undefined, this.opts.forgeFetch);
  }

  /** Whether a server's host resolves outside the operator's network; a private one needs the user's confirmation then. */
  private async mcpOutside(url: string, pool: Pool, confirmed: boolean | undefined): Promise<boolean> {
    const host = mcpHost(url);
    const { outside } = await resolveHost(parseHost(host).host);
    if (outside && pool === "private" && !confirmed) throw new Error(`${host} resolves outside your network; confirm adding it anyway`);
    return outside;
  }

  /**
   * Saves a server once it answers. A private remote server's host must
   * resolve on the operator's own network, or `offNetworkConfirmed` (the Add anyway
   * dialog); a local server has no host to check.
   */
  async addMcpServer(userId: string, input: McpServerInput): Promise<McpServerConfig> {
    const s = this.settings(userId);
    // The name is checked before the server is, so a bad one is the error the user sees.
    s.checkMcpName(input.name);
    const token = input.token?.trim() ?? "";
    const command = input.command ?? [];
    const env = input.env ?? {};
    const limits = { dailyLimit: input.dailyLimit ?? null, minuteLimit: input.minuteLimit ?? null };
    if (command.length) {
      if (String(input.url ?? "").trim()) throw new Error("a server is a URL or a command, not both");
      const probe = await this.probeMcpServer({ command, env });
      return s.addMcpServer({ name: input.name, url: "", token: "", command, env, pool: input.pool, description: probe.description, tools: probe.tools, offNetwork: false, ...limits }, "online");
    }
    const url = mcpUrl(input.url ?? "", input.pool, token);
    const outside = await this.mcpOutside(url, input.pool, input.offNetworkConfirmed);
    const probe = await this.probeMcpServer({ url, token });
    return s.addMcpServer({ name: input.name, url, token, command: [], env: {}, pool: input.pool, description: probe.description, tools: probe.tools, offNetwork: outside, ...limits }, "online");
  }

  /** Changes a server's name, URL, command or pool. A new URL or command is checked again; a private one moved off the operator's network needs `offNetworkConfirmed`. */
  async updateMcpServer(userId: string, name: string, change: { name?: string; url?: string; command?: string[]; pool?: Pool; dailyLimit?: number | null; minuteLimit?: number | null; bypass?: boolean; offNetworkConfirmed?: boolean }): Promise<McpServerConfig> {
    const s = this.settings(userId);
    const before = s.mcpServer(name);
    if (!before) throw new Error(`no MCP server ${name}`);
    if (change.name !== undefined && change.name !== name) s.checkMcpName(change.name, name);
    const pool = change.pool ?? before.pool;
    const command = change.command ?? before.command;
    const limits = { ...(change.dailyLimit !== undefined ? { dailyLimit: change.dailyLimit } : {}), ...(change.minuteLimit !== undefined ? { minuteLimit: change.minuteLimit } : {}), ...(change.bypass !== undefined ? { bypass: change.bypass } : {}) };
    if (command.length) {
      if (String(change.url ?? "").trim()) throw new Error("a server is a URL or a command, not both");
      const changed = JSON.stringify(command) !== JSON.stringify(before.command);
      const probe = changed ? await this.probeMcpServer({ command, env: before.env }) : undefined;
      const m = s.updateMcpServer(name, { ...(change.name !== undefined ? { name: change.name } : {}), url: "", command, pool, ...limits, ...(probe ? { description: probe.description, tools: probe.tools } : {}) });
      if (probe) s.mcpServerState(m.name, "online");
      return s.mcpServer(m.name)!;
    }
    const url = change.url === undefined ? before.url : mcpUrl(change.url, pool, before.token);
    let outside = before.offNetwork;
    let probe: McpProbe | undefined;
    if (url !== before.url || pool !== before.pool) outside = await this.mcpOutside(url, pool, change.offNetworkConfirmed);
    if (url !== before.url) probe = await this.probeMcpServer({ url, token: before.token });
    const m = s.updateMcpServer(name, { ...(change.name !== undefined ? { name: change.name } : {}), url, command: [], pool, ...limits, ...(probe ? { description: probe.description, tools: probe.tools } : {}) });
    s.setMcpOffNetwork(m.name, outside);
    if (probe) s.mcpServerState(m.name, "online");
    return s.mcpServer(m.name)!;
  }

  /** Replace token: the server is checked with the new one before it replaces the old, and its host against the operator's network before that. An empty token sends none. */
  async setMcpToken(userId: string, name: string, token: string): Promise<McpServerConfig> {
    const s = this.settings(userId);
    const m = s.mcpServer(name);
    if (!m) throw new Error(`no MCP server ${name}`);
    if (m.command.length) throw new Error(`${name} is a local server: replace its environment instead`);
    await this.checkMcpHost(userId, m);
    const probe = await this.probeMcpServer({ url: m.url, token });
    s.updateMcpServer(name, { description: probe.description, tools: probe.tools });
    return s.setMcpToken(name, token.trim(), "online");
  }

  /** Replace environment: a local server is started with the new one before it replaces the old. */
  async setMcpEnv(userId: string, name: string, env: Record<string, string>): Promise<McpServerConfig> {
    const s = this.settings(userId);
    const m = s.mcpServer(name);
    if (!m) throw new Error(`no MCP server ${name}`);
    if (!m.command.length) throw new Error(`${name} is a remote server: replace its token instead`);
    const probe = await this.probeMcpServer({ command: m.command, env });
    s.updateMcpServer(name, { description: probe.description, tools: probe.tools });
    return s.setMcpEnv(name, env, "online");
  }

  confirmMcpOffNetwork(userId: string, name: string): McpServerConfig {
    return this.settings(userId).confirmMcpOffNetwork(name);
  }

  removeMcpServer(userId: string, name: string): void {
    this.settings(userId).removeMcpServer(name);
    for (const key of this.mcpChecked) if (key.startsWith(`${userId}/${name}/`)) this.mcpChecked.delete(key);
  }

  private ssh(userId: string, name: string): SshTarget {
    const key = `${userId}/${name}`;
    let target = this.sshTargets.get(key);
    if (!target) {
      const s = this.settings(userId);
      const cfg = s.machine(name);
      if (!cfg) throw new Error(`no machine ${name}`);
      target = new SshTarget(cfg, {
        transport: this.sshTransport,
        address: async () => sshAddress(await this.checkAddress(userId, name)),
        connected: () => { s.usedMachine(name); s.machineState(name, "online"); },
        failed: (keyChanged) => s.machineState(name, keyChanged ? "keyChanged" : "unreachable"),
      });
      this.sshTargets.set(key, target);
    }
    return target;
  }

  /** Stops what runs on a machine and drops its connection, so a changed setting applies to the next call. */
  private disconnect(userId: string, name: string): void {
    void this.sshTargets.get(`${userId}/${name}`)?.close();
    this.sshTargets.delete(`${userId}/${name}`);
  }

  /**
   * Checks a machine's address before each connection and returns the one to
   * connect to. A private machine that has newly gone off network is refused
   * until the user confirms again, so a DNS change can't get past the warning.
   * The refusal is the machine's state, which is where Settings offers Use anyway.
   */
  private async checkAddress(userId: string, name: string): Promise<string[]> {
    const s = this.settings(userId);
    const m = s.machine(name);
    if (!m) throw new Error(`no machine ${name}`);
    let resolved: { addresses: string[]; outside: boolean };
    try {
      resolved = await resolveHost(m.host);
    } catch (err) {
      // A name that no longer resolves can't be reached; the off-network refusal below has its own state.
      try { s.machineState(name, "unreachable"); } catch { /* shown only */ }
      throw err;
    }
    const { addresses, outside } = resolved;
    if (outside && m.pool === "private" && !m.offNetwork) {
      try { s.machineState(name, "offNetwork"); } catch { /* the refusal stands either way */ }
      throw new Error(`${m.host} now resolves outside your network (${addresses.join(", ")}); confirm it in Settings to use it again`);
    }
    if (outside !== m.offNetwork) s.setOffNetwork(name, outside);
    if (m.state?.kind === "offNetwork") s.machineState(name, null);
    return addresses;
  }

  /**
   * The first steps of adding a machine: a key pair kept in memory for it
   * (or the one from an earlier probe), its setup steps, and a test that
   * reads the host key and tries the key. Nothing is saved.
   */
  async probeMachine(userId: string, login: string, input: { kind?: MachineKind; name: string; address: string; draft?: string; asUser?: boolean; nixos?: boolean; user?: string; replace?: boolean }): Promise<MachineProbe> {
    if (input.kind === "proxmox") return this.probeProxmox(input.address, input.asUser ? proxmoxUser(input.user ?? "") : undefined);
    if (input.replace) return this.probeSaved(userId, input.name);
    const now = Date.now();
    for (const [id, d] of this.drafts) if (d.expires < now) this.drafts.delete(id);
    const { username, host, port } = parseMachineAddress(input.address);
    refuseRoot(username);
    let draft = input.draft;
    let pair = draft ? this.drafts.get(draft) : undefined;
    if (!pair || pair.userId !== userId) {
      draft = randomBytes(12).toString("hex");
      pair = { userId, ...generateSshKey(`lyrica:${login}:${input.name}`), expires: 0 };
      this.drafts.set(draft, pair);
    }
    pair.expires = now + DRAFT_MS;
    const keyLine = authorizedKeysLine(pair.publicKey);
    const probe = await this.reach({ draft: draft!, keyLine, ...machineSetup(username, keyLine, input.asUser, input.nixos), ...(input.asUser ? {} : { sudo: machineSudo(username, input.nixos) }) }, { host, port, username, privateKey: pair.privateKey });
    // sshd reads the agent's own account keys from the root-owned file, never ~/.ssh, so the same account added as the user's own can't log in: say why.
    const agents = input.asUser && probe.fingerprint && !probe.login
      ? this.settings(userId).machines().find((m) => m.kind === "ssh" && !m.asUser && !(m.nixos && input.nixos) && m.host === host && m.port === port && m.username === username) : undefined;
    if (!agents) return probe;
    return { ...probe, problem: `${username} is already the agent's account on ${agents.name}: sshd reads its keys from /etc/ssh/authorized_keys/${username}, never ~/.ssh, so a key added as your own can't log in. Use your own account, or ${agents.name} as it is.` };
  }

  /**
   * Replace key's test: a saved machine, tried with its own key, account and
   * address, so the user sees the key it shows now and whether the agent's login
   * still works. No new pair is made.
   */
  private async probeSaved(userId: string, name: string): Promise<MachineProbe> {
    const cfg = this.settings(userId).machine(name);
    if (!cfg || cfg.kind !== "ssh") throw new Error(`no machine ${name}`);
    const keyLine = authorizedKeysLine(publicKeyOf(cfg.privateKey));
    return this.reach({ keyLine, ...machineSetup(cfg.username, keyLine, cfg.asUser, cfg.nixos), ...(cfg.asUser ? {} : { sudo: machineSudo(cfg.username, cfg.nixos) }) }, cfg);
  }

  /** Resolves the host and logs in. The key it shows is only reported: nothing runs, and the connection closes once logged in. */
  private async reach(base: { draft?: string; keyLine: string; setup: string; rebuild?: string; sudo?: MachineProbe["sudo"] }, to: { host: string; port: number; username: string; privateKey: string }): Promise<MachineProbe> {
    let resolved: { addresses: string[]; outside: boolean };
    try {
      resolved = await resolveHost(to.host);
    } catch (err) {
      return { ...base, login: false, offNetwork: false, problem: (err as Error).message };
    }
    let fingerprint: string | undefined;
    try {
      const session = await this.sshTransport.connect(
        { host: sshAddress(resolved.addresses), port: to.port, username: to.username, privateKey: to.privateKey }, (fp) => { fingerprint = fp; return true; });
      session.close();
      return { ...base, fingerprint, login: true, offNetwork: resolved.outside };
    } catch (err) {
      return { ...base, ...(fingerprint ? { fingerprint } : {}), login: false, offNetwork: resolved.outside, problem: (err as Error).message };
    }
  }

  /** Proxmox's Test step: its certificate's fingerprint and the setup steps. The token isn't sent before the user confirms the certificate. */
  /** `user` (Account: Mine): the setup puts the token on the user's own Proxmox user instead of one made for the agent. */
  private async probeProxmox(address: string, user?: string): Promise<MachineProbe> {
    const { host, port } = parseProxmoxAddress(address);
    const base = { setup: proxmoxSetup(user), login: false };
    let resolved: { addresses: string[]; outside: boolean };
    try {
      resolved = await resolveHost(host);
    } catch (err) {
      return { ...base, offNetwork: false, problem: (err as Error).message };
    }
    try {
      return { ...base, fingerprint: await this.proxmoxTransport().fingerprint(resolved.addresses[0]!, port), offNetwork: resolved.outside };
    } catch (err) {
      return { ...base, offNetwork: resolved.outside, problem: (err as Error).message };
    }
  }

  private proxmoxTransport(): ProxmoxTransport { return this.opts.proxmoxTransport ?? proxmoxHttps; }

  /**
   * Calls to a Proxmox at `address` with `token`, sent only to the certificate `pinned`.
   * `went` hears how each call went, for a saved machine's state as an SSH connection gives it.
   */
  private proxmoxApi(address: string, port: number, token: string, pinned: string, went?: (kind: MachineState["kind"]) => void): ProxmoxCall {
    const transport = this.proxmoxTransport();
    const note = (kind: MachineState["kind"]) => { try { went?.(kind); } catch { /* shown only */ } };
    return async (method, path) => {
      // Unset until the certificate was seen: no answer at all is unreachable.
      let confirmed: boolean | undefined;
      try {
        const data = await transport.call({ host: address, port, token }, method, path, (fp) => (confirmed = !!fp && fp.toUpperCase() === pinned));
        note("online");
        return data;
      } catch (err) {
        // An answer over the confirmed certificate is online whatever it refused, except the token itself (401), as a refused SSH login is unreachable.
        note(confirmed === false ? "keyChanged" : confirmed && err instanceof ProxmoxAnswer && err.status !== 401 ? "online" : "unreachable");
        throw err;
      }
    };
  }

  /**
   * Tries a Proxmox token against the confirmed certificate, and refuses the
   * Proxmox that runs Lyrica's own VM where it can tell.
   */
  private async checkProxmox(addresses: string[], port: number, token: string, pinned: string, asUser = false): Promise<void> {
    const api = this.proxmoxApi(addresses[0]!, port, token, pinned);
    try {
      await api("GET", "/version");
    } catch (err) {
      throw new Error(`the token didn't work: ${(err as Error).message}`);
    }
    if (asUser) await this.refuseWide(api);
    this.refuseOwn(await ownNode(api, addresses, this.self()));
  }

  /**
   * A token on the user's own Proxmox user must be separated down to reading
   * and power: Proxmox says what it holds, and anything more is refused. An
   * answer that can't be read is refused too.
   */
  private async refuseWide(api: ProxmoxCall): Promise<void> {
    let held: unknown;
    try {
      held = await api("GET", "/access/permissions");
    } catch (err) {
      throw new Error(`couldn't read what the token may do: ${(err as Error).message}`);
    }
    if (!held || typeof held !== "object" || Array.isArray(held)) throw new Error("couldn't read what the token may do");
    const extra = beyondPower(held as Record<string, unknown>);
    if (!extra.length) return;
    const some = `${extra.slice(0, 4).join(", ")}${extra.length > 4 ? ` and ${extra.length - 4} more` : ""}`;
    throw new Error(`the token can do more than see and power VMs (${some}): make it again with privilege separation and only the roles in the setup`);
  }

  private self(): Self { return (this.opts.self ?? thisComputer)(); }

  private refuseOwn(why: string | undefined): void {
    if (why) throw new Error(`this Proxmox can't be used: ${why}. Stopping it would stop Lyrica itself, so it stays off the list for now.`);
  }

  /** One action on a thread's Proxmox machine, after its address check, sent only to the certificate the user confirmed. */
  /**
   * A script the agent wrote on one of the thread's machines, read as it is (key
   * blocks unmasked, so its hash is the file's), for a root step's card, with
   * the account the agent logs in as there and whether the machine runs NixOS.
   */
  async rootScript(t: WorkspaceThread, machine: string, path: string): Promise<{ bytes: Buffer; account: string; nixos?: boolean }> {
    if (!path.startsWith("/")) throw new Error("path must be the script's absolute path on the machine");
    const target = this.targetFor(t, machine);
    const bytes = await target.ops().edit.readFile(path);
    const m = this.settings(t.userId).machine(machine)!;
    return { bytes, account: m.username, nixos: m.nixos };
  }

  /**
   * Runs the script a root step's or a secret's card showed, once the person
   * pressed Run, as a background command of the thread (docs/workspace.md,
   * "Secrets for one command"): the copy is checked against the card's hash,
   * and `secret` is the command's whole input, followed by a newline. For a
   * root step it is the sudo password, typed now or kept from an earlier card
   * on the same machine; `keepMinutes` keeps it that long. Its output masks
   * the secret, and lyricad overwrites its copies with zeros when the run ends.
   */
  runFromCard(t: WorkspaceThread, step: { machine: string; path: string; sha256: string; script: string; sudo: boolean }, secret: Buffer | undefined, o: { keepMinutes?: number; name?: string; call?: string } = {}): JobInfo {
    if (!this.opts.onJobEnd) throw new Error("background commands aren't available");
    if (!this.machinesFor(t).some((m) => m.name === step.machine && m.kind !== "proxmox")) throw new Error(`${step.machine} isn't one of this thread's machines`);
    let input: Buffer;
    if (secret?.length) {
      input = Buffer.concat([secret, ...(secret[secret.length - 1] === 0x0a ? [] : [Buffer.from("\n")])]);
      if (step.sudo && o.keepMinutes) this.keepPassword(t.userId, step.machine, secret, o.keepMinutes);
    } else if (step.sudo) {
      const kept = this.keptPassword(t.userId, step.machine);
      if (!kept) throw new Error("type the password: none is kept for this machine");
      input = Buffer.concat([kept, Buffer.from("\n")]);
      kept.fill(0);
    } else throw new Error("type the secret first");
    secret?.fill(0);
    const shell = scriptRunner(step.script, step.sudo);
    // Fresh lines each run: the shell's "input let go" and sudo's prompt, after both of which the password is written.
    const handOff = step.sudo ? { ready: `lyrica-ready-${randomBytes(12).toString("hex")}`, prompt: `lyrica-sudo-${randomBytes(12).toString("hex")}` } : undefined;
    const command = handOff ? sudoRunCommand(step.path, step.sha256, shell, handOff.prompt) : secretCommand(step.path, step.sha256, shell);
    return this.jobs.start(t, step.machine, () => this.targetFor(t, step.machine), command, machineReady, JOB_LIMITS.timeoutS, {
      ...(o.name ? { name: o.name } : {}), ...(o.call ? { call: o.call } : {}), stdin: input, mask: secretMasks(input), done: () => input.fill(0),
      ...(handOff ? { handOff, drop: [`${handOff.ready}\n`, handOff.ready, handOff.prompt].map((x) => Buffer.from(x)) } : {}),
    });
  }

  /** Minutes left on the sudo password kept for this user's machine, or undefined when none is. */
  passwordKept(userId: string, machine: string): number | undefined {
    const k = this.keptPasswords.get(`${userId}\0${machine}`);
    return k && k.until > Date.now() ? Math.ceil((k.until - Date.now()) / 60_000) : undefined;
  }

  /** Forgets kept sudo passwords: one machine's, or all of the user's (Lock, Forget on the card, a removed machine). */
  forgetPasswords(userId: string, machine?: string): void {
    for (const [k, v] of this.keptPasswords) {
      if (!k.startsWith(`${userId}\0`) || (machine !== undefined && k !== `${userId}\0${machine}`)) continue;
      clearTimeout(v.timer);
      v.password.fill(0);
      this.keptPasswords.delete(k);
    }
  }

  private keepPassword(userId: string, machine: string, password: Buffer, minutes: number): void {
    const m = Math.min(KEEP_PASSWORD_MINUTES, Math.max(0, Math.round(minutes)));
    this.forgetPasswords(userId, machine);
    if (!m) return;
    const timer = setTimeout(() => this.forgetPasswords(userId, machine), m * 60_000);
    timer.unref();
    this.keptPasswords.set(`${userId}\0${machine}`, { password: Buffer.from(password), until: Date.now() + m * 60_000, timer });
  }

  private keptPassword(userId: string, machine: string): Buffer | undefined {
    const k = this.keptPasswords.get(`${userId}\0${machine}`);
    return k && k.until > Date.now() ? Buffer.from(k.password) : undefined;
  }

  async proxmox(t: WorkspaceThread, machine: string, action: ProxmoxAction, vm?: string): Promise<string> {
    if (!this.machinesFor(t).some((m) => m.name === machine && m.kind === "proxmox")) throw new Error(`${machine} isn't one of this thread's Proxmox machines`);
    const s = this.settings(t.userId);
    const cfg = s.machine(machine)!;
    const address = (await this.checkAddress(t.userId, machine))[0]!;
    // A changed address or name can point at Lyrica's own node later: checked on every call.
    this.refuseOwn(ownAddress([address], this.self()));
    const result = await proxmoxAction(this.proxmoxApi(address, cfg.port, cfg.privateKey, cfg.hostKey, (kind) => s.machineState(machine, kind)), action, vm);
    s.usedMachine(machine);
    return result;
  }

  /**
   * Saves a machine with the key from its probe (for Proxmox, the token) and
   * the host key or certificate the user confirmed. Its address is checked now: a
   * private machine off network needs `offNetworkConfirmed`, which the Add
   * anyway dialog gives. A Proxmox token is tried first, and the Proxmox
   * that runs Lyrica is refused.
   */
  async addMachine(userId: string, input: Omit<NewMachine, "privateKey" | "offNetwork" | "host" | "port" | "username"> & {
    address: string; draft?: string; token?: string; hostKey: string; offNetworkConfirmed?: boolean; user?: string;
  }): Promise<MachineConfig> {
    if (input.kind === "proxmox") {
      const { host, port } = parseProxmoxAddress(input.address);
      const token = String(input.token ?? "").trim();
      const id = tokenId(token);
      // Account: Mine takes a token on the user's own Proxmox user, the one the setup named; any other token is someone else's.
      if (input.asUser) {
        const user = proxmoxUser(input.user ?? "");
        if (!id.startsWith(`${user}!`)) throw new Error(`the token is ${id.split("!")[0]}'s, not ${user}'s`);
      }
      const pinned = certFingerprint(input.hostKey);
      const { addresses, outside } = await resolveHost(host);
      if (outside && input.pool === "private" && !input.offNetworkConfirmed) throw new Error(`${host} resolves outside your network; confirm adding it anyway`);
      if (this.settings(userId).machine(input.name)) throw new Error(`machine ${input.name} already exists`);
      await this.checkProxmox(addresses, port, token, pinned, input.asUser === true);
      return this.settings(userId).addMachine({
        kind: "proxmox", name: input.name, host, port, username: id, privateKey: token, root: null, asUser: input.asUser === true, pool: input.pool, limit: input.limit, offNetwork: outside,
      }, pinned);
    }
    if (!input.draft) throw new Error("test the machine first");
    const pair = this.drafts.get(input.draft);
    if (!pair || pair.userId !== userId || pair.expires < Date.now()) throw new Error("test the machine again: its key has expired");
    const { username, host, port } = parseMachineAddress(input.address);
    refuseRoot(username);
    const { outside } = await resolveHost(host);
    if (outside && input.pool === "private" && !input.offNetworkConfirmed) throw new Error(`${host} resolves outside your network; confirm adding it anyway`);
    const m = this.settings(userId).addMachine({
      name: input.name, host, port, username, privateKey: pair.privateKey, root: input.root, asUser: input.asUser === true, nixos: input.nixos === true, pool: input.pool, limit: input.limit, offNetwork: outside,
    }, input.hostKey);
    this.drafts.delete(input.draft);
    return m;
  }

  /** Changes a machine's address, root, limit or pool; a new pool takes it from every thread that granted it. */
  async updateMachine(userId: string, name: string, change: { address?: string; root?: string | null; limit?: MachineLimit; pool?: Pool }): Promise<MachineConfig> {
    const s = this.settings(userId);
    const before = s.machine(name);
    const kind = before?.kind;
    const address = change.address === undefined ? {} : kind === "proxmox" ? parseProxmoxAddress(change.address) : parseMachineAddress(change.address);
    // The account was chosen when adding, with its own setup (and for the user's own, its warnings): another one means adding it again.
    if ("username" in address && before && address.username !== before.username) throw new Error("the account can't change: remove the machine and add it again");
    // A Proxmox moved onto Lyrica's own node's address is refused, as when adding.
    if (kind === "proxmox" && change.address !== undefined) this.refuseOwn(ownAddress((await resolveHost(parseProxmoxAddress(change.address).host)).addresses, this.self()));
    let m = s.updateMachine(name, { ...address, ...(change.root !== undefined ? { root: change.root || null } : {}), ...(change.limit ? { limit: change.limit } : {}) });
    if (change.pool) m = s.setMachinePool(name, change.pool);
    const moved = m.host !== before?.host || m.port !== before?.port || m.username !== before?.username;
    if (moved) {
      s.machineState(name, null);
      m = s.machine(name)!;
    }
    // Commands there run on through a new limit or folder; a new address is another connection, and a new pool takes it from its threads.
    if (moved || m.pool !== before?.pool) this.disconnect(userId, name);
    else this.sshTargets.get(`${userId}/${name}`)?.setRoot(m.root);
    return m;
  }

  /**
   * Re-pairs a machine whose host key (or certificate) changed, with the one
   * the user confirmed. A Proxmox machine may get a new token too, tried against
   * that certificate before anything is saved. An SSH machine may get a new key
   * pair: `draft` names the pair `probeMachine` made for it (New key pair on
   * Replace key), which was tested and installed in place of the old one; its old
   * line stays on the machine until removed by hand.
   */
  async setHostKey(userId: string, name: string, confirmedHostKey: string, token?: string, draft?: string): Promise<MachineConfig> {
    const s = this.settings(userId);
    const m = s.machine(name);
    if (!m) throw new Error(`no machine ${name}`);
    if (token !== undefined && m.kind !== "proxmox") throw new Error(`${name} isn't a Proxmox machine`);
    if (draft !== undefined && m.kind !== "ssh") throw new Error(`${name} isn't an SSH machine`);
    const pair = draft === undefined ? undefined : this.drafts.get(draft);
    if (draft !== undefined && (!pair || pair.userId !== userId || pair.expires < Date.now())) throw new Error("that key pair has expired: make a new one and test it again");
    if (m.kind === "proxmox") {
      const pinned = certFingerprint(confirmedHostKey);
      const next = token?.trim() || m.privateKey;
      const id = tokenId(next);
      // A token on the user's own Proxmox user stays on that user, as an SSH account is fixed once added.
      const owner = m.username.split("!")[0]!;
      if (m.asUser && !id.startsWith(`${owner}!`)) throw new Error(`the token is ${id.split("!")[0]}'s, not ${owner}'s`);
      await this.checkProxmox([(await this.checkAddress(userId, name))[0]!], m.port, next, pinned, m.asUser);
      if (token !== undefined) s.setToken(name, next, id);
    }
    if (pair && draft !== undefined) {
      s.setPrivateKey(name, pair.privateKey);
      this.drafts.delete(draft);
    }
    const done = s.setHostKey(name, confirmedHostKey);
    this.disconnect(userId, name);
    return done;
  }

  confirmOffNetwork(userId: string, name: string): MachineConfig {
    return this.settings(userId).confirmOffNetwork(name);
  }

  removeMachine(userId: string, name: string): void {
    this.forgetPasswords(userId, name);
    this.settings(userId).removeMachine(name);
    this.disconnect(userId, name);
  }

  /**
   * Saves an uploaded file into the thread's uploads/ folder, from inside a
   * sandbox. The name is cleaned, and a name already taken gets a suffix
   * ("plan-2.md"), so nothing is overwritten. An image gets a random name
   * instead (`uploads/3f9c2e4b1d7a.png`): pasted screenshots all arrive as
   * image.png, and the thread's own images in images/ are named the same way
   * (docs/workspace.md, "The home workspace and uploads"). Returns the path the agent sees.
   */
  async saveUpload(t: WorkspaceThread, name: string, bytes: Buffer): Promise<string> {
    return this.saveFile(t, "uploads", name, bytes, true);
  }

  /**
   * Moves a file the thread's browser downloaded (its id in the profile's downloads/) into the thread's
   * downloads/ folder, under the site's name cleaned as an upload's is, never overwriting. Returns the path the agent sees.
   * Moved, never copied, so a large file never takes its room twice.
   */
  async saveDownload(t: WorkspaceThread, file: string, name: string): Promise<string> {
    if (!/^[\w-]+$/.test(file)) throw new Error("the download's id is malformed");
    const src = join(this.browserDir(t), "downloads", file);
    try {
      return await this.saveFile(t, "downloads", name, { move: src }, false);
    } finally {
      rmSync(src, { force: true });
    }
  }

  /**
   * Copies a file of the thread's (a path the agent sees, read as its `read` tool reads it) into its browser's profile,
   * for a file field, and answers its path in the browser's run. It stays there until the browser starts again.
   */
  async stageAttachment(t: WorkspaceThread, path: string): Promise<string> {
    const target = this.targetFor(t);
    const file = /^~(?:\/|$)/.test(path) ? posix.join(await target.home(), path.slice(1)) : path.startsWith("/") ? path : posix.join(WORKDIR, path);
    const bytes = await target.ops().read.readFile(file);
    if (bytes.length > ATTACH_BYTES) throw new Error(`it is over ${ATTACH_BYTES / 1e6} MB`);
    const name = cleanUploadName(posix.basename(path)), dir = randomBytes(6).toString("hex");
    mkdirSync(join(this.browserDir(t), "attach", dir), { recursive: true, mode: 0o700 });
    writeFileSync(join(this.browserDir(t), "attach", dir, name), bytes, { mode: 0o600 });
    return `${BROWSER_PROFILE}/attach/${dir}/${name}`;
  }

  /**
   * Saves bytes, or moves a file on the host, into one of the thread's folders (a project chat's shared/ one), under
   * a free name; `randomImages` names an image at random.
   */
  private async saveFile(t: WorkspaceThread, folder: "uploads" | "downloads", name: string, from: Buffer | { move: string }, randomImages: boolean): Promise<string> {
    // A message names its uploads by path, which a space, a bracket, a comma or a quote would end.
    const clean = folder === "uploads" ? cleanUploadName(name).replace(/[\s(),']+/g, "-").replace(/^-|-(?=\.[^.]*$)|-$/g, "") || "upload" : cleanUploadName(name);
    const dot = clean.lastIndexOf(".");
    const [given, ext] = dot > 0 ? [clean.slice(0, dot), clean.slice(dot)] : [clean, ""];
    const stem = randomImages && UPLOAD_IMAGE.test(ext) ? randomBytes(6).toString("hex") : given;
    // A project chat's go in its shared/ (its threads' /shared), so the threads that build from them can read them.
    const shared = this.sharesOwnFolder(t);
    const base = shared ? join(this.threadDir(t), "shared") : this.threadDir(t);
    mkdirSync(base, { recursive: true, mode: 0o700 });
    if (lstatSync(base).isSymbolicLink()) throw new Error(`could not save ${clean}: the folder is a link`);
    // A file on the host is renamed into the folder's top under a fresh name (the same encrypted home, so nothing is
    // copied), then linked to a free name in the sandbox, so a link the agent made there is never followed outside it.
    // noclobber, or a hard link, makes taking the name atomic: a file that appears meanwhile is never overwritten.
    const incoming = Buffer.isBuffer(from) ? undefined : `.lyrica-incoming-${randomBytes(6).toString("hex")}`;
    if (incoming) renameSync((from as { move: string }).move, join(base, incoming));
    const script = `mkdir -p "$3" && ${incoming ? `${freeName('ln -- "$4" "$3/$n"', "$3/$n")} && rm -f -- "$4"` : saveStdin("$3/$n")}`;
    const box = new Sandbox({ workdir: base, grants: [], network: { internet: false, services: false, hosts: [] }, ...this.cg(t), bwrap: this.opts.bwrap });
    let r;
    try {
      r = await box.run(["sh", "-c", script, "sh", stem, ext, folder, ...(incoming ? [incoming] : [])], Buffer.isBuffer(from) ? { input: from } : {});
    } finally {
      if (incoming) rmSync(join(base, incoming), { force: true });
    }
    if (r.code !== 0) throw new Error(`could not save ${clean}: ${r.stderr.toString().trim()}`);
    const path = `${WORKDIR}/${shared ? "shared/" : ""}${folder}/${r.stdout.toString()}`;
    this.madeFiles(t, [path]);
    return path;
  }
}

/** The largest file the agent can attach to a page's form. */
const ATTACH_BYTES = 100_000_000;

/** How many threads keep their Files panel's folder counts. */
const COUNTED_THREADS = 50;
/** At most this many files are recorded from one command. */
const NEW_FILES_LIMIT = 2000;
const SWEEP_QUEUE_LIMIT = 8;
/** How long an ended run is kept for overlapping sweeps, how long one never ended stays open, and how many a user keeps. */
const RUN_KEPT_MS = 10 * 60_000;
const RUN_OPEN_MS = 24 * 60 * 60_000;
const RUN_LIMIT = 200;
/** The most files a daughter takes along when it leaves its family (`keepFiles`), and how long the copying may take. */
const KEEP_FILES_LIMIT = 20_000;
const KEEP_FILES_TIMEOUT_MS = 30 * 60_000;

/** A token that didn't work, or a host that didn't answer: the state it leaves the account in, and why. */
export class GitAccountProblem extends Error {
  constructor(readonly state: Exclude<GitAccountState["kind"], "signedIn">, message: string) { super(message); this.name = "GitAccountProblem"; }
}

/** TLS codes for a certificate that names another host, has expired, or that no trusted authority signed. */
const CERT_WORDS: [RegExp, string][] = [
  [/ALTNAME/, "it names another host"],
  [/EXPIRED/, "it has expired"],
  [/NOT_YET_VALID/, "it isn't valid yet"],
  [/SELF_SIGNED|UNABLE_TO_(GET_ISSUER|VERIFY)|CERT_UNTRUSTED|CERT_SIGNATURE_FAILURE/, "no trusted authority signed it"],
];

/**
 * Why a call to a Git host got no HTTP answer, in plain words, from the
 * error fetch threw and its cause: the name, the connection, the
 * certificate, the time, a redirect, or lyrica-tailscaled's own reason.
 */
export function whyUnreachable(host: string, err: unknown): string {
  const cause = (err as { cause?: { code?: string; message?: string } })?.cause;
  const code = String(cause?.code ?? (err as { code?: string })?.code ?? "");
  const message = String(cause?.message ?? (err as Error)?.message ?? "");
  const port = /:(\d+)$/.exec(host)?.[1] ?? "443";
  if ((err as Error)?.name === "TimeoutError" || code === "ETIMEDOUT" || code === "UND_ERR_CONNECT_TIMEOUT" || /^connect ETIMEDOUT/.test(message)) return `${host} didn't answer in time`;
  const tailscaled = /lyrica-tailscaled couldn't reach it \((.*)\)$/.exec(message)?.[1];
  if (tailscaled) return `${host} is on your tailnet, and Lyrica's Tailscale couldn't reach it: ${tailscaled}`;
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return `${host} doesn't resolve from this server`;
  if (code === "ECONNREFUSED") return `${host} refused the connection on port ${port}`;
  if (code === "EHOSTUNREACH" || code === "ENETUNREACH") return `this server has no route to ${host}`;
  if (code === "ECONNRESET") return `${host} closed the connection`;
  const cert = CERT_WORDS.find(([re]) => re.test(code));
  if (cert || code.startsWith("ERR_TLS") || code.startsWith("ERR_SSL")) return `${host}'s certificate isn't valid${cert ? `: ${cert[1]}` : ""}`;
  if (/redirect/i.test(message)) return `${host} redirected the API call elsewhere`;
  return `${host} didn't answer${code ? ` (${code})` : ""}`;
}

/**
 * Fetches when the folder ($1) is a clone already; otherwise clones $2 beside it and moves it into place once it is
 * whole, so a clone cut short (the time limit, lyricad stopping) is never taken for one: the next run starts it
 * again. One that an earlier lyricad left cut short, a `.git` alone with no index and no branch, holds no work and is
 * cloned again too. Where something else is in the way, git itself refuses.
 */
export const CLONE_SCRIPT = 'if [ -d "$1/.git" ] && [ "$(ls -A "$1")" = .git ] && [ ! -e "$1/.git/index" ] && ' +
  'refs=$(git -C "$1" for-each-ref refs/heads refs/stash) && [ -z "$refs" ]; then rm -rf -- "$1/.git"; fi; ' +
  'if [ -e "$1/.git" ]; then exec git -C "$1" fetch --prune --quiet origin; fi; ' +
  't=$(dirname "$1")/.$(basename "$1").part; mkdir -p "$(dirname "$1")" && rm -rf -- "$t" || exit 1; ' +
  '[ ! -e "$1" ] || rmdir -- "$1" 2>/dev/null || exec git clone --quiet "$2" "$1"; ' +
  'git clone --quiet "$2" "$t" && mv -T -- "$t" "$1"';

/** What a failed clone or fetch says about the account: its token refused, its host away, or neither. */
function gitFailure(stderr: string): GitAccountState["kind"] | undefined {
  if (/Authentication failed|could not read Username|terminal prompts disabled|returned error: 40[13]|HTTP 40[13]/i.test(stderr)) return "rejected";
  if (/Could not resolve host|Failed to connect|Connection (timed out|refused)|Network is unreachable|Operation timed out/i.test(stderr)) return "unreachable";
  return undefined;
}

/** How long a clone's install may take at the start of a turn. */
const SETUP_TIMEOUT_MS = 10 * 60_000;

/** Why git failed, in plain words where its own are obscure; otherwise its last line. */
function gitWhy(host: string, stderr: string): string {
  // curl's message after git followed 20 redirects: a forge (or a proxy in front of it) that keeps sending it back.
  if (/Maximum \(\d+\) redirects followed/i.test(stderr)) return `${host} kept redirecting git (a redirect loop), so it gave up; check what the host's web server or proxy sends for this repository's address`;
  return lastLine(stderr);
}

const lastLine = (text: string): string => text.trim().split("\n").at(-1)?.replace(/^fatal: /, "").slice(0, 300) || "git failed";

export { inOwnNetwork } from "../models/http.ts";

/** Codex's sandbox: its home and the internet, nothing else of the machine's. */
export function codexSandbox(home: string, o: Pick<SandboxSpec, "exclude" | "front" | "frontHosts" | "warn" | "bwrap" | "pasta">): SandboxSpec {
  return { ...o, workdir: home, grants: [], network: { internet: true, services: false, hosts: [] } };
}

/** Root is never the agent's account, a dedicated one's or the user's: root steps go to the user on a card. */
function refuseRoot(username: string): void {
  if (username === "root") throw new Error("never logs in as root: use a dedicated account, or your own");
}

/**
 * The address an account's commits carry, never its real email: GitHub's
 * no-reply address (with the account's id when the host gave it), or
 * `<login>@noreply.<host>`, Gitea's and Forgejo's default placeholder. Their
 * `/user` gives the account its real email even when it is hidden from others.
 */
export function noReplyEmail(a: Pick<GitAccountConfig, "kind" | "host" | "account">, me: { id?: unknown } = {}): string {
  const host = parseHost(a.host).host;
  if (a.kind === "github") return `${typeof me.id === "number" ? `${me.id}+` : ""}${a.account}@users.noreply.${host}`;
  return `${a.account}@noreply.${host}`;
}
