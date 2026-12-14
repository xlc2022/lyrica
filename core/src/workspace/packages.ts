/**
 * Packages that installs download (docs/workspace.md, "Dependencies"): the
 * pool's shared download cache, and what leaves a thread when its work ends.
 */

/** Where the user's pool's download cache (Workspace.cacheDir) is mounted, read-write, in a run that may install. */
export const CACHE_DIR = "/run/lyrica/cache";

/**
 * The tools that use the shared cache, each by its documented variable. npm:
 * any `npm_config_*` variable sets that config, and its cache (cacache) is
 * safe for concurrent writers. uv: `UV_CACHE_DIR`; its cache allows
 * concurrent readers and writers, and `UV_LINK_MODE=copy` because the cache
 * and the environment are on different mounts, where uv copies anyway.
 * pnpm, Yarn and pip keep their caches in the thread's own HOME: pnpm's
 * processes only wait for each other when they share a lock folder, Yarn 1
 * corrupts a cache two installs write at once, and pip makes no promise.
 */
export const CACHE_ENV: Readonly<Record<string, string>> = {
  npm_config_cache: `${CACHE_DIR}/npm`,
  UV_CACHE_DIR: `${CACHE_DIR}/uv`,
  UV_LINK_MODE: "copy",
};

/** The size, in KiB, past which the sweep empties a pool's cache. The next install fills it again. */
export const CACHE_LIMIT_KIB = 10 * 2 ** 20;

/** The package caches the tools make under a thread's HOME (its folder), relative to it. */
export const HOME_CACHES: readonly string[] = [".npm", ".cache/pnpm", ".local/share/pnpm/store", ".cache/yarn", ".yarn/berry/cache", ".cache/uv", ".cache/pip"];

const sq = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

/**
 * `sh -c CLEAN_SCRIPT sh <repos folder> <HOME folder or "">`, in a sandbox with
 * no network. In each clone with the harness's install marker
 * (`.git/lyrica-setup`, setup.ts): every `node_modules` folder and the top
 * `.venv`, unless git tracks something in it, then the marker, so the next
 * turn installs again. With a HOME folder: the caches in HOME_CACHES. Never
 * through a symlink. Says "lyrica-clean <folders removed>" on stdout.
 */
export const CLEAN_SCRIPT = `n=0
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
real() { [ "$(cd "$1" 2>/dev/null && pwd -P)" = "$1" ]; }
# Each folder comes from find as one argument, never as a line of text, so a name with a newline can't name another folder.
untracked='c=$1; shift
for d; do
  [ -n "$(git --literal-pathspecs -C "$c" -c core.fsmonitor= ls-files -- "\${d#"$c"/}" 2>/dev/null | head -n 1)" ] && continue
  rm -rf -- "$d" || exit 1
  echo removed
done'
if [ -d "$1" ] && real "$1"; then
  for c in "$1"/*/; do
    c=\${c%/}
    [ -f "$c/.git/lyrica-setup" ] && [ ! -L "$c/.git/lyrica-setup" ] && real "$c" && real "$c/.git" || continue
    out=$(find "$c" -path "$c/.git" -prune -o -name node_modules -type d -prune -exec sh -c "$untracked" sh "$c" {} +) || exit 1
    if [ -d "$c/.venv" ] && real "$c/.venv"; then out="$out
$(sh -c "$untracked" sh "$c" "$c/.venv")" || exit 1; fi
    n=$((n + $(printf '%s\n' "$out" | grep -c '^removed$')))
    rm -f -- "$c/.git/lyrica-setup" || exit 1
  done
fi
if [ -n "$2" ]; then
  for d in ${HOME_CACHES.map(sq).join(" ")}; do
    [ -d "$2/$d" ] && real "$2/$d" || continue
    rm -rf -- "$2/$d" || exit 1
    n=$((n + 1))
  done
fi
echo "lyrica-clean $n"
`;

/**
 * `sh -c TRIM_SCRIPT sh <cache folder> <limit in KiB>`, in a sandbox with no
 * network: empties the cache when it holds more than the limit. Says
 * "lyrica-cache emptied" on stdout when it did.
 */
export const TRIM_SCRIPT = `s=$(du -sk "$1" | cut -f1) || exit 1
[ "$s" -gt "$2" ] || exit 0
find "$1" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} + || exit 1
echo "lyrica-cache emptied"
`;

/**
 * The reason a cleanup run failed, for lyricad's log: the system's words for
 * the error ("Permission denied") from its last line, never a path or a
 * file's name; otherwise its exit code.
 */
export function cleanupReason(code: number | null, stderr: string): string {
  const last = stderr.trimEnd().split("\n").at(-1) ?? "";
  const why = /: ([A-Z][A-Za-z ]{2,60})$/.exec(last)?.[1];
  return why ?? `exit code ${code}`;
}
