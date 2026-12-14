import { chmodSync, existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isMounted, type FileChanges, type Pool } from "@lyrica/core";
import { forgetClaudePlanThreads, sweepClaudePlanThreads } from "@lyrica/extension";
import { AUTO_RESOLVE_DAYS } from "./children.ts";
import type { Services } from "./lyricad.ts";

// The nightly sweep: what removing turns and forgetting threads leave behind
// in a user's home workspace. It logs counts only, never a path or a name.

export const SWEEP_AGE_MS = 30 * 864e5;

/**
 * What a sweep removed: `packages` counts threads whose installed packages
 * went, `caches` download caches emptied, `stores` Nix stores collected, and
 * `failed` the removals that failed (each also logged with its reason).
 */
export interface SweepCounts { snapshots: number; records: number; folders: number; worktrees: number; packages: number; caches: number; stores: number; failed: number }

/**
 * For one user: the settings of threads that no longer exist; and, while their
 * home workspace is mounted, snapshots and change records
 * older than 30 days; the folders of threads that no longer exist;
 * worktrees of subagent runs that aren't live and haven't changed in 30 days;
 * the installed packages and lasting /tmp of threads whose work has ended (ChildThreads.idleWork);
 * each pool's download cache past its size; and each pool's Nix garbage, when
 * space is low or the store was idle (docs/workspace.md).
 */
export async function sweepUser(s: Services, userId: string, now = new Date(), log: (line: string) => void = () => {}): Promise<SweepCounts> {
  const counts: SweepCounts = { snapshots: 0, records: 0, folders: 0, worktrees: 0, packages: 0, caches: 0, stores: 0, failed: 0 };
  const home = s.workspace.homeDir(userId);
  const old = new Date(now.getTime() - SWEEP_AGE_MS);
  // A thread's settings and Files panel notes need no home: rows another way of forgetting it left (a rewind's subagents, an older release).
  try { counts.records += s.workspace.settings(userId).sweepThreads(() => threadExists(s, userId)); } catch { /* locked */ }
  if (!isMounted(home)) return counts;
  const c = s.workspace.changes(userId).sweep(old);
  counts.snapshots = c.snapshots;
  counts.records += c.records;
  // Records of which thread wrote a file, naming a thread or folder that is gone.
  counts.records += s.workspace.settings(userId).sweepOrigins(threadExists(s, userId));

  // Claude plan sessions of threads forgotten while the home was locked: nothing named them then.
  try { counts.folders += sweepClaudePlanThreads(userId, liveThreads(s, userId)); } catch { /* one that can't be read now stays for the next sweep */ }

  const threadsDir = join(home, "threads");
  if (!existsSync(threadsDir)) return counts;
  const exists = threadExists(s, userId);
  counts.folders += sweepSubagentShares(home, subagents(s, userId));
  const allowed = allowedOf(s, userId);
  const forgetRun = (runDir: string) => forgetRunWorktrees(runDir, allowed);
  const live = new Set((["general", "private"] as const).flatMap((pool) => s.delegation.store.liveRuns(userId, pool)));
  // Claude Code's per-thread folders from before the Claude plan (`claude/`, no longer made), a thread's lasting /tmp (Workspace.tmpDir) and a browser's profile (Workspace.browserDir) go with their thread too.
  // Without lyricad's tmpfs there is no lasting /tmp to sweep (its commands are refused, which says why).
  let tmpRoot: string | undefined;
  try { tmpRoot = s.workspace.tmpRoot(userId); } catch { /* missing tmpfs */ }
  // With lyricad's tmpfs, the home's tmp/ (where /tmp lasted before it) is no longer used.
  if (tmpRoot && tmpRoot !== join(home, "tmp")) await rm(join(home, "tmp"), { recursive: true, force: true });
  for (const keptDir of [join(home, "claude"), ...tmpRoot ? [tmpRoot] : [], join(home, "browser")]) {
    for (const name of existsSync(keptDir) ? readdirSync(keptDir) : []) {
      let id: string;
      try { id = decodeURIComponent(name); } catch { continue; }
      if (exists(id) || statSync(join(keptDir, name)).mtimeMs >= now.getTime() - 60_000) continue;
      await rm(join(keptDir, name), { recursive: true, force: true });
      counts.folders++;
    }
  }
  for (const name of readdirSync(threadsDir)) {
    const dir = join(threadsDir, name);
    let id: string;
    try { id = decodeURIComponent(name); } catch { continue; }
    // A thread made since the list was read may have a new folder already.
    if (!exists(id) && statSync(dir).mtimeMs < now.getTime() - 60_000) {
      forgetFolderWorktrees(dir, allowed);
      await rm(dir, { recursive: true, force: true });
      counts.folders++;
      continue;
    }
    const worktrees = join(dir, "worktrees");
    if (!existsSync(worktrees)) continue;
    for (const w of readdirSync(worktrees)) {
      const run = /^(.+)-\d+$/.exec(w)?.[1];
      if (existsSync(join(worktrees, w, ".git")) || !run || live.has(run)) continue;
      if (statSync(join(worktrees, w)).mtime > old) continue;
      forgetRun(join(worktrees, w));
      await rm(join(worktrees, w), { recursive: true, force: true });
      counts.worktrees++;
    }
  }
  await sweepPackages(s, userId, now, counts, log);
  return counts;
}

/** A sweep's counts as one line of lyricad's log. */
export function sweepLine(c: SweepCounts): string {
  return `${c.snapshots} snapshots, ${c.records} change records, ${c.folders} thread folders, ${c.worktrees} worktrees removed; `
    + `packages of ${c.packages} threads removed, ${c.caches} download caches emptied, ${c.stores} Nix stores collected, ${c.failed} failed`;
}

/** The packages, caches and Nix garbage parts of the sweep. A failure is logged with its reason and counted; the next sweep tries again. */
export async function sweepPackages(s: Services, userId: string, now: Date, counts: SweepCounts, log: (line: string) => void): Promise<void> {
  const failed = (what: string) => (err: Error) => { counts.failed++; log(`sweep: ${what} failed: ${err.message}`); };
  let idle: { pool: Pool; thread: string }[] = [];
  try { idle = s.children.idleWork(userId, now); } catch (err) { failed("listing idle threads")(err as Error); }
  for (const { pool, thread } of idle) {
    // Asked again with the removal in the same tick: a turn that started since is skipped, and one that starts later waits in its clone run.
    let still: boolean;
    try { still = s.children.idleWork(userId, now, { pool, thread }).length > 0; } catch (err) { failed("checking an idle thread")(err as Error); continue; }
    if (!still) continue;
    // Both start in the tick of the check: a removal can take minutes, and a turn starting meanwhile must not lose its /tmp.
    await Promise.all([
      s.workspace.removePackages({ userId, pool, threadId: thread }).then((n) => { if (n) counts.packages++; }, failed("removing a thread's packages")),
      s.workspace.emptyTmp({ userId, pool, threadId: thread }).catch(failed("emptying a thread's /tmp")),
    ]);
  }
  for (const pool of ["general", "private"] as const) {
    await s.workspace.trimCache(userId, pool).then((emptied) => { if (emptied) counts.caches++; }, failed("emptying a download cache"));
    await s.workspace.collectNix(userId, pool, AUTO_RESOLVE_DAYS * 86_400_000, now).then((done) => { if (done) counts.stores++; }, failed("collecting a Nix store's garbage"));
  }
}

/**
 * Removes the files of threads just forgotten, at once rather than at the next
 * sweep: the records of which thread wrote each file, the records of what her calls changed and their snapshots, each
 * thread's folder under `threads/` (its run worktrees forgotten by git first)
 * its browser profile and its Claude plan session (Claude Code's transcript of it). Their background commands, browsers and clips stop. Only while the home is mounted; otherwise the
 * sweep takes the folders later. The folders are removed without holding up lyricad, since a thread's packages can
 * be hundreds of thousands of files. Returns how many folders went.
 */
export async function forgetThreadFiles(s: Services, userId: string, pool: Pool, threads: string[]): Promise<number> {
  const home = s.workspace.homeDir(userId);
  if (!threads.length) return 0;
  s.workspace.jobs.stopUser(userId, "the thread was forgotten", { pool, ids: threads });
  // A clip still being made would save into the forgotten folder when it ends.
  s.clips.stop("the thread was forgotten", userId, { pool, ids: threads });
  // Which thread wrote a file: the forgotten threads' records, and those in their folders (a folder another pool's
  // thread still has is kept, as below).
  const exists = threadExists(s, userId);
  // Its settings and the Files panel's notes for it, unless a thread in the other pool has the same id.
  try {
    const settings = s.workspace.settings(userId);
    settings.forgetOrigins(threads, threads.filter((id) => !exists(id)));
    settings.forgetThreads(threads.filter((id) => !exists(id)));
  } catch { /* locked: the sweep takes them */ }
  if (!isMounted(home)) {
    // The records of what its calls changed go now; their snapshots, in the home, at the sweep once nothing names them.
    try { const changes = s.workspace.changes(userId); changes.forget(changes.forThreads(pool, threads).map((c) => c.id)); } catch { /* locked */ }
    return 0;
  }
  // Claude Code's transcript of each, on the user's Claude plan, and the pointer to it.
  try { forgetClaudePlanThreads(userId, pool, threads); } catch { /* one that can't be read now stays, as a folder the sweep missed would */ }
  let tmpRoot: string | undefined;
  try { tmpRoot = s.workspace.tmpRoot(userId); } catch { /* no lyricad tmpfs: nothing of theirs is in one */ }
  return forgetFiles(home, s.workspace.changes(userId), pool, threads, allowedOf(s, userId), exists, tmpRoot);
}

/** Whether a thread with this id is in either pool: folders are named by id alone. */
function threadExists(s: Services, userId: string): (id: string) => boolean {
  const o = s.memory.openOwnerView(userId);
  try {
    const ids = new Set([...o.general.listThreads({ includeHidden: true }), ...o.private.listThreads({ includeHidden: true })].map((t) => t.id));
    return (id) => ids.has(id);
  } finally {
    o.close();
  }
}

/** Every thread the user has, by pool. */
function liveThreads(s: Services, userId: string): Record<Pool, string[]> {
  const o = s.memory.openOwnerView(userId);
  try {
    return { general: o.general.listThreads({ includeHidden: true }).map((t) => t.id), private: o.private.listThreads({ includeHidden: true }).map((t) => t.id) };
  } finally {
    o.close();
  }
}

/** Whether a thread with this id is a subagent, in either pool. */
function subagents(s: Services, userId: string): (id: string) => boolean {
  const o = s.memory.openOwnerView(userId);
  try {
    const ids = new Set([...o.general.listThreads({ includeHidden: true }), ...o.private.listThreads({ includeHidden: true })].filter((t) => t.subagent).map((t) => t.id));
    return (id) => ids.has(id);
  } finally {
    o.close();
  }
}

/**
 * The empty parts of a family's /shared that were made for subagents before
 * they wrote in their parent's (Workspace.sharedOwn), which the person saw as
 * folders named by an encoded id. One that holds anything is kept, and so is
 * one still mounted in a running sandbox. Returns how many went.
 */
export function sweepSubagentShares(home: string, subagent: (id: string) => boolean): number {
  const threads = join(home, "threads");
  let n = 0;
  for (const top of existsSync(threads) ? readdirSync(threads) : []) {
    const shared = join(threads, top, "shared");
    // A thread can make `shared` a link: only a real folder is looked in.
    try { if (!lstatSync(shared).isDirectory()) continue; } catch { continue; }
    for (const name of readdirSync(shared)) {
      let id: string;
      try { id = decodeURIComponent(name); } catch { continue; }
      if (!subagent(id)) continue;
      const dir = join(shared, name);
      try {
        if (!lstatSync(dir).isDirectory() || readdirSync(dir).length) continue;
        rmdirSync(dir);
        n++;
      } catch { /* in use, or changed since: the next sweep looks again */ }
    }
  }
  return n;
}

/**
 * forgetThreadFiles in a mounted home. A folder whose id a thread in the
 * other pool still has is kept, as the sweep keeps it.
 */
export async function forgetFiles(home: string, changes: FileChanges, pool: Pool, threads: string[], allowed: string[], exists: (id: string) => boolean, tmpRoot = join(home, "tmp")): Promise<number> {
  changes.forget(changes.forThreads(pool, threads).map((c) => c.id));
  let n = 0;
  for (const id of threads) {
    if (exists(id)) continue;
    const name = encodeURIComponent(id);
    if (!name || name === "." || name === "..") continue;
    const dir = join(home, "threads", name);
    if (existsSync(dir)) {
      forgetFolderWorktrees(dir, allowed);
      await rm(dir, { recursive: true, force: true });
      n++;
    }
    // Its old Claude Code folder, lasting /tmp (Workspace.tmpRoot) and browser profile (cookies, logins, downloads not yet saved).
    for (const d of [join(home, "claude", name), join(tmpRoot, name), join(home, "browser", name)]) {
      if (existsSync(d)) { await rm(d, { recursive: true, force: true }); n++; }
    }
    // Its own part of its family's /shared (Workspace.sharedOwn), under whichever top thread's folder holds it. A thread
    // can make `shared` a link, so it must be a real folder that resolves where it is, and so must the part.
    for (const top of existsSync(join(home, "threads")) ? readdirSync(join(home, "threads")) : []) {
      const shared = join(home, "threads", top, "shared");
      const d = join(shared, name);
      try {
        if (!lstatSync(shared).isDirectory() || realpathSync(shared) !== join(realpathSync(join(home, "threads", top)), "shared")) continue;
        if (!lstatSync(d).isDirectory()) continue;
      } catch { continue; }
      await rm(d, { recursive: true, force: true });
      n++;
    }
  }
  return n;
}

/**
 * After a memory wipe, everything her threads left in a mounted home: every
 * thread folder (run worktrees forgotten by git first, branches kept), every
 * Claude plan transcript, browser profile and snapshot. Returns false while the home isn't
 * mounted, so the wipe finishes at the next unlock.
 */
export function wipeHome(s: Services, userId: string): boolean {
  const home = s.workspace.homeDir(userId);
  if (!isMounted(home)) return false;
  emptyHome(home, allowedOf(s, userId));
  // Threads' lasting /tmp, when it is on lyricad's tmpfs rather than in the home.
  try { rmSync(s.workspace.tmpRoot(userId), { recursive: true, force: true }); } catch { /* no lyricad tmpfs: nothing of theirs is in one */ }
  return true;
}

/**
 * Empties a home workspace's thread folders, Claude plan transcripts (the sign-in stays), lasting
 * /tmp folders, browser profiles (cookies, logins, downloads), snapshots and
 * pools' Nix stores (docs/workspace.md, "Nix"): a flake's build copies its
 * source into the store, so the store goes too.
 */
export function emptyHome(home: string, allowed: string[]): void {
  const threads = join(home, "threads");
  if (existsSync(threads)) for (const name of readdirSync(threads)) removeThreadFolder(join(threads, name), allowed);
  for (const dir of ["claude", "tmp", "browser", "snapshots", "nix"]) {
    const d = join(home, dir);
    if (!existsSync(d)) continue;
    // Nix makes its store paths read-only; their folders need write permission back before they can be emptied.
    if (dir === "nix") writable(d);
    for (const name of readdirSync(d)) rmSync(join(d, name), { recursive: true, force: true });
  }
  // The Claude plan's transcripts and pointers (docs/models.md, "Claude on the user's plan"); its sign-in stays.
  for (const d of [join(home, "claude-plan", "sessions"), join(home, "claude-plan", "config", "projects"), join(home, "claude-plan", "tmp")]) {
    if (existsSync(d)) for (const name of readdirSync(d)) rmSync(join(d, name), { recursive: true, force: true });
  }
}

/** Gives every folder under `dir` its owner's write permission back, never following a symlink. */
function writable(dir: string): void {
  const st = lstatSync(dir);
  if (!st.isDirectory()) return;
  if (!(st.mode & 0o200)) chmodSync(dir, st.mode | 0o700);
  for (const name of readdirSync(dir)) writable(join(dir, name));
}

function allowedOf(s: Services, userId: string): string[] {
  const paths = s.workspace.allowedPaths.list(userId);
  return [...paths.general, ...paths.private];
}

/** Each worktree in a run's folder, so git forgets it before the folder goes. */
function forgetRunWorktrees(runDir: string, allowed: string[]): void {
  try { for (const repo of readdirSync(runDir)) forgetWorktree(join(runDir, repo), allowed); } catch { /* not a folder */ }
}

function removeThreadFolder(dir: string, allowed: string[]): boolean {
  forgetFolderWorktrees(dir, allowed);
  rmSync(dir, { recursive: true, force: true });
  return true;
}

/** Git's records of the worktrees in a thread's folder, forgotten before the folder goes. */
function forgetFolderWorktrees(dir: string, allowed: string[]): void {
  const runs = join(dir, "worktrees");
  // A run's folder holds one worktree per repository; a code thread's own worktrees sit there directly. Either way the branches keep the commits.
  if (existsSync(runs)) for (const w of readdirSync(runs)) {
    if (existsSync(join(runs, w, ".git"))) forgetWorktree(join(runs, w), allowed);
    else forgetRunWorktrees(join(runs, w), allowed);
  }
}

/**
 * Removes git's record of a worktree the sweep is about to remove (its
 * folder in the repository's .git/worktrees), so git no longer counts its
 * branch as checked out and a later removal can delete it. This is what
 * `git worktree prune` does, but prune can't run here: the records name the
 * worktrees as the sandbox saw them, so it would take every live one too.
 * Only a record in a folder the user may grant, with no symlinks on the way,
 * that names this worktree back. Returns whether it removed one.
 */
export function forgetWorktree(path: string, allowed: string[]): boolean {
  try {
    const admin = /^gitdir: (\/.+?)\n?$/.exec(readFileSync(join(path, ".git"), "utf8"))?.[1];
    const repo = admin && /^(\/.+)\/\.git\/worktrees\/[^/]+$/.exec(admin)?.[1];
    if (!admin || !repo || !allowed.some((a) => repo === a || repo.startsWith(`${a.replace(/\/+$/, "")}/`))) return false;
    if (realpathSync(admin) !== admin || !lstatSync(admin).isDirectory()) return false;
    // …/worktrees/<run>-<i>/<repository>/.git, or a code thread's /thread-workspaces/<thread>/worktrees/<repository>/.git, as the sandbox saw it.
    const back = readFileSync(join(admin, "gitdir"), "utf8").trim();
    const own = basename(dirname(path)) === "worktrees" ? `/${basename(dirname(dirname(path)))}/worktrees/${basename(path)}/.git` : undefined;
    if (!back.endsWith(`/worktrees/${basename(dirname(path))}/${basename(path)}/.git`) && !(own && back.endsWith(own))) return false;
    rmSync(admin, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}
