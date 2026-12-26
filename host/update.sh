#!/usr/bin/env bash
# lyrica-host-update [--request | --tag update/<name> [--commit <sha>] | --commit <sha> | --models DIR | --engines LIST]
# Updates this model host to a Lyrica release or the latest merge (a
# commit on main with no tag), moves it to another
# models folder, or changes its engines, run as root by
# lyrica-host-update.service when host-api writes a request (Lyrica's Models
# page or the host's dashboard), or by hand. install.sh installs it as
# /usr/local/sbin/lyrica-host-update; an update never replaces it, so a broken
# release can't break what takes it back. In order: fetch main and the update
# tags; refuse a tag that isn't annotated, a tag that doesn't point at the
# commit Lyrica named, or a commit that isn't on main; pause host-api (running jobs finish, up to 10
# minutes, else resume and change nothing); unpack the commit from the
# updater's own repository into a root-owned tree under /opt/lyrica-host;
# run that tree's install.sh, with the settings carried over; probation
# (host-api answers with the new commit within 5 minutes), else install the
# commit before from its own tree the same way. Root never runs code from a
# person's checkout. The host ends paused only if it was paused before. One
# run at a time. A new models folder is the running commit installed again
# the same way, with --models: root checks the folder first (a folder that
# exists, outside the system's and the host's own files), and goes back to
# the old folder if the host doesn't come up on it. New engines are the
# running commit installed again with --engines: their images are downloaded or
# built first, in a tree beside the running one, while the host keeps serving
# (install.sh --prepare, which checks the disk), so the pause is short. A
# request names engines only by their IDs, checked against the release's
# engines.conf. ENGINE_REQUESTS=1 here tells install.sh that this updater
# takes them.
# Logs commits, tags and step names; never prompts or model output. See host/README.md, "Updates".
set -euo pipefail
# shellcheck disable=SC2034 # install.sh looks for this line
ENGINE_REQUESTS=1
# The engines asked for, by ID with commas between; empty is llama.cpp alone, "-" is no such request.
ENGINES=-

ME=$(basename "$0")
say() { printf '%s: %s\n' "$ME" "$*" >&2; }
die() { say "$*"; exit 1; }
now() { date -u +%Y-%m-%dT%H:%M:%SZ; }

UPDATE=${LYRICA_HOST_UPDATE_DIR:-/var/lib/lyrica-host-update}
REPO=$UPDATE/repo.git
RELEASES=${LYRICA_HOST_RELEASES:-/opt/lyrica-host}
KEY=${LYRICA_HOST_DEPLOY_KEY:-/etc/lyrica-host/deploy-key}
KNOWN=${LYRICA_HOST_KNOWN_HOSTS:-/etc/lyrica-host/known_hosts}
API=${LYRICA_HOST_API:-http://127.0.0.1:7236}
DRAIN_SECONDS=${LYRICA_HOST_DRAIN_SECONDS:-600}
PROBATION_SECONDS=${LYRICA_HOST_PROBATION_SECONDS:-300}
POLL=${LYRICA_HOST_POLL:-2}

[ "$(id -u)" = 0 ] || [ -n "${LYRICA_TEST:-}" ] || die "run this as root"
mkdir -p "$UPDATE/status"
exec 9>"$UPDATE/update.lock"
case "${1:-}" in
  --request) flock 9 ;;
  *) flock -n 9 || die "an update is already running" ;;
esac

# Atomic writes: host-api never reads half a file.
write_json() { # file, then jq arguments producing the new content from the old (or {})
  local file=$1 tmp; shift
  tmp=$(mktemp "$file.XXXXXX")
  if [ -f "$file" ]; then jq "$@" "$file" >"$tmp"; else jq -n "$@" >"$tmp"; fi
  chmod 0644 "$tmp"
  mv -f "$tmp" "$file"
}
STATE_FILE=$UPDATE/status/state.json
set_state() { # state, then optional: tag error (and the models folder or engines asked for, from $MODELS and $ENGINES)
  write_json "$STATE_FILE" --arg s "$1" --arg t "${2:-}" --arg e "${3:-}" --arg m "${MODELS:-}" --arg g "$ENGINES" --arg at "$(now)" \
    '(. // {}) | .state = $s | .since = $at | del(.tag, .error, .models, .engines)
     | if $t != "" then .tag = $t else . end | if $e != "" then .error = $e else . end
     | if $m != "" then .models = $m else . end | if $g != "-" then .engines = ($g | split(",")) else . end'
}
# What this run changes, for the journal.
what() {
  if [ -n "${MODELS:-}" ]; then echo "models folder update $MODELS"
  elif [ "$ENGINES" != - ]; then echo "engines update (${ENGINES:-none})"
  else echo "update ${TAG:-}"
  fi
}
fail() { # step: the update stops here, and the running commit is untouched
  set_state failed "$TAG" "$1"
  die "$(what) failed: $1"
}

# A run that stops partway (stopped, killed, a crash) says so: host-api
# refuses requests while the file shows a step, so a step left behind would
# hold the host there. The lock is held, so any step in the file is this
# run's, or one left by a run that died (a reboot, SIGKILL), which the next
# run clears the same way as it starts. $RUNNING is there while a run is, so
# lyrica-host-update.path starts that next run itself, after a reboot too; it
# says "resume" while this updater has the host paused.
RUNNING=$UPDATE/running
resume() { # then optional: seconds to wait for host-api, which a reboot starts again too
  local waited=0
  [ "$(cat "$RUNNING" 2>/dev/null)" = resume ] || return 0
  until [ "$waited" -ge "${1:-0}" ] || [ -n "$(host_state)" ]; do sleep "$POLL"; waited=$((waited + POLL)); done
  api_logged POST /host/v1/resume || say "the host may still be paused: resume it on its dashboard"
  : >"$RUNNING"
}
# A run that died after its install and before probation passed leaves host-api on the new commit while
# `current` names the tree before it: the next change would install that one. What host-api answers with is what runs.
follow() { # as resume
  local waited=0 commit dir
  until commit=$(host_commit); [ -n "$commit" ] || [ "$waited" -ge "$1" ]; do sleep "$POLL"; waited=$((waited + POLL)); done
  [[ $commit =~ ^[0-9a-f]{40}$ ]] || return 0
  dir=$RELEASES/$commit/host
  # A models folder or engines alone keep the commit, and `current` with it.
  grep -qx "HOST_COMMIT=$commit" "$(cat "$UPDATE/current" 2>/dev/null)/.env" 2>/dev/null && return 0
  grep -qx "HOST_COMMIT=$commit" "$dir/.env" 2>/dev/null || return 0
  printf '%s\n' "$dir" >"$UPDATE/current"
  say "the host runs ${commit:0:12}: its tree is the installed one"
}
settle() { # as resume
  local s
  resume "${1:-0}"
  rm -f "$RUNNING"
  s=$(jq -r '.state // empty' "$STATE_FILE" 2>/dev/null || true)
  case "$s" in fetching|downloading|draining|building|rolling-back) ;; *) return 0 ;; esac
  # A dead run's: what it was asked for, from the file.
  if [ -z "${TAG:-}${MODELS:-}" ] && [ "$ENGINES" = - ]; then
    TAG=$(jq -r '.tag // empty' "$STATE_FILE") MODELS=$(jq -r '.models // empty' "$STATE_FILE")
    ENGINES=$(jq -r 'if .engines then .engines | join(",") else "-" end' "$STATE_FILE")
  fi
  case "$s" in building|rolling-back) follow "${1:-0}" ;; esac
  set_state failed "${TAG:-}" stopped
  say "$(what) stopped at $s"
}
trap settle EXIT
trap 'exit 1' TERM INT HUP

api() { curl -fsS --max-time 10 -X "$1" "$API$2" 2>/dev/null; }
# The same, with curl's reason (refused, timed out, an HTTP status) in the journal when it fails.
api_logged() { local out; out=$(curl -sS --fail-with-body --max-time 10 -X "$1" "$API$2" 2>&1) || { say "$1 $2: $(printf '%s' "$out" | tr -d '[:cntrl:]' | cut -c1-300)"; return 1; }; }
host_state() { api GET /host/v1/status | jq -r '.state // empty' 2>/dev/null || true; }
host_commit() { api GET /host/v1/status | jq -r '.commit // empty' 2>/dev/null || true; }
# The models folder and the extra folders (name=path joined by ":") host-api reports, as "folder|extras".
host_models() { api GET /host/v1/status | jq -r '"\(.modelsFolder.path // "")|\([.modelsFolders[1:][]? | "\(.name)=\(.path)"] | join(":"))"' 2>/dev/null || true; }
# The engines host-api runs with, sorted and joined by ",".
host_engines() { api GET /host/v1/status | jq -r '.installed // [] | sort | join(",")' 2>/dev/null || true; }
# The engines a host folder's settings run, written as host_engines writes them.
settings_engines() { sed -n 's/^COMPOSE_PROFILES=//p' "$1/.env" | tail -n 1 | tr , '\n' | cat - <(echo llamacpp) | sed '/^$/d' | LC_ALL=C sort | paste -sd, -; }
rgit() { git --git-dir="$REPO" "$@"; }

settle "$PROBATION_SECONDS"

# An update names a tag, a commit (Lyrica's latest merge), or both (the
# tag's commit must be that one); a models folder comes alone.
inside() { [ "$1" = "$2" ] || [[ $1 == "$2"/* ]]; } # path, folder
SYSTEM_DIRS="/bin /boot /dev /etc /lib /lib32 /lib64 /libx32 /nix /proc /root /run /sbin /sys /usr /var/lib /var/log"

# A person's Delete of a model file outside lyrica/ (fetch can write only
# there): host-api names it in inbox/delete.json; root checks it again
# (relative, inside the models folder, not under lyrica/, no symlink on the
# way, every folder from the models folder down to the file's owned by root or
# the models folder's owner with no group or other write, a regular file) and
# answers in status/delete.json with the request's id. Nothing else runs.
# lyrica/ is fetch's (uid 10001): it could swap a folder there for a link
# between this check and rm, so only fetch deletes there. Elsewhere the
# ownership rule means only root or the operator could, who can delete anyway.
delete_request() {
  local f=$UPDATE/inbox/delete.json id path root models dir rel at part err= owners uid mode sys entry
  [ -e "$f" ] || [ -L "$f" ] || return 0
  if [ -L "$f" ] || [ ! -f "$f" ] || [ "$(stat -c %s "$f")" -gt 8192 ]; then rm -f -- "$f"; say "refused a malformed delete request"; return 0; fi
  id=$(jq -r '.id // empty' "$f" 2>/dev/null || true)
  path=$(jq -r '.path // empty' "$f" 2>/dev/null || true)
  # An extra models folder holding it, by its path on the host machine (docs/briefs/models-folders.md); none is the main one.
  root=$(jq -r '.root // empty' "$f" 2>/dev/null || true)
  rm -f -- "$f"
  [[ $id =~ ^[0-9a-f-]{36}$ ]] || { say "refused a delete request with no id"; return 0; }
  dir=$(cat "$UPDATE/current" 2>/dev/null || true)
  models=$(sed -n 's/^MODELS_DIR=//p' "$dir/.env" 2>/dev/null | tail -n 1)
  if [ -n "$root" ]; then
    # Only a folder .env names, and only while its drive is mounted (its marker names it).
    models=
    IFS=: read -r -a entry <<<"$(sed -n 's/^MODELS_EXTRA=//p' "$dir/.env" 2>/dev/null | tail -n 1)"
    for sys in "${entry[@]}"; do [ "${sys#*=}" = "$root" ] && models=$root; done
    if [ -n "$models" ] && { [ -L "$models/lyrica" ] || [ "$(cat -- "$models/lyrica/.lyrica-folder" 2>/dev/null)" != "$root" ]; }; then models=; fi
  fi
  models=$(realpath -e -- "$models" 2>/dev/null || true)
  if [ -z "$models" ] || [ ! -d "$models" ] || [ "$models" = / ]; then err="The host's models folder isn't known."
  elif [[ $path == lyrica || $path == lyrica/* ]]; then err="Files in lyrica/ are deleted by the download service."
  elif [ -z "$path" ] || [ "${#path}" -gt 4096 ] || [[ $path == /* ]] || [[ $path == *$'\n'* ]] || [[ $path =~ [[:cntrl:]] ]]; then err="Path outside the models folder."
  else
    for sys in $SYSTEM_DIRS; do inside "$sys" "$models" && err="The models folder holds a system folder."; done
    owners=" 0 $(stat -c %u -- "$models") "
    at=$models
    IFS=/ read -r -a rel <<<"$path"
    local i last=$(( ${#rel[@]} - 1 ))
    for i in "${!rel[@]}"; do
      part=${rel[$i]}
      [ -z "$err" ] || break
      if [ -z "$part" ] || [ "$part" = . ] || [ "$part" = .. ]; then err="Path outside the models folder."; break; fi
      # The folder this step is in: nobody but root or the operator may change it before rm.
      read -r uid mode < <(stat -c '%u %a' -- "$at")
      if [[ $owners != *" $uid "* ]] || (( (8#$mode & 8#022) != 0 )); then err="A folder on the path is writable by another user. File not deleted."; break; fi
      at=$at/$part
      if [ -L "$at" ]; then err="Path outside the models folder."; break; fi
      if [ "$i" -lt "$last" ] && [ ! -d "$at" ]; then err="Path outside the models folder."; break; fi
    done
    if [ -z "$err" ] && [ ! -f "$at" ]; then err="Not a regular file."; fi
    # Resolved again just before it goes: still under the folder.
    if [ -z "$err" ] && [[ $(realpath -e -- "$at" 2>/dev/null) != "$models"/* ]]; then err="Path outside the models folder."; fi
    if [ -z "$err" ]; then rm -f -- "$at" || err="File not deleted."; fi
  fi
  write_json "$UPDATE/status/delete.json" --arg id "$id" --arg e "$err" --arg at "$(now)" \
    '{ id: $id, at: $at } | if $e != "" then .error = $e else . end'
  # Logs that a file went, never which (a model's name can say what the person runs).
  if [ -z "$err" ]; then say "deleted a model file"; else say "refused a delete: $err"; fi
}

TAG= WANT= MODELS= EXTRA=- ENGINES=-
usage() { die "usage: $ME --request | --tag update/<name> [--commit <sha>] | --commit <sha> | --models DIR | --engines LIST"; }
case "${1:-}" in
  --request)
    delete_request
    f=$UPDATE/inbox/request.json
    [ -e "$f" ] || [ -L "$f" ] || exit 0
    # Written by host-api, read by root: a small regular file, never a link.
    if [ -L "$f" ] || [ ! -f "$f" ] || [ "$(stat -c %s "$f")" -gt 8192 ]; then rm -f -- "$f"; die "refused a malformed request"; fi
    TAG=$(jq -r '.tag // empty' "$f" 2>/dev/null || true)
    WANT=$(jq -r '.commit // empty' "$f" 2>/dev/null || true)
    MODELS=$(jq -r '.models // empty' "$f" 2>/dev/null || true)
    # The extra models folders, name=path joined by ":"; "-" (or none) keeps them.
    EXTRA=$(jq -r 'if has("extra") then .extra else "-" end' "$f" 2>/dev/null || echo -)
    # The engines besides llama.cpp, by ID with commas between; "-" is not such a request.
    ENGINES=$(jq -r 'if has("engines") then .engines else "-" end' "$f" 2>/dev/null || echo -)
    rm -f -- "$f" ;;
  --tag|--commit)
    while [ $# -gt 0 ]; do
      case "$1" in
        --tag) TAG=${2:-} ;;
        --commit) WANT=${2:-} ;;
        *) usage ;;
      esac
      shift 2 || usage
    done ;;
  --models) MODELS=${2:-} ;;
  --engines) [ $# -eq 2 ] || usage; ENGINES=$2 ;;
  *) usage ;;
esac
if [ -n "$MODELS" ]; then
  [ -z "$TAG$WANT" ] && [ "$ENGINES" = - ] || { MODELS= ENGINES=-; fail "not one request"; }
elif [ "$ENGINES" != - ]; then
  [ -z "$TAG$WANT" ] || { ENGINES=-; fail "not one request"; }
  [ -z "$ENGINES" ] || [[ ${#ENGINES} -le 400 && $ENGINES =~ ^[a-z0-9-]+(,[a-z0-9-]+)*$ ]] || { ENGINES=-; fail "not an engine"; }
else
  [ -z "$TAG" ] || [[ $TAG =~ ^update/[A-Za-z0-9._-]{1,64}$ ]] || fail "not an update tag"
  [ -z "$WANT" ] || [[ $WANT =~ ^[0-9a-f]{40}$ ]] || fail "not a commit"
  [ -n "$TAG$WANT" ] || fail "not an update tag"
  # The latest merge: a commit alone, labelled "main" as Lyrica's updater labels it.
  LATEST=; [ -n "$TAG" ] || { LATEST=1; TAG=main; }
fi

# The installed host folder, as install.sh last recorded it: a checkout the
# first time, a tree under $RELEASES after an update. Root only reads its settings.
HOST_DIR=$(cat "$UPDATE/current" 2>/dev/null || true)
[ -n "$HOST_DIR" ] && [ -f "$HOST_DIR/.env" ] || fail "no installed host (run install.sh)"
# The commit to go back to, from the installed folder's settings: root's to choose, not host-api's.
OLD=$(sed -n 's/^HOST_COMMIT=\([0-9a-f]\{40\}\)$/\1/p' "$HOST_DIR/.env" | tail -n 1)
OLD_MODELS=$(sed -n 's/^MODELS_DIR=//p' "$HOST_DIR/.env" | tail -n 1)
OLD_EXTRA=$(sed -n 's/^MODELS_EXTRA=//p' "$HOST_DIR/.env" | tail -n 1)
OLD_ENGINES=$(sed -n 's/^ENGINES=//p' "$HOST_DIR/.env" | tail -n 1)
# The tree this run replaces, kept for going back one release.
OLD_TREE=$(dirname "$HOST_DIR")

# --- A models folder: checked by root, whatever host-api checked ---
# It must exist, and hold none of the host's own files (its settings, the
# updater, its releases) nor lie in the system's: every model server reads it.
CHECKED=
check_folder() { # a models folder asked for; sets CHECKED to its real path
  local dir=$1 own d uid mode owners
  [[ $dir == /* && ${#dir} -le 4096 && $dir != *[[:cntrl:]]* && $dir != *:* ]] || fail "not a folder"
  # .env and the compose files hold it unescaped.
  [[ $dir != *[\$\#\"\'\\]* ]] || fail "an unsafe character"
  [ -d "$dir" ] || fail "not a folder"
  dir=$(realpath -e -- "$dir") || fail "not a folder"
  [ -d "$dir" ] || fail "not a folder"
  [ "$dir" != / ] || fail "a system folder"
  for sys in $SYSTEM_DIRS; do
    inside "$dir" "$sys" && fail "a system folder"
    # Nor above one: the updater deletes model files under it as root.
    inside "$sys" "$dir" && fail "holds a system folder"
  done
  for top in /home /srv /opt /mnt /media; do [ "$dir" != "$top" ] || fail "a system folder"; done
  for own in "$UPDATE" "$RELEASES" "$(dirname "$KEY")" "$HOST_DIR"; do
    own=$(realpath -m -- "$own")
    inside "$own" "$dir" && fail "holds the host's own files"
    inside "$dir" "$own" && fail "holds the host's own files"
  done
  # Nobody else may change the path between this check and install.sh: the
  # folder and every folder above it are real folders, owned by root or by
  # whoever owns the current models folder (the operator), that no group or
  # other user can write to (above it, a sticky folder such as /tmp is fine:
  # others can't move what isn't theirs). That refuses /tmp itself, other
  # people's folders, and anything under a lyrica/ subfolder, which fetch
  # (10001) owns.
  owners=" 0 $(stat -c %u -- "$OLD_MODELS" 2>/dev/null || true) "
  d=$dir
  while :; do
    [ -d "$d" ] && [ ! -L "$d" ] || fail "someone else can change it"
    read -r uid mode < <(stat -c '%u %a' -- "$d")
    [[ $owners == *" $uid "* ]] || fail "someone else can change it"
    if [ "$d" = "$dir" ]; then (( (8#$mode & 8#022) == 0 )) || fail "someone else can change it"
    else (( (8#$mode & 8#022) == 0 || (8#$mode & 8#1000) != 0 )) || fail "someone else can change it"; fi
    [ "$d" = / ] && break
    d=$(dirname -- "$d")
  done
  # Downloads go into its lyrica/ subfolder: a real folder, never a link.
  [ ! -L "$dir/lyrica" ] && { [ ! -e "$dir/lyrica" ] || [ -d "$dir/lyrica" ]; } || fail "its lyrica subfolder isn't a folder"
  CHECKED=$dir
}
if [ -n "$MODELS" ]; then
  check_folder "$MODELS"
  MODELS=$CHECKED
  # The extra folders (docs/briefs/models-folders.md): name=path entries, each
  # checked as the models folder is, none inside another.
  if [ "$EXTRA" = "-" ]; then EXTRA=$OLD_EXTRA; fi
  # On NixOS, extraModelsDirs sets them (nix/host-module.nix): install.sh reads them from there.
  [ ! -f /etc/lyrica-host-folders ] || [ "$EXTRA" = "$OLD_EXTRA" ] || fail "set by the host's NixOS configuration"
  [ "${#EXTRA}" -le 40000 ] || fail "not a folder"
  IFS=: read -r -a entries <<<"$EXTRA"
  [ "${#entries[@]}" -le 8 ] || fail "more than 8 folders"
  EXTRA= dirs=("$MODELS") names=" main "
  for entry in "${entries[@]}"; do
    [ -n "$entry" ] || continue
    name=${entry%%=*}
    [[ $entry == *=* && $name =~ ^[a-z0-9][a-z0-9_-]{0,31}$ && $names != *" $name "* ]] || fail "not a folder name"
    check_folder "${entry#*=}"
    for other in "${dirs[@]}"; do { inside "$CHECKED" "$other" || inside "$other" "$CHECKED"; } && fail "one folder inside another"; done
    dirs+=("$CHECKED") names+="$name "
    EXTRA+=${EXTRA:+:}$name=$CHECKED
  done
  # The settings alone don't say so: install.sh writes them before the host runs on them, and may have been cut off.
  if [ "$MODELS" = "$OLD_MODELS" ] && [ "$EXTRA" = "$OLD_EXTRA" ] && [ "$(host_models)" = "$MODELS|$EXTRA" ]; then set_state idle; say "$MODELS is already the models folder"; exit 0; fi
  [ -n "$OLD" ] && [ -n "$OLD_MODELS" ] || fail "no installed host (run install.sh)"
fi

# --- Engines: names from the running release's own list, or ones the host was already asked for ---
if [ "$ENGINES" != - ]; then
  # On NixOS, services.lyrica-host.engines sets them: install.sh reads them from there.
  [ ! -f "${LYRICA_HOST_NIX_ENGINES:-/etc/lyrica-host-engines}" ] || fail "set by the host's NixOS configuration"
  IFS=, read -r -a entries <<<"$ENGINES"
  for entry in "${entries[@]}"; do
    [ "$entry" != llamacpp ] && { grep -q "^$entry|" "$HOST_DIR/engines.conf" || [[ ,$OLD_ENGINES, == *,"$entry",* ]]; } || fail "not an engine"
  done
  if [ "$(tr , '\n' <<<"$ENGINES" | sort)" = "$(tr , '\n' <<<"$OLD_ENGINES" | sort)" ] && [ "$(host_engines)" = "$(settings_engines "$HOST_DIR")" ]; then set_state idle; say "the engines are already ${ENGINES:-llamacpp alone}"; exit 0; fi
  [ -n "$OLD" ] || fail "no installed host (run install.sh)"
fi

# --- Fetch, and check the tag (or, for a models folder or engines, have the running commit) ---
: >"$RUNNING"
set_state fetching "$TAG"
[ -d "$REPO" ] || fail "no deploy repository (run install.sh)"
fetch() {
  # Over HTTPS (a public repository) no key is used and nothing may prompt; over SSH, only the deploy key.
  GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=/bin/false GIT_SSH_COMMAND="ssh -i $KEY -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=$KNOWN" \
    rgit fetch --quiet --prune --force origin '+refs/heads/main:refs/heads/main' '+refs/tags/update/*:refs/tags/update/*'
}
if [ -n "$MODELS" ] || [ "$ENGINES" != - ]; then
  # Root installs only trees from its own repository, so it needs the running commit there.
  rgit cat-file -e "$OLD^{commit}" 2>/dev/null || fetch || fail "fetch"
  rgit cat-file -e "$OLD^{commit}" 2>/dev/null || fail "not on main"
  COMMIT=$OLD
  if [ -n "$MODELS" ]; then say "moving the models folder from $OLD_MODELS to $MODELS"
  else say "changing the engines from ${OLD_ENGINES:-llamacpp alone} to ${ENGINES:-llamacpp alone}"; fi
else
  fetch || fail "fetch"
  if [ -z "$LATEST" ]; then
    [ "$(rgit cat-file -t "refs/tags/$TAG" 2>/dev/null)" = tag ] || fail "not an annotated update tag"
    COMMIT=$(rgit rev-parse "$TAG^{commit}")
    # lyricad named the commit it runs: the tag must still point at it.
    [ -z "$WANT" ] || [ "$COMMIT" = "$WANT" ] || fail "not the tag's commit"
    VERSION=${TAG#update/}
  else
    rgit cat-file -e "$WANT^{commit}" 2>/dev/null || fail "not on main"
    COMMIT=$WANT VERSION=main-${WANT:0:12}
  fi
  rgit merge-base --is-ancestor "$COMMIT" main || fail "not on main"
  if [ "$COMMIT" = "$OLD" ]; then set_state idle; say "${COMMIT:0:12} is already running"; exit 0; fi
  say "updating to ${COMMIT:0:12} ($TAG) from ${OLD:0:12}"
fi

# --- Trees ---
unpack() { # commit, folder
  rgit archive "$1" | tar -x -C "$2" || return 1
  chmod -R go-w "$2"; chmod 0755 "$2"
}
# Settings are plain files root reads, never runs: .env (install.sh writes it
# afresh from the values it knows) and Tailscale's joined mark.
carry() { # from, to
  local f
  [ "$1" -ef "$2" ] && return 0
  for f in .env .tailscale-joined; do
    if [ -f "$1/$f" ] && [ ! -L "$1/$f" ]; then install -m 0600 "$1/$f" "$2/$f"; fi
  done
}
# install.sh in a tree, as the updater runs it: no questions, and this updater left alone.
run_install() { # its host folder, commit, version, then install.sh's options
  ( cd "$1" && LYRICA_HOST_UPDATING=1 LYRICA_HOST_COMMIT=$2 LYRICA_HOST_VERSION=$3 "${LYRICA_HOST_INSTALL:-./install.sh}" --yes "${@:4}" </dev/null )
}

# --- New engines' images, while the host keeps serving ---
# In a tree of its own: the running tree's settings stay as they are until the switch.
adds_engine() { local e; for e in "${entries[@]}"; do [[ ,$OLD_ENGINES, == *,"$e",* ]] || return 0; done; return 1; }
if [ "$ENGINES" != - ] && adds_engine; then
  set_state downloading
  mkdir -p "$RELEASES"; chmod 0755 "$RELEASES"
  tmp=$(mktemp -d "$RELEASES/.new.XXXXXX")
  code=0
  unpack "$OLD" "$tmp" && carry "$HOST_DIR" "$tmp/host" && run_install "$tmp/host" "$OLD" engines --engines "$ENGINES" --prepare || code=$?
  rm -rf -- "$tmp"
  [ "$code" != 3 ] || fail "not enough disk"
  [ "$code" = 0 ] || fail "download"
fi

# --- Pause: running jobs finish first ---
set_state draining "$TAG"
WAS_PAUSED=; [ "$(host_state)" = paused ] && WAS_PAUSED=1
if [ -z "$WAS_PAUSED" ]; then
  echo resume >"$RUNNING"
  api_logged POST /host/v1/pause || fail "pause"
  waited=0
  until [ "$(host_state)" = paused ]; do
    [ "$waited" -lt "$DRAIN_SECONDS" ] || { resume; fail "drain"; }
    sleep "$POLL"; waited=$((waited + POLL))
  done
fi

# --- Install, probation ---
tree() { # commit: its root-owned tree's host folder, unpacked from the updater's repository
  local dir=$RELEASES/$1 tmp
  if [ ! -d "$dir" ]; then
    mkdir -p "$RELEASES"; chmod 0755 "$RELEASES"
    tmp=$(mktemp -d "$RELEASES/.new.XXXXXX")
    unpack "$1" "$tmp" || { rm -rf "$tmp"; return 1; }
    mv "$tmp" "$dir"
  fi
  printf '%s/host\n' "$dir"
}
# True once host-api answers with what was installed: the commit, and the models folders or the engines asked for.
answers() { # its host folder, commit, then the models folder and extra folders, if they were asked for
  [ "$(host_commit)" = "$2" ] || return 1
  [ -z "${3:-}" ] || [ "$(host_models)" = "$3|${4:-}" ] || return 1
  [ "$ENGINES" = - ] || [ "$(host_engines)" = "$(settings_engines "$1")" ]
}
switch() { # commit, version, then optional models folder and extra folders, or --engines and a list: install it from its tree; true once host-api answers with it
  local dir waited=0 version=$2 options=()
  dir=$(tree "$1") || return 1
  carry "$HOST_DIR" "$dir"
  # A models folder or engines alone keep the version the running install recorded.
  [ -n "${3:-}" ] && version=$(sed -n 's/^HOST_VERSION=//p' "$dir/.env" | tail -n 1)
  case "${3:-}" in
    '') ;;
    --engines) options=(--engines "$4"); set -- "$1" "$2" ;;
    *) options=(--models "$3" --models-extra "${4:-}") ;;
  esac
  run_install "$dir" "$1" "${version:-$2}" "${options[@]}" || return 1
  until answers "$dir" "$1" "${3:-}" "${4:-}"; do
    [ "$waited" -lt "$PROBATION_SECONDS" ] || return 1
    sleep "$POLL"; waited=$((waited + POLL))
  done
  printf '%s\n' "$dir" >"$UPDATE/current"
  HOST_DIR=$dir
}
prune() { # keeps the running tree and the one it replaced (a rollback's); drops the rest and half-unpacked ones
  local running d
  rm -rf -- "$RELEASES"/.new.*
  running=$(dirname "$(cat "$UPDATE/current")")
  for d in "$RELEASES"/*/; do
    d=${d%/}
    [ -d "$d" ] || continue
    [ "$d" = "$running" ] || [ "$d" = "$OLD_TREE" ] || rm -rf -- "$d"
  done
}

set_state building "$TAG"
# What ran, for the record: a tag, a models folder or engines.
last() { # ok
  jq -n --arg t "$TAG" --arg c "$COMMIT" --arg m "$MODELS" --arg g "$ENGINES" --arg at "$(now)" --argjson ok "$1" \
    '{commit: $c, at: $at, ok: $ok} + (if $m != "" then {models: $m} elif $g != "-" then {engines: ($g | split(","))} else {tag: $t} end)'
}
if [ "$ENGINES" != - ]; then target=(engines --engines "$ENGINES"); else target=("${VERSION:-$TAG}" "$MODELS" "$EXTRA"); fi
if switch "$COMMIT" "${target[@]}"; then
  resume
  prune
  write_json "$STATE_FILE" --arg s idle --arg at "$(now)" --argjson l "$(last true)" \
    '(. // {}) | .state = $s | .since = $at | del(.tag, .error, .models, .engines) | .last = $l'
  if [ -n "$MODELS" ]; then say "the models folder is $MODELS"; elif [ "$ENGINES" != - ]; then say "the engines are ${ENGINES:-llamacpp alone}"; else say "running ${COMMIT:0:12} ($TAG)"; fi
  exit 0
fi

if [ -n "$MODELS" ]; then
  say "the host didn't come up on $MODELS; going back to $OLD_MODELS"
  set_state rolling-back "$TAG"
  switch "$OLD" "${OLD:0:12}" "$OLD_MODELS" "$OLD_EXTRA" || say "it didn't come up on $OLD_MODELS either: run install.sh in $HOST_DIR by hand"
elif [ "$ENGINES" != - ]; then
  say "the host didn't come up with the engines ${ENGINES:-llamacpp alone}; going back to ${OLD_ENGINES:-llamacpp alone}"
  ASKED=$ENGINES
  set_state rolling-back
  ENGINES=$OLD_ENGINES
  switch "$OLD" engines --engines "$OLD_ENGINES" || say "it didn't come up with ${OLD_ENGINES:-llamacpp alone} either: run install.sh in $HOST_DIR by hand"
  ENGINES=$ASKED
else
  say "${COMMIT:0:12} didn't come up; going back to ${OLD:0:12}"
  set_state rolling-back "$TAG"
  if [ -z "$OLD" ] || ! rgit cat-file -e "$OLD^{commit}" 2>/dev/null; then
    say "${OLD:0:12} isn't in the updater's repository: run install.sh in $HOST_DIR by hand"
  elif ! switch "$OLD" "${OLD:0:12}"; then
    say "${OLD:0:12} didn't come up either: run install.sh in $HOST_DIR by hand"
  fi
fi
resume
write_json "$STATE_FILE" --arg at "$(now)" --arg t "$TAG" --arg m "$MODELS" --arg g "$ENGINES" --argjson l "$(last false)" \
  '(. // {}) | .state = "failed" | .since = $at | del(.tag, .models, .engines) | .error = "probation" | .last = $l
   | if $m != "" then .models = $m elif $g != "-" then .engines = ($g | split(",")) else .tag = $t end'
die "$(what) failed: probation; went back"
