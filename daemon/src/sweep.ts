import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isMounted, removeTrees, type FileChanges, type Pool, type Thread } from "@lyrica/core";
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
  const failed = failing(counts, log);
  const home = s.workspace.homeDir(userId);
  const old = new Date(now.getTime() - SWEEP_AGE_MS);
  // Both pools' threads, read once, before the sweep's first wait: a thread made since has a folder newer than a minute, which stays.
  let listed: Record<Pool, Thread[]> | undefined;
  const threads = () => (listed ??= threadsOf(s, userId));
  const ids = (keep: (t: Thread) => boolean = () => true) => { const set = new Set([...threads().general, ...threads().private].filter(keep).map((t) => t.id)); return (id: string) => set.has(id); };
  // A thread's settings and Files panel notes need no home: rows another way of forgetting it left (a rewind's subagents).
  try { counts.records += s.workspace.settings(userId).sweepThreads(() => ids()); } catch { /* locked */ }
  if (!isMounted(home)) return counts;
  const c = s.workspace.changes(userId).sweep(old);
  counts.snapshots = c.snapshots;
  counts.records += c.records;
  // Records of which thread wrote a file, naming a thread or folder that is gone.
  counts.records += s.workspace.settings(userId).sweepOrigins(ids());

  // Claude plan sessions of threads forgotten while the home was locked: nothing named them then.
  try { counts.folders += sweepClaudePlanThreads(userId, { general: threads().general.map((t) => t.id), private: threads().private.map((t) => t.id) }); } catch { /* one that can't be read now stays for the next sweep */ }

  const threadsDir = join(home, "threads");
  if (!existsSync(threadsDir)) return counts;
  const exists = ids();
  counts.folders += sweepSubagentShares(home, ids((t) => !!t.subagent));
  const allowed = allowedOf(s, userId);
  const live = new Set((["general", "private"] as const).flatMap((pool) => s.delegation.store.liveRuns(userId, pool)));
  // A thread's lasting /tmp (Workspace.tmpDir) and a browser's profile (Workspace.browserDir) go with their thread too.
  // Without lyricad's tmpfs there is no lasting /tmp to sweep (its commands are refused, which says why).
  let tmpRoot: string | undefined;
  try { tmpRoot = s.workspace.tmpRoot(userId); } catch { /* missing tmpfs */ }
  for (const keptDir of [...tmpRoot ? [tmpRoot] : [], join(home, "browser")]) {
    for (const name of existsSync(keptDir) ? readdirSync(keptDir) : []) {
      let id: string;
      try { id = decodeURIComponent(name); } catch { continue; }
      if (exists(id) || statSync(join(keptDir, name)).mtimeMs >= now.getTime() - 60_000) continue;
      await removeTrees([join(keptDir, name)]).then(() => { counts.folders++; }, failed("removing a forgotten thread's folder"));
    }
  }
  for (const name of readdirSync(threadsDir)) {
    const dir = join(threadsDir, name);
    let id: string;
    try { id = decodeURIComponent(name); } catch { continue; }
    // A thread made since the list was read may have a new folder already.
    if (!exists(id) && statSync(dir).mtimeMs < now.getTime() - 60_000) {
      forgetFolderWorktrees(dir, allowed);
      await removeTrees([dir]).then(() => { counts.folders++; }, failed("removing a forgotten thread's folder"));
      continue;
    }
    await sweepRunWorktrees(dir, old, live, allowed).then((n) => { counts.worktrees += n; }, failed("removing old worktrees"));
  }
  await sweepPackages(s, userId, now, counts, log);
  return counts;
}

/** Removes the run folders in a live thread's `worktrees` whose run isn't live and that haven't changed since `old`. Returns how many went. */
export async function sweepRunWorktrees(threadDir: string, old: Date, live: ReadonlySet<string>, allowed: string[]): Promise<number> {
  const going: string[] = [];
  for (const dir of foldersIn(join(threadDir, "worktrees"))) {
    const run = /^(.+)-\d+$/.exec(basename(dir))?.[1];
    if (existsSync(join(dir, ".git")) || !run || live.has(run)) continue;
    if (statSync(dir).mtime > old) continue;
    forgetRunWorktrees(dir, allowed);
    going.push(dir);
  }
  await removeTrees(going);
  return going.length;
}

/** The real folders in a real folder. A thread writes its own folder from the sandbox and can make anything in it a link to somewhere else on the server, so links are never followed. One it closed to its owner too (chmod 000) shows none, and stops neither a sweep nor a delete. */
function foldersIn(dir: string): string[] {
  try {
    if (!lstatSync(dir).isDirectory()) return [];
    return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(dir, e.name));
  } catch { return []; }
}

/** A sweep's counts as one line of lyricad's log. */
export function sweepLine(c: SweepCounts): string {
  return `${c.snapshots} snapshots, ${c.records} change records, ${c.folders} thread folders, ${c.worktrees} worktrees removed; `
    + `packages of ${c.packages} threads removed, ${c.caches} download caches emptied, ${c.stores} Nix stores collected, ${c.failed} failed`;
}

/** Counts a removal that failed and logs its reason, so the sweep goes on to the next. */
function failing(counts: SweepCounts, log: (line: string) => void): (what: string) => (err: Error) => void {
  return (what) => (err) => { counts.failed++; log(`sweep: ${what} failed: ${err.message}`); };
}

/** The packages, caches and Nix garbage parts of the sweep. A failure is logged with its reason and counted; the next sweep tries again. */
export async function sweepPackages(s: Services, userId: string, now: Date, counts: SweepCounts, log: (line: string) => void): Promise<void> {
  const failed = failing(counts, log);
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
 * sweep: the records of which thread wrote each file, the records of what the agent's calls changed and their snapshots, each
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
function threadsOf(s: Services, userId: string): Record<Pool, Thread[]> {
  const o = s.memory.openOwnerView(userId);
  try {
    return { general: o.general.listThreads({ includeHidden: true }), private: o.private.listThreads({ includeHidden: true }) };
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
    for (const path of foldersIn(shared)) {
      const name = basename(path);
      let id: string;
      try { id = decodeURIComponent(name); } catch { continue; }
      if (!subagent(id)) continue;
      try {
        if (readdirSync(path).length) continue;
        rmdirSync(path);
        n++;
      } catch { /* in use, or changed since: the next sweep looks again */ }
    }
  }
  return n;
}

/**
 * forgetThreadFiles in a mounted home. A folder whose id a thread in the
 * other pool still has is kept, as the sweep keeps it. Rejects with NotRemoved
 * once everything that can go has gone.
 */
export async function forgetFiles(home: string, changes: FileChanges, pool: Pool, threads: string[], allowed: string[], exists: (id: string) => boolean, tmpRoot = join(home, "tmp")): Promise<number> {
  changes.forget(changes.forThreads(pool, threads).map((c) => c.id));
  const going: string[] = [];
  for (const id of threads) {
    if (exists(id)) continue;
    const name = encodeURIComponent(id);
    if (!name || name === "." || name === "..") continue;
    const dir = join(home, "threads", name);
    if (existsSync(dir)) {
      forgetFolderWorktrees(dir, allowed);
      going.push(dir);
    }
    // Its old Claude Code folder, lasting /tmp (Workspace.tmpRoot) and browser profile (cookies, logins, downloads not yet saved).
    for (const d of [join(home, "claude", name), join(tmpRoot, name), join(home, "browser", name)]) {
      if (existsSync(d)) going.push(d);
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
      going.push(d);
    }
  }
  await removeTrees(going);
  return going.length;
}

/**
 * After a memory wipe, everything the agent's threads left in a mounted home: every
 * thread folder (run worktrees forgotten by git first, branches kept), every
 * Claude plan transcript, browser profile and snapshot. Returns false while the home isn't
 * mounted, so the wipe finishes at the next unlock.
 */
export async function wipeHome(s: Services, userId: string): Promise<boolean> {
  const home = s.workspace.homeDir(userId);
  if (!isMounted(home)) return false;
  // Threads' lasting /tmp, when it is on lyricad's tmpfs rather than in the home.
  let tmpRoot: string | undefined;
  try { tmpRoot = s.workspace.tmpRoot(userId); } catch { /* no lyricad tmpfs: nothing of theirs is in one */ }
  await emptyHome(home, allowedOf(s, userId), tmpRoot);
  return true;
}

/**
 * Empties a home workspace's thread folders, Claude plan transcripts (the sign-in stays), lasting
 * /tmp folders, browser profiles (cookies, logins, downloads), snapshots and
 * pools' Nix stores (docs/workspace.md, "Nix"): a flake's build copies its
 * source into the store, so the store goes too. `tmpRoot` is lyricad's tmpfs folder of the user's lasting /tmp, removed whole.
 * The folders go on a worker thread (removeTrees): a home's packages and stores are hundreds of thousands of files.
 * Rejects with NotRemoved once everything that can go has gone.
 */
export async function emptyHome(home: string, allowed: string[], tmpRoot?: string): Promise<void> {
  const threads = join(home, "threads");
  const inside = (d: string) => (existsSync(d) ? readdirSync(d).map((name) => join(d, name)) : []);
  const folders = inside(threads);
  for (const dir of folders) forgetFolderWorktrees(dir, allowed);
  await removeTrees([
    ...folders,
    ...["claude", "tmp", "browser", "snapshots", "nix"].flatMap((dir) => inside(join(home, dir))),
    // The Claude plan's transcripts and pointers (docs/models.md, "Claude on the user's plan"); its sign-in stays.
    ...[join(home, "claude-plan", "sessions"), join(home, "claude-plan", "config", "projects"), join(home, "claude-plan", "tmp")].flatMap(inside),
    ...tmpRoot ? [tmpRoot] : [],
  ]);
}

function allowedOf(s: Services, userId: string): string[] {
  const paths = s.workspace.allowedPaths.list(userId);
  return [...paths.general, ...paths.private];
}

/** Each worktree in a run's folder, so git forgets it before the folder goes. */
function forgetRunWorktrees(runDir: string, allowed: string[]): void {
  for (const repo of foldersIn(runDir)) forgetWorktree(repo, allowed);
}

/** Git's records of the worktrees in a thread's folder, forgotten before the folder goes. */
function forgetFolderWorktrees(dir: string, allowed: string[]): void {
  // A run's folder holds one worktree per repository; a code thread's own worktrees sit there directly. Either way the branches keep the commits.
  for (const w of foldersIn(join(dir, "worktrees"))) {
    if (existsSync(join(w, ".git"))) forgetWorktree(w, allowed);
    else forgetRunWorktrees(w, allowed);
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
