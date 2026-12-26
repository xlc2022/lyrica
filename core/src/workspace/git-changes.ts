import type { ExecutionTarget } from "./ops.ts";

// The changes view (docs/ux.md §6, "The changes a thread made"): what a
// thread's checkout holds against its base branch, read with fixed git argv
// where its tools run, for the web's Changes dialog. Nothing is written,
// stored or logged; the texts go to the user's own browser and nowhere else.
// Each read batches its git commands into sandboxed shell runs whose output is
// framed by length: repositoryChanges takes two starts (resolve, collect),
// commitFiles one, and fileSidesMany two for "all" (one shared resolution
// and one read) or one for a commit hash or the working tree. Opening the
// dialog spends a handful of sandbox starts rather than one for every git
// command and every file.

/** One file the branch changed, against its base, or in one commit. */
export interface ChangedFile {
  path: string;
  /** For a rename: where it was. */
  oldPath?: string;
  kind: "added" | "modified" | "deleted" | "renamed";
  added: number;
  removed: number;
  /** git counts no lines for it. */
  binary?: boolean;
}

export interface ChangeCommit { hash: string; subject: string; author: string; at: string }

/** One checkout's changes: its commits since the base, and every file changed since it, uncommitted work included. When a pull request's head branch is read in place of the checkout (`head`), its numbers are the head branch's. */
export interface RepositoryChanges {
  /** The repository's name ("owner/name" for a clone, the folder's name for a granted checkout). */
  name: string;
  /** The checkout, as the sandbox sees it; the key of the other calls. */
  path: string;
  /** Empty on a detached head. */
  branch: string;
  /** The base the branch is compared with (origin's default branch), or undefined when none is known. */
  base?: string;
  /** Newest first, at most `COMMITS`. */
  commits: ChangeCommit[];
  /** The working tree differs from the last commit. */
  uncommitted: boolean;
  files: ChangedFile[];
}

/** Both sides of one file, as text; absent where the file didn't exist on that side. */
export interface FileSides { before?: string; after?: string; binary?: boolean; tooLarge?: boolean }

/** One file asked for in a batch or a single sides read: its path, and where it was for a rename. */
export interface FileRead { path: string; oldPath?: string }

export const COMMITS = 100;
/** A side bigger than this isn't sent. */
export const SIDE_LIMIT = 512 * 1024;
/** Most files one batch read takes. */
export const FILE_BATCH_MAX = 100;
const TIMEOUT_MS = 15_000;

export class ChangesUnavailable extends Error {}

/** Lines of `git diff --numstat -M -z` (or `git show` with them), each file once. */
export function parseNumstat(out: string): ChangedFile[] {
  const parts = out.split("\0");
  const files: ChangedFile[] = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    if (!p) continue;
    const m = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(p);
    if (!m) continue;
    const binary = m[1] === "-";
    const added = binary ? 0 : Number(m[1]), removed = binary ? 0 : Number(m[2]);
    if (m[3] === "") {
      // A rename: the two paths follow as their own fields.
      const oldPath = parts[++i] ?? "", path = parts[++i] ?? "";
      if (path) files.push({ path, oldPath, kind: "renamed", added, removed, ...(binary ? { binary } : {}) });
      continue;
    }
    files.push({ path: m[3]!, kind: "modified", added, removed, ...(binary ? { binary } : {}) });
  }
  return files;
}

/** The commits of `git log` in the format `LOG_FORMAT`, in git's order. */
export function parseLog(out: string): ChangeCommit[] {
  return out.split("\x1e").flatMap((rec) => {
    const [hash, subject, author, at] = rec.replace(/^\n/, "").split("\x1f");
    return hash && at ? [{ hash, subject: subject ?? "", author: author ?? "", at }] : [];
  });
}

export const LOG_FORMAT = "--format=%H%x1f%s%x1f%an%x1f%cI%x1e";

type Frame = { code: number; out: Buffer };
type Frames = Map<string, Frame>;

const PRELUDE = [
  `repo=$1; shift`,
  // git status refreshes the index otherwise, and so does git diff (diff.autoRefreshIndex), holding its lock against
  // the agent's own git meanwhile.
  `export GIT_OPTIONAL_LOCKS=0`,
  `g() { git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c diff.autoRefreshIndex=false -C "$repo" "$@"; }`,
  // The last commit, or git's empty tree in a repository that has none yet, so what is staged there still shows.
  `top() { if g rev-parse --verify --quiet 'HEAD^{commit}' >/dev/null 2>&1; then echo HEAD; else g hash-object -t tree /dev/null; fi; }`,
  `emit() { local name="$1" code="$2" file="$3" size; size=$(wc -c < "$file"); printf '%s\\0%s\\0%s\\0' "$name" "$code" "$size"; cat -- "$file"; }`,
  `emitstr() { local name="$1" code="$2" text="$3" t; t=$(mktemp); printf '%s' "$text" > "$t"; emit "$name" "$code" "$t"; rm -f -- "$t"; }`,
  `runf() { local name="$1"; shift; local t c; t=$(mktemp); g "$@" > "$t" 2>/dev/null; c=$?; emit "$name" "$c" "$t"; rm -f -- "$t"; }`,
].join("\n");

/** Reads the length-framed sections a script printed: name, code, byte length, bytes. */
function framed(out: Buffer): Frames {
  const map: Frames = new Map();
  let at = 0;
  while (at < out.length) {
    const nameEnd = out.indexOf(0, at);
    if (nameEnd < 0) throw new ChangesUnavailable("git's answer couldn't be read");
    const codeStart = nameEnd + 1;
    const codeEnd = out.indexOf(0, codeStart);
    const sizeStart = codeEnd + 1;
    const sizeEnd = out.indexOf(0, sizeStart);
    if (codeEnd < 0 || sizeEnd < 0) throw new ChangesUnavailable("git's answer couldn't be read");
    const name = out.subarray(at, nameEnd).toString();
    const code = Number(out.subarray(codeStart, codeEnd).toString());
    const size = Number(out.subarray(sizeStart, sizeEnd).toString());
    const bodyStart = sizeEnd + 1;
    if (!Number.isFinite(code) || !Number.isFinite(size) || bodyStart + size > out.length) throw new ChangesUnavailable("git's answer couldn't be read");
    map.set(name, { code, out: out.subarray(bodyStart, bodyStart + size) });
    at = bodyStart + size;
  }
  return map;
}

async function section(target: ExecutionTarget, repo: string, body: string, args: string[]): Promise<Frames> {
  if (!target.run) throw new ChangesUnavailable("this thread's tools run where git can't be read");
  const r = await target.run(["bash", "-c", `${PRELUDE}\n${body}\nexit 0`, "sh", repo, ...args], { timeoutMs: TIMEOUT_MS });
  if (r.code !== 0) throw new ChangesUnavailable("git couldn't be read now");
  return framed(r.stdout);
}

const text = (frames: Frames, name: string): string => frames.get(name)?.out.toString("utf8").trim() ?? "";

/** A pull request as the forge reports it: its head branch's name, the commit it points at, and its base's commit. */
export interface PullHead { branch?: string; sha?: string; base?: string }

const isSha = (s?: string): s is string => !!s && /^[0-9a-f]{40}$/.test(s);

interface Resolved { branch: string; branchCode: number; named?: { name: string; ref: string }; base?: string; from: string }

/**
 * Resolves in one sandboxed run which ref to read and where its changes start, exactly like `headBranchOf`, `baseOf` and
 * `fromOf`. `head` reads the pull request's head in place of the checkout when the checkout isn't on its branch: the
 * local branch, else origin's copy of it, else the head commit, whichever is there first. `base` is origin's default
 * branch (or the first usual name that exists, also when that branch was renamed on origin and is gone here). Once the pull request's head is merged into the base, the merge base with
 * the pull request's own base commit is used instead, so it still reads as its changes.
 */
async function resolve(target: ExecutionTarget, repo: string, head: PullHead | undefined, useBase: boolean, useNamed: boolean): Promise<Resolved> {
  const branchName = head?.branch ?? "";
  const sha = isSha(head?.sha) ? head.sha : "";
  const pullBase = isSha(head?.base) ? head.base : "";
  const frames = await section(target, repo, [
    `hb="$1"; hs="$2"; pbase="$3"; usebase="$4"; usenamed="$5"`,
    `bt=$(mktemp)`,
    `g branch --show-current > "$bt" 2>/dev/null`,
    `bc=$?`,
    `emit branch "$bc" "$bt"`,
    `on=$(cat -- "$bt"); rm -f -- "$bt"`,
    `name=""; ref=""`,
    `if [ "$usenamed" = 1 ] && { [ -n "$hb" ] || [ -n "$hs" ]; } && [ "$bc" -eq 0 ] && { [ -z "$hb" ] || [ "$on" != "$hb" ]; }; then`,
    `  if [ -n "$hb" ]; then`,
    `    for c in "refs/heads/$hb" "refs/remotes/origin/$hb"; do`,
    `      if [ -z "$ref" ] && g rev-parse --verify --quiet "\${c}^{commit}" >/dev/null 2>&1; then ref="$c"; fi`,
    `    done`,
    `  fi`,
    `  if [ -z "$ref" ] && [ -n "$hs" ] && g rev-parse --verify --quiet "\${hs}^{commit}" >/dev/null 2>&1; then ref="$hs"; fi`,
    `  if [ -n "$ref" ]; then name="$hb"; fi`,
    `fi`,
    `base=""; mb=""`,
    `if [ "$usebase" = 1 ]; then`,
    `  sym=$(g symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null); sc=$?`,
    `  if [ "$sc" -eq 0 ] && [ -n "$sym" ] && g rev-parse --verify --quiet "\${sym}^{commit}" >/dev/null 2>&1; then base="$sym"; else`,
    `    for n in origin/main origin/master main master; do`,
    `      if [ -z "$base" ] && g rev-parse --verify --quiet "\${n}^{commit}" >/dev/null 2>&1; then base="$n"; fi`,
    `    done`,
    `  fi`,
    `fi`,
    `read="\${ref:-HEAD}"`,
    `from=$(top)`,
    `if [ "$usebase" = 1 ]; then`,
    `  if [ -n "$base" ]; then mb=$(g merge-base "$base" "$read" 2>/dev/null); mc=$?; if [ "$mc" -eq 0 ] && [ -n "$mb" ]; then from="$mb"; fi; fi`,
    `  if [ -n "$mb" ] && [ -n "$pbase" ] && { [ -n "$ref" ] || { [ -n "$hb" ] && [ "$on" = "$hb" ]; }; }; then`,
    `    tip=$(g rev-parse --verify --quiet "\${read}^{commit}" 2>/dev/null); tc=$?`,
    `    if [ "$tc" -eq 0 ] && [ "$tip" = "$from" ]; then`,
    `      opened=$(g merge-base "$pbase" "$read" 2>/dev/null); oc=$?`,
    `      if [ "$oc" -eq 0 ] && [ -n "$opened" ]; then from="$opened"; fi`,
    `    fi`,
    `  fi`,
    `fi`,
    `emitstr name 0 "$name"; emitstr ref 0 "$ref"; emitstr base 0 "$base"; emitstr from 0 "$from"`,
  ].join("\n"), [branchName, sha, pullBase, useBase ? "1" : "0", useNamed ? "1" : "0"]);
  const branchFrame = frames.get("branch");
  if (!branchFrame) throw new ChangesUnavailable("git's answer was incomplete");
  const ref = text(frames, "ref"), base = text(frames, "base");
  return {
    branch: branchFrame.out.toString("utf8").trim(), branchCode: branchFrame.code,
    ...(ref ? { named: { name: text(frames, "name"), ref } } : {}),
    ...(base ? { base } : {}),
    from: text(frames, "from") || "HEAD",
  };
}

const UNTRACKED_SHELL = [
  `ut=$(mktemp)`,
  `g ls-files --others --exclude-standard -z > "$ut" 2>/dev/null`,
  `i=0`,
  `while IFS= read -r -d '' path && [ "$i" -lt 200 ]; do`,
  `  if [ -n "$path" ]; then`,
  `    rec=$(mktemp)`,
  `    printf '%s\\0' "$path" > "$rec"`,
  `    g diff --numstat --no-index -z -- /dev/null "$repo/$path" >> "$rec" 2>/dev/null`,
  `    emit "u:$i" 0 "$rec"`,
  `    rm -f -- "$rec"`,
  `    i=$((i+1))`,
  `  fi`,
  `done < "$ut"`,
  `rm -f -- "$ut"`,
].join("\n");

/** Files git doesn't track yet, counted as added, with their line counts (each read once; at most 200). */
function parseUntracked(frames: Frames): ChangedFile[] {
  const rows = [...frames.entries()].flatMap(([name, frame]) => {
    const m = /^u:(\d+)$/.exec(name);
    return m ? [{ i: Number(m[1]), frame }] : [];
  }).sort((a, b) => a.i - b.i);
  const out: ChangedFile[] = [];
  for (const { frame } of rows) {
    const cut = frame.out.indexOf(0);
    if (cut < 0) continue;
    const path = frame.out.subarray(0, cut).toString("utf8");
    if (!path) continue;
    const f = parseNumstat(frame.out.subarray(cut + 1).toString("utf8"))[0];
    out.push({ path, kind: "added", added: f?.added ?? 0, removed: 0, ...(f?.binary ? { binary: true } : {}) });
  }
  return out;
}

/** `added` and `deleted` where a side is missing: numstat alone can't tell a new file from a changed one. */
function withKinds(from: Frame, files: ChangedFile[]): ChangedFile[] {
  const had = new Set(from.code === 0 ? from.out.toString("utf8").split("\0") : []);
  return files.map((f) => (f.kind === "renamed" || had.has(f.path) ? f : { ...f, kind: "added" as const }));
}

/** Everything a branch holds against its base, uncommitted work included; `head` reads a pull request's head branch in place of the checkout's. */
export async function repositoryChanges(target: ExecutionTarget, repo: { name: string; path: string }, head?: PullHead): Promise<RepositoryChanges> {
  const res = await resolve(target, repo.path, head, true, true);
  if (res.branchCode !== 0) throw new ChangesUnavailable(`${repo.name} can't be read now`);
  const named = res.named;
  const read = named?.ref ?? "HEAD";
  const frames = await section(target, repo.path, [
    `from="$1"; read="$2"; named="$3"`,
    `logt=$(mktemp)`,
    `if [ "$from" = "$read" ] || ! g rev-parse --verify --quiet "\${read}^{commit}" >/dev/null 2>&1; then : > "$logt"; lc=0; else g log "-${COMMITS}" "${LOG_FORMAT}" "$from..$read" -- > "$logt" 2>/dev/null; lc=$?; fi`,
    `emit log "$lc" "$logt"; rm -f -- "$logt"`,
    `statt=$(mktemp)`,
    `if [ "$named" = 1 ]; then : > "$statt"; sc=0; else g status --porcelain -z --untracked-files=normal > "$statt" 2>/dev/null; sc=$?; fi`,
    `emit status "$sc" "$statt"; rm -f -- "$statt"`,
    `if [ "$named" = 1 ]; then`,
    `  runf numstat diff --numstat -M -z "$from" "$read" --`,
    `  runf deleted diff --name-only --diff-filter=D -z "$from" "$read" --`,
    `else`,
    `  runf numstat diff --numstat -M -z "$from" --`,
    `  runf deleted diff --name-only --diff-filter=D -z "$from" --`,
    `fi`,
    `runf ls-tree ls-tree -r -z --name-only "$from" --`,
    `if [ "$named" = 0 ]; then`,
    ...UNTRACKED_SHELL.split("\n"),
    `fi`,
  ].join("\n"), [res.from, read, named ? "1" : "0"]);
  const log = frames.get("log"), status = frames.get("status"), numstat = frames.get("numstat"), deleted = frames.get("deleted"), tree = frames.get("ls-tree");
  if (!log || !status || !numstat || !deleted || !tree) throw new ChangesUnavailable("git's answer was incomplete");
  const gone = new Set(deleted.code === 0 ? deleted.out.toString("utf8").split("\0") : []);
  const tracked = withKinds(tree, parseNumstat(numstat.out.toString("utf8"))).map((f) => (gone.has(f.path) ? { ...f, kind: "deleted" as const } : f));
  const files = [...tracked, ...(named ? [] : parseUntracked(frames))].sort((a, b) => a.path.localeCompare(b.path));
  return {
    name: repo.name, path: repo.path, branch: named ? named.name : res.branch, ...(res.base ? { base: res.base } : {}),
    commits: parseLog(log.code === 0 ? log.out.toString("utf8") : ""), uncommitted: status.code === 0 && status.out.length > 0, files,
  };
}

/** The working tree's own changes against the last commit, `WORKING` in place of a commit's hash. */
export const WORKING = "working";

/** One commit's files, or the uncommitted ones. */
export async function commitFiles(target: ExecutionTarget, repo: string, hash: string): Promise<ChangedFile[]> {
  if (hash === WORKING) {
    const frames = await section(target, repo, [
      `top=$(top)`,
      `runf numstat diff --numstat -M -z "$top" --`,
      `runf deleted diff --name-only --diff-filter=D -z "$top" --`,
      `runf ls-tree ls-tree -r -z --name-only "$top" --`,
      ...UNTRACKED_SHELL.split("\n"),
    ].join("\n"), []);
    const numstat = frames.get("numstat"), deleted = frames.get("deleted"), tree = frames.get("ls-tree");
    if (!numstat || !deleted || !tree) throw new ChangesUnavailable(`${repo} can't be read now`);
    if (numstat.code !== 0) throw new ChangesUnavailable(`${repo} can't be read now`);
    const gone = new Set(deleted.code === 0 ? deleted.out.toString("utf8").split("\0") : []);
    const tracked = withKinds(tree, parseNumstat(numstat.out.toString("utf8"))).map((f) => (gone.has(f.path) ? { ...f, kind: "deleted" as const } : f));
    return [...tracked, ...parseUntracked(frames)].sort((a, b) => a.path.localeCompare(b.path));
  }
  if (!/^[0-9a-f]{7,40}$/.test(hash)) throw new ChangesUnavailable("not a commit");
  const frames = await section(target, repo, [
    `runf numstat show --numstat -M -z --format= --diff-filter=ACDMR "$1" --`,
    `runf kinds show --name-status -z --format= --diff-filter=AD "$1" --`,
  ].join("\n"), [hash]);
  const numstat = frames.get("numstat"), kinds = frames.get("kinds");
  if (!numstat || !kinds) throw new ChangesUnavailable("git's answer was incomplete");
  if (numstat.code !== 0) throw new ChangesUnavailable("that commit can't be read");
  const files = parseNumstat(numstat.out.toString("utf8"));
  const status = new Map<string, string>();
  if (kinds.code === 0) {
    const parts = kinds.out.toString("utf8").split("\0");
    for (let i = 0; i + 1 < parts.length; i += 2) status.set(parts[i + 1]!, parts[i]!);
  }
  return files.map((f) => (status.get(f.path) === "A" ? { ...f, kind: "added" as const } : status.get(f.path) === "D" ? { ...f, kind: "deleted" as const } : f)).sort((a, b) => a.path.localeCompare(b.path));
}

const isBinary = (b: Buffer) => b.subarray(0, 8000).includes(0);

/**
 * A file's two sides: against the base (`commit` "all": the base's version and the working tree's — or a pull
 * request's head's, when `head` names one the checkout isn't on), uncommitted (WORKING: the last commit's
 * and the working tree's) or in one commit (its parent's version and its own). A side that doesn't exist is left out.
 * Several files share one resolution and one sandboxed run.
 */
export async function fileSidesMany(target: ExecutionTarget, repo: string, files: FileRead[], commit: string, head?: PullHead): Promise<FileSides[]> {
  if (!target.run) throw new ChangesUnavailable("this thread's tools run where git can't be read");
  if (!files.length) return [];
  if (files.length > FILE_BATCH_MAX) throw new ChangesUnavailable(`at most ${FILE_BATCH_MAX} files in one read`);
  for (const f of files) for (const p of [f.path, f.oldPath ?? f.path]) {
    if (p.startsWith("/") || p.split("/").includes("..")) throw new ChangesUnavailable("not a path in the repository");
  }
  let before: string, after: string;
  if (commit === "all" || commit === WORKING) {
    if (commit === WORKING) {
      before = "HEAD"; after = "";
    } else {
      const res = await resolve(target, repo, head, true, true);
      before = res.from;
      after = res.named ? res.named.ref : "";
    }
  } else {
    if (!/^[0-9a-f]{7,40}$/.test(commit)) throw new ChangesUnavailable("not a commit");
    before = `${commit}^`; after = commit;
  }
  const args = files.flatMap((f) => [f.path, f.oldPath ?? ""]);
  const frames = await section(target, repo, [
    `before="$1"; after="$2"; n="$3"; shift 3`,
    // One byte past the limit says a side is too large; the rest of it never leaves the sandbox.
    `blob() { g show "$1" 2>/dev/null | head -c ${SIDE_LIMIT + 1}; local c=\${PIPESTATUS[0]}; [ "$c" = 141 ] && c=0; return "$c"; }`,
    `i=0`,
    `while [ "$i" -lt "$n" ]; do`,
    `  path="$1"; old="$2"; shift 2`,
    `  bp="$old"; if [ -z "$bp" ]; then bp="$path"; fi`,
    `  bt=$(mktemp)`,
    `  blob "$before:$bp" > "$bt"`,
    `  c=$?; emit "b:$i" "$c" "$bt"; rm -f -- "$bt"`,
    `  at=$(mktemp)`,
    `  if [ -n "$after" ]; then`,
    `    blob "$after:$path" > "$at"`,
    `    c=$?`,
    `  elif [ -L "$repo/$path" ]; then`,
    `    readlink -- "$repo/$path" > "$at" 2>/dev/null`,
    `    c=$?`,
    `  else`,
    `    head -c ${SIDE_LIMIT + 1} -- "$repo/$path" > "$at" 2>/dev/null`,
    `    c=$?`,
    `  fi`,
    `  emit "a:$i" "$c" "$at"; rm -f -- "$at"`,
    `  i=$((i+1))`,
    `done`,
  ].join("\n"), [before, after, String(files.length), ...args]);
  return files.map((_, i) => {
    const b = frames.get(`b:${i}`), a = frames.get(`a:${i}`);
    if (!b || !a) throw new ChangesUnavailable("git's answer was incomplete");
    const before = b.code === 0 ? b.out : undefined, after = a.code === 0 ? a.out : undefined;
    if ((before && isBinary(before)) || (after && isBinary(after))) return { binary: true };
    if ((before?.length ?? 0) > SIDE_LIMIT || (after?.length ?? 0) > SIDE_LIMIT) return { tooLarge: true };
    return { ...(before ? { before: before.toString("utf8") } : {}), ...(after ? { after: after.toString("utf8") } : {}) };
  });
}

/** One file's two sides; see `fileSidesMany`. */
export async function fileSides(target: ExecutionTarget, repo: string, path: string, oldPath: string | undefined, commit: string, head?: PullHead): Promise<FileSides> {
  return (await fileSidesMany(target, repo, [{ path, ...(oldPath ? { oldPath } : {}) }], commit, head))[0]!;
}
