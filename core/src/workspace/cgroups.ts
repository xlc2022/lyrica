// Each thread's commands in a memory cgroup of their own (docs/workspace.md, "Memory per thread"), so one runaway
// build slows itself down instead of lyricad and the other threads. lyricad's unit delegates its cgroup
// (Delegate=memory, DelegateSubgroup=daemon): lyricad runs in <unit>/daemon, and every sandbox runs in
// <unit>/sandboxes/<thread>, each with a memory.high. No cgroup is ever a quiet fallback: without the delegation,
// commands are refused with the fix.
import { accessSync, constants, mkdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { totalmem } from "node:os";
import { basename, dirname, join } from "node:path";

/** Where the unified cgroup hierarchy is mounted. */
export const CGROUP_FS = "/sys/fs/cgroup";
/** The leaf lyricad's unit starts it in (DelegateSubgroup=). */
export const DAEMON_GROUP = "daemon";
/** The cgroup holding every sandbox, beside lyricad's own. */
export const SANDBOXES = "sandboxes";
/** The leaf for sandboxes that belong to no thread: sweeps, probes, the SSH helper, Codex's sign-in. */
export const OTHER = "other";

/** All sandboxes together slow down past this share of the machine's memory, leaving the rest to lyricad and the system. */
export const ALL_SHARE = 0.75;
/** One thread's sandboxes slow down past this share of the machine's memory. */
export const THREAD_SHARE = 0.5;

/** What one thread's commands use now, from its cgroup (memory.current, memory.stat), in bytes. */
export interface CgroupMemory {
  /** memory.current: everything charged to it, the figure memory.high is held to. */
  current: number;
  /** Its memory.high. */
  high: number;
  /** Programs' own memory (anon). */
  anon: number;
  /** Files on a tmpfs, such as the thread's /tmp (shmem). */
  shmem: number;
  /** File cache the kernel takes back first (file minus shmem). */
  cache: number;
}

const FIX = 'restart lyricad from its systemd unit after re-running daemon/deploy/install.sh (Debian) or rebuilding NixOS (docs/daemon.md, "Deployment")';

/** The cgroup a process is in, from /proc/<pid>/cgroup: the unified hierarchy's line, "0::<path>". */
export function ownCgroup(text = readFileSync("/proc/self/cgroup", "utf8")): string | undefined {
  return /^0::(\/.*)$/m.exec(text)?.[1];
}

/** A cgroup name for a key (user and thread ids): no slash, dot-leading or overlong name. */
export function cgroupName(key: string): string {
  const name = encodeURIComponent(key).replace(/\./g, "%2E");
  if (!name || name.length > 200) throw new Error(`no cgroup name for ${key.length > 40 ? `${key.slice(0, 40)}…` : key}`);
  return name;
}

/**
 * lyricad's delegated cgroup subtree. `open` finds it from where lyricad
 * runs and turns the memory controller on for it; `leaf` makes (or reuses) a
 * thread's cgroup, which a sandbox joins before bwrap starts (Sandbox, `cgroup`).
 */
export class Cgroups {
  private constructor(private readonly root: string, private readonly memory: number) {}

  /**
   * The subtree of the unit lyricad runs in, ready for sandboxes: lyricad must
   * be in `<unit>/daemon` with write access to `<unit>`. Throws, with the fix,
   * when it isn't: the unit doesn't delegate, or lyricad wasn't started by it.
   */
  static open(o: { fs?: string; self?: string; memory?: number } = {}): Cgroups {
    const fs = o.fs ?? CGROUP_FS;
    const self = o.self ?? ownCgroup();
    // systemd before 254 has no DelegateSubgroup=: lyricad starts in its unit's own cgroup and moves itself down.
    if (self && basename(self) === UNIT && writable(join(fs, self))) moveDown(join(fs, self));
    else if (!self || basename(self) !== DAEMON_GROUP) throw new Error(`threads' commands need lyricad's own cgroup to put them in, and lyricad runs in ${self ?? "no cgroup v2"}, not its unit's ${DAEMON_GROUP} subgroup: ${FIX}`);
    const root = join(fs, basename(self!) === UNIT ? self! : dirname(self!));
    try {
      accessSync(join(root, "cgroup.subtree_control"), constants.W_OK);
    } catch {
      throw new Error(`threads' commands need lyricad's cgroup delegated to it, and ${root} isn't: ${FIX}`);
    }
    if (!readFileSync(join(root, "cgroup.controllers"), "utf8").split(/\s+/).includes("memory")) {
      throw new Error(`threads' commands need the memory controller in ${root}, and it isn't there: ${FIX}`);
    }
    const c = new Cgroups(root, o.memory ?? totalmem());
    enable(root);
    c.make(join(root, SANDBOXES), ALL_SHARE);
    enable(join(root, SANDBOXES));
    return c;
  }

  /** The cgroup for `key` (one thread's folder, or OTHER), made with its memory.high the first time. */
  leaf(key: string): string {
    const dir = join(this.root, SANDBOXES, key === OTHER ? OTHER : cgroupName(key));
    this.make(dir, THREAD_SHARE);
    return dir;
  }

  /** What `key`'s commands use now; none while it has no cgroup. */
  usage(key: string): CgroupMemory | undefined {
    const dir = join(this.root, SANDBOXES, cgroupName(key));
    let current: string, high: string, stat: string;
    try {
      current = readFileSync(join(dir, "memory.current"), "utf8");
      high = readFileSync(join(dir, "memory.high"), "utf8");
      stat = readFileSync(join(dir, "memory.stat"), "utf8");
    } catch {
      return undefined;
    }
    const field = (name: string) => Number(new RegExp(`^${name} (\\d+)$`, "m").exec(stat)?.[1] ?? 0);
    const shmem = field("shmem");
    return { current: Number(current.trim()), high: high.trim() === "max" ? this.memory : Number(high.trim()), anon: field("anon"), shmem, cache: Math.max(0, field("file") - shmem) };
  }

  /** Removes `key`'s cgroup once its work has ended. A cgroup with a command still in it stays (the kernel refuses). */
  drop(key: string): void {
    try { rmdirSync(join(this.root, SANDBOXES, cgroupName(key))); } catch { /* still in use, or never made */ }
  }

  private make(dir: string, share: number): void {
    try {
      mkdirSync(dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return;
      throw err;
    }
    writeFileSync(join(dir, "memory.high"), String(Math.floor(this.memory * share)));
  }
}

/** lyricad's unit (daemon/deploy/lyricad.service, nix/module.nix). */
const UNIT = "lyricad.service";

function writable(dir: string): boolean {
  try { accessSync(join(dir, "cgroup.procs"), constants.W_OK); return true; } catch { return false; }
}

/** Moves every process in the delegated `root` into its DAEMON_GROUP, so the root may hold child cgroups. */
function moveDown(root: string): void {
  const daemon = join(root, DAEMON_GROUP);
  mkdirSync(daemon, { recursive: true });
  for (const pid of readFileSync(join(root, "cgroup.procs"), "utf8").split("\n").filter(Boolean)) {
    try { writeFileSync(join(daemon, "cgroup.procs"), pid); } catch (err) { if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err; }
  }
}

/** Turns the memory controller on for `dir`'s children. */
function enable(dir: string): void {
  writeFileSync(join(dir, "cgroup.subtree_control"), "+memory");
}

/**
 * The host-side start of a sandboxed command when it has a cgroup: bash moves
 * itself into the cgroup, then execs the command, so bwrap and everything it
 * starts are charged there from the first byte. A move that fails ends the run.
 */
export function joinCgroup(cgroup: string, cmd: string[]): string[] {
  return ["bash", "--norc", "-c", 'echo 0 >"$1" || exit 125; shift; exec "$@"', "bash", join(cgroup, "cgroup.procs"), ...cmd];
}
