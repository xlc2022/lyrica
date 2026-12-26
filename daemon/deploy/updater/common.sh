# Shared by lyrica-update, lyrica-snapshot, lyrica-restore and lyrica-rollback.
# install.sh installs it as /usr/local/lib/lyrica-update/common.sh (the NixOS
# module from the store), never an update, so a broken release can't break
# what removes it. See docs/daemon.md, "Updates".
# Logs commits, tags, check names and counts; never message text.

PREFIX=${LYRICA_PREFIX:-/opt/lyrica}
STATE=${LYRICA_STATE:-/var/lib/lyrica}
UPDATE=${LYRICA_UPDATE_DIR:-/var/lib/lyrica-update}
SNAPSHOTS=${LYRICA_SNAPSHOTS:-/var/lib/lyrica-snapshots}
SERVICE_USER=${LYRICA_USER:-lyrica}
BUILD_USER=${LYRICA_BUILD_USER:-lyrica-build}
SYSTEMCTL=${LYRICA_SYSTEMCTL:-systemctl}
# NixOS: releases are generations of this profile instead of folders under $PREFIX/releases.
PROFILE=${LYRICA_PROFILE:-/nix/var/nix/profiles/lyrica}
# Set (even empty, as the tests do) it decides; unset, /etc/NIXOS does.
if [ -n "${LYRICA_NIX+set}" ]; then NIX=$LYRICA_NIX; elif [ -e /etc/NIXOS ]; then NIX=1; else NIX=; fi
SOCKET=$STATE/update.sock
# lyrica-restore's folder while it swaps databases; left behind only by one that was killed.
RESTORING=$STATE/.restoring

ME=$(basename "$0")
say() { printf '%s: %s\n' "$ME" "$*" >&2; }
die() { say "$*"; exit 1; }
now() { date -u +%Y-%m-%dT%H:%M:%SZ; }

# Root, or the service user for snapshots and restores (tests run as a plain user named in LYRICA_USER).
need_root_or_service() {
  [ "$(id -u)" = 0 ] || [ "$(id -un)" = "$SERVICE_USER" ] || die "run this as root or as $SERVICE_USER"
}

lyricad_active() {
  local s
  s=$($SYSTEMCTL is-active lyricad 2>/dev/null || true)
  [ "$s" = active ] || [ "$s" = reloading ] || [ "$s" = deactivating ]
}

# Atomic JSON writes: a reader never sees half a file, and a full disk keeps the old one.
write_json() { # file, then jq arguments producing the new content from the old (or {})
  local file=$1 tmp; shift
  mkdir -p "$(dirname "$file")"
  tmp=$(mktemp "$file.XXXXXX")
  if [ -f "$file" ]; then jq "$@" "$file" >"$tmp"; else jq -n "$@" >"$tmp"; fi || { rm -f -- "$tmp"; return 1; }
  chmod 0644 "$tmp"
  mv -f "$tmp" "$file"
}
# Where the updater fetches from: LYRICA_REPO as given, otherwise the public
# repository over HTTPS when it answers without credentials, otherwise SSH
# with a deploy key. Either way the trust is that the fetch reached GitHub:
# its certificate over HTTPS, its pinned host key over SSH.
# As repo_url in host/install.sh. Optional: the check's timeout in seconds (60).
repo_url() {
  if [ -n "${LYRICA_REPO:-}" ]; then printf '%s\n' "$LYRICA_REPO"; return; fi
  if GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=/bin/false timeout "${1:-60}" git ls-remote --exit-code -q https://github.com/xlc2022/lyrica.git refs/heads/main >/dev/null 2>&1; then
    printf '%s\n' https://github.com/xlc2022/lyrica.git
  else
    printf '%s\n' git@github.com:xlc2022/lyrica.git
  fi
}
# Points repo.git's origin at URL (made if missing). Prints "new" when the
# deploy key needs adding: it made one, or the remote moved to SSH (the key
# may never have been added).
set_remote() { # url key
  local old
  old=$(git --git-dir="$PREFIX/repo.git" remote get-url origin 2>/dev/null || true)
  if [ "${1#https://}" = "$1" ]; then
    if [ ! -f "$2" ]; then
      mkdir -p -m 0755 "$(dirname "$2")"
      ssh-keygen -q -t ed25519 -N "" -C "lyrica-update@$(uname -n)" -f "$2"
      echo new
    elif [ "$old" != "$1" ]; then
      echo new
    fi
  fi
  [ ! -f "$2" ] || chmod 0600 "$2"
  if [ ! -d "$PREFIX/repo.git" ]; then
    git init -q --bare "$PREFIX/repo.git"
    git --git-dir="$PREFIX/repo.git" remote add origin "$1"
  else
    # Running install.sh again moves an existing updater to HTTPS, or back to SSH.
    git --git-dir="$PREFIX/repo.git" remote set-url origin "$1"
  fi
}
releases_json() { [ -f "$UPDATE/releases.json" ] && cat "$UPDATE/releases.json" || echo '{}'; }

# The updater's state, for Administration → Updates. An update (a state with
# its tag) also keeps `steps`, one per state it went through with when it
# started and ended, the step it failed in marked `failed`; a fetch with a tag
# starts them over, and a run without one (a check, a rollback) drops them.
set_state() { # state, then optional: tag commit error
  write_json "$UPDATE/state.json" --arg s "$1" --arg t "${2:-}" --arg c "${3:-}" --arg e "${4:-}" --arg at "$(now)" \
    '(. // {}) | .state = $s | .since = $at | del(.busy, .error, .tag, .commit)
     | if $t != "" then .tag = $t else . end | if $c != "" then .commit = $c else . end | if $e != "" then .error = $e else . end
     | ($s == "idle" or $s == "failed") as $end
     | if $s == "fetching" and $t != "" then .steps = [{step: $s, started: $at}] | del(.output)
       elif $t == "" and ($end | not) then del(.steps, .output)
       elif .steps == null then .
       elif (.steps[-1].step == $s and (.steps[-1].ended | not)) then .
       else .steps |= (map(if .ended then . else .ended = $at | (if $s == "failed" then .failed = true else . end) end)
                       + (if $end then [] else [{step: $s, started: $at}] end))
       end'
}

# --- The update socket (lyricad's update.sock: /health, /drain, /undrain) ---
sock() { curl -fsS --max-time 30 --unix-socket "$SOCKET" -X "$1" "http://lyricad$2" 2>/dev/null; }

# Drains: lyricad refuses new turns and reports what still works. Waits up to
# LYRICA_DRAIN_SECONDS (600) for nothing to be working, then undrains and fails.
drain() {
  local limit=${LYRICA_DRAIN_SECONDS:-600} waited=0 busy
  [ -S "$SOCKET" ] && lyricad_active || { say "lyricad isn't running: nothing to drain"; return 0; }
  while :; do
    busy=$(sock POST /drain) || { say "the update socket didn't answer the drain"; sock POST /undrain >/dev/null || true; return 1; }
    if [ "$(jq '.busy | length' <<<"$busy")" = 0 ]; then say "drained"; return 0; fi
    write_json "$UPDATE/state.json" --argjson b "$(jq '.busy' <<<"$busy")" '.busy = $b'
    if [ "$waited" -ge "$limit" ]; then
      say "gave up after ${limit}s with $(jq '.busy | length' <<<"$busy") still working; undrained"
      sock POST /undrain >/dev/null || true
      return 1
    fi
    sleep "${LYRICA_DRAIN_POLL:-5}"
    waited=$((waited + ${LYRICA_DRAIN_POLL:-5}))
  done
}

# After a step that failed with lyricad stopped or drained: running again, taking turns.
# Never on databases a restore left half swapped.
start_again() {
  [ ! -e "$RESTORING" ] || { say "the databases aren't back in place: run lyrica-restore --undo, then start lyricad"; return 1; }
  $SYSTEMCTL start lyricad || say "lyricad didn't start; see journalctl -u lyricad"
  sock POST /undrain >/dev/null || true
}

# --- Releases ---
# Debian: $PREFIX/releases/<commit> with RELEASE.json, and the current and previous symlinks.
# NixOS: generations of $PROFILE, each with lib/lyrica/RELEASE.json.
release_dir() { echo "$PREFIX/releases/$1"; }
# The version a release shows, from git and not from a file (daemon/src/build.ts, releaseVersion): an update
# tag's name without update/, main-<commit> for the latest merge (or a build no tag names), else dev.
release_version() { # tag commit
  case $1 in
    update/?*) printf '%s\n' "${1#update/}" ;;
    *) if [[ $2 =~ ^[0-9a-f]{12,40}$ ]]; then printf 'main-%s\n' "${2:0:12}"; else echo dev; fi ;;
  esac
}
release_info() { # commit → its RELEASE.json, as releases.json keeps it
  releases_json | jq -ce --arg c "$1" '[(.releases // [])[] | select(.commit == $c)][0] // empty'
}
current_commit() { releases_json | jq -r '.current // empty'; }
previous_commit() { releases_json | jq -r '.previous // empty'; }

# Whether a release (its RELEASE.json) reads databases that need `needed` ({self,user,pool}).
reads() { # release-json needed-json
  jq -n --argjson r "$1" --argjson n "$2" '[("self","user","pool") as $k | ($r.schema[$k] // 0) >= ($n[$k] // 0)] | all' | grep -qx true
}

# Whether lyricad already starts this release, whatever releases.json says so far: switch_to writes that last.
points_at() { # commit
  local path
  if [ -n "$NIX" ]; then
    path=$(jq -r --arg c "$1" '.releases[] | select(.commit == $c) | .path' "$UPDATE/releases.json" | head -1)
    [ -n "$path" ] && [ "$(readlink -f "$PROFILE")" = "$(readlink -f "$path")" ]
  else [ "$(readlink "$PREFIX/current")" = "releases/$1" ]; fi
}

# Points lyricad at a release. Debian: the current symlink (and previous). NixOS: the profile.
switch_to() { # commit
  local commit=$1 from
  from=$(current_commit)
  if [ -n "$NIX" ]; then
    local path
    path=$(jq -r --arg c "$commit" '.releases[] | select(.commit == $c) | .path' "$UPDATE/releases.json" | head -1)
    [ -n "$path" ] || die "no kept release $commit"
    nix-env -p "$PROFILE" --set "$path" >/dev/null
    # The version as build.ts finds it: from the tag, else as RELEASE.json has it.
    local version
    version=$(release_info "$commit" | jq -r '.tag // empty' 2>/dev/null || true)
    if [ -n "$version" ]; then version=$(release_version "$version" "$commit")
    else version=$(release_info "$commit" | jq -r '.version // empty' 2>/dev/null || true); fi
    printf 'LYRICA_BUILD=%s\nLYRICA_VERSION=%s\n' "${commit:0:12}" "${version:-dev}" >"$UPDATE/build.env"
  else
    [ -d "$(release_dir "$commit")" ] || die "no kept release $commit"
    # Each on its own line: set -e ignores a failure before &&, and a full disk would go unnoticed.
    ln -sfn "releases/$commit" "$PREFIX/.current.new"
    mv -Tf "$PREFIX/.current.new" "$PREFIX/current"
    if [ -n "$from" ] && [ "$from" != "$commit" ]; then
      ln -sfn "releases/$from" "$PREFIX/.previous.new"
      mv -Tf "$PREFIX/.previous.new" "$PREFIX/previous"
    fi
  fi
  write_json "$UPDATE/releases.json" --arg c "$commit" --arg f "$from" \
    '.current = $c | if $f != "" and $f != $c then .previous = $f else . end'
  drop_older_note
}

# The update note is no update when the running release already has its commit and
# more (a latest merge past the tag): Administration then offers none until a newer tag.
drop_older_note() {
  local note cur
  note=$(jq -r '.note.commit // empty' "$UPDATE/state.json" 2>/dev/null || true)
  cur=$(current_commit)
  [ -n "$note" ] && [ -n "$cur" ] && [ "$note" != "$cur" ] || return 0
  git --git-dir="$PREFIX/repo.git" merge-base --is-ancestor "$note" "$cur" 2>/dev/null || return 0
  write_json "$UPDATE/state.json" 'del(.note)'
}

# Records a built release in releases.json.
add_release() { # commit folder-with-RELEASE.json
  write_json "$UPDATE/releases.json" --argjson r "$(cat "$2/RELEASE.json")" --arg p "$2" \
    '.releases = ([(.releases // [])[] | select(.commit != $r.commit)] + [{path: $p} + $r])'
}

# A release that ran may have raised its databases' min_reader: what any release must read from now on.
raise_min_reader() { # RELEASE.json
  write_json "$UPDATE/releases.json" --argjson r "$1" \
    '.minReader = (reduce ("self","user","pool") as $k ((.minReader // {}); .[$k] = ([(.[$k] // 0), ($r.minReader[$k] // 0)] | max)))'
}

# Keeps only the running release and the previous one: Roll back goes back one release, no further.
# A built release that never ran (its smoke test failed, or the drain gave up) has only its folder.
prune_releases() {
  local keep built=$PREFIX/releases
  [ -z "$NIX" ] || built=$UPDATE/releases
  keep=$(releases_json | jq -r '[.current, .previous] | map(select(. != null)) | .[]')
  # install.sh can run beside an update: the release that one is about to switch to stays.
  keep+=$'\n'$(jq -r 'select(.state != "idle" and .state != "failed") | .commit // empty' "$UPDATE/state.json" 2>/dev/null || true)
  for c in $({ releases_json | jq -r '(.releases // [])[].commit'; ls -- "$built" 2>/dev/null || true; } | sort -u); do
    grep -qx "$c" <<<"$keep" && continue
    say "removing kept release $c"
    if [ -z "$NIX" ] && [ -d "$(release_dir "$c")" ]; then chmod -R u+w "$(release_dir "$c")"; rm -rf "$(release_dir "$c")"; fi
    if [ -n "$NIX" ]; then rm -rf -- "$UPDATE/releases/$c"; fi
    write_json "$UPDATE/releases.json" --arg c "$c" '.releases = [(.releases // [])[] | select(.commit != $c)]'
  done
  # The running generation and the one before it.
  if [ -n "$NIX" ]; then nix-env -p "$PROFILE" --delete-generations +2 >/dev/null 2>&1 || true; fi
}

# --- Building a release (Debian; install.sh and lyrica-update) ---
# What a build takes while it runs: the source, npm's modules and its cache (about 2 GB).
BUILD_BYTES=${LYRICA_BUILD_BYTES:-2500000000}
# npm's build of a work folder's src, as the build user. --foreground-scripts builds the native addons
# one at a time: side by side they share one download of Node's headers, and one can read it half written.
npm_build() { # work folder
  chown -R "$BUILD_USER:" "$1"
  runuser -u "$BUILD_USER" -- env -i HOME="$1/home" PATH=/usr/local/bin:/usr/bin:/bin npm_config_cache="$1/home/.npm" \
    sh -c 'cd "$1" && npm ci --foreground-scripts --no-audit --no-fund --loglevel=error && npm run build --silent && npm prune --omit=dev --no-audit --no-fund --loglevel=error' \
    sh "$1/src" >"$1/build.log" 2>&1
}
# Native addons run only on the Node.js major version they were built for: its ABI number, kept in RELEASE.json as `node`.
node_abi() { "${LYRICA_NODE:-node}" -p process.versions.modules; }
built_for() { jq -r '.node // empty' "$1/RELEASE.json" 2>/dev/null || true; } # release folder → its ABI number
# A built folder becomes the release, in place of one of the same commit built for another Node.js.
place_release() { # built-folder release-folder
  local old=$2.old
  # Moving a folder to another parent needs it writable (its ..) unless run as root.
  chmod u+w "$1"
  if [ -e "$2" ]; then
    drop_folder "$old"
    chmod u+w "$2"
    mv -T -- "$2" "$old" || return 1
  fi
  mv -T -- "$1" "$2" || { [ ! -e "$old" ] || mv -T -- "$old" "$2"; return 1; }
  chmod a-w "$2"
  drop_folder "$old"
}
# Removes a folder whose files may be read-only.
drop_folder() {
  [ -e "$1" ] || return 0
  chmod -R u+w -- "$1" 2>/dev/null || true
  rm -rf -- "${1:?}"
}

# What a build says of itself (version, schema, minReader): its own code, so never run as root.
build_info() { # its folder, then the command
  cd "$1"; shift
  if [ "$(id -u)" = 0 ]; then set -- runuser -u "$BUILD_USER" -- env -i PATH="$PATH" "$@"; fi
  "$@" version --json
}

# --- Snapshots ---
# Each snapshot folder holds meta.json: { at, commit, minReader, kind, files: [{ path, size, sha256 }] }.
# releases.json lists them. Only the newest snapshot is kept (the one taken before
# the running release, which is what going back to the previous release can need).
# Of the set-aside folders (what a restore replaced) only the newest is kept too:
# a second restore drops the first one's (the operator's choice, 2026-12-08),
# unless the second found no self.db to set aside (partial).
prune_snapshots() {
  local keep
  keep=$(releases_json | jq -r '
    (.snapshots // []) as $s
    | [("snapshot", "set-aside") as $k | [$s[] | select(.kind == $k)] | sort_by(.at)
       | last, (map(select(.partial | not)) | last) | .dir // empty]
    | .[]')
  for d in $(releases_json | jq -r '(.snapshots // [])[].dir'); do
    grep -qx "$d" <<<"$keep" && continue
    say "removing snapshot $(basename "$d")"
    rm -rf -- "$d"
    write_json "$UPDATE/releases.json" --arg d "$d" '.snapshots = [.snapshots[] | select(.dir != $d)]'
  done
}

# The databases and settings a snapshot holds, relative to $STATE: never the users' homes.
state_files() {
  (cd "$STATE" && find . -maxdepth 1 -type f \( -name '*.db' -o -name '*.json' -o -name name \) -printf '%P\n'
   cd "$STATE" && find users -mindepth 2 -maxdepth 2 -type f -name '*.db' 2>/dev/null) | sort
}

# Refuses when a folder's filesystem hasn't room for this many bytes more, and some to spare.
room_for() { # folder bytes
  local free
  free=$(df -B1 --output=avail "$1" | tail -1 | tr -d ' ')
  [ "$free" -gt $(($2 + $2 / 10 + 1048576)) ] || die "not enough room in $1: $2 bytes needed, $free free"
}

own_state_file() { # path
  if [ "$(id -u)" = 0 ]; then chown "$SERVICE_USER:$SERVICE_USER" "$1"; fi
  chmod 0600 "$1"
}

# install.sh just installed the current units: an update's stale-units report no longer holds.
clear_units_stale() { [ -f "$UPDATE/state.json" ] && write_json "$UPDATE/state.json" 'del(.unitsStale)' || true; }
