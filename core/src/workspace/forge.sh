#!/bin/sh
# gh and tea in a sandbox run with repositories (docs/workspace.md, "Git
# accounts and repositories"). Mounted as /run/lyrica/bin/gh and .../tea,
# first on PATH. Each picks the one account whose repository this clone's
# origin is, from the LYRICA_GIT_* environment, so two accounts on one host
# never mix; outside such a clone the client runs with no token. The token is
# the run's placeholder: the client goes through the run's relay in lyricad
# (LYRICA_GIT_PROXY), trusting the run's authority as well as the system's,
# and the relay swaps in the real token (relay.ts). tea reads logins only
# from a file, so that file is written under /run/lyrica/tmp, the run's own
# tmpfs (not /tmp, which lasts between commands), and is gone when the run ends.
tool=${0##*/}
# Out of PATH wherever a shell's profile left it, so the real client runs, not this again.
PATH=$(printf %s ":$PATH:" | sed -e ':a' -e 's#:/run/lyrica/bin/*:#:#' -e 'ta' -e 's#^:##' -e 's#:$##')
export PATH
unset GH_TOKEN GITHUB_TOKEN GH_ENTERPRISE_TOKEN GITHUB_ENTERPRISE_TOKEN GH_HOST
# LYRICA_RUN_TMP only for the wrapper's own test outside a sandbox.
export XDG_CONFIG_HOME="${LYRICA_RUN_TMP:-/run/lyrica/tmp}/forge"
rm -rf "$XDG_CONFIG_HOME"
mkdir -p -m 700 "$XDG_CONFIG_HOME"
export GH_CONFIG_DIR="$XDG_CONFIG_HOME/gh"

origin=$(git remote get-url origin 2>/dev/null) || origin=
origin=${origin#https://}
case $origin in *@*/*) origin=${origin#*@} ;; esac
origin=${origin%/}
origin=${origin%.git}
origin=$(printf %s "$origin" | tr 'A-Z' 'a-z')

i=0
while [ -n "$origin" ] && [ "$i" -lt "${LYRICA_GIT_COUNT:-0}" ]; do
  eval "repo=\$LYRICA_GIT_REPO_$i kind=\$LYRICA_GIT_KIND_$i"
  if [ "$repo" = "$origin" ]; then
    eval "token=\$LYRICA_GIT_TOKEN_$i user=\$LYRICA_GIT_USER_$i"
    host=${repo%%/*}
    if [ -n "$LYRICA_GIT_PROXY" ]; then
      export HTTPS_PROXY="$LYRICA_GIT_PROXY" https_proxy="$LYRICA_GIT_PROXY" SSL_CERT_DIR="${LYRICA_GIT_CA%/*}"
      unset NO_PROXY no_proxy
    fi
    if [ "$tool" = gh ] && [ "$kind" = github ]; then
      if [ "$host" = github.com ]; then export GH_TOKEN="$token"
      else export GH_HOST="$host" GH_ENTERPRISE_TOKEN="$token"; fi
    elif [ "$tool" = tea ] && { [ "$kind" = gitea ] || [ "$kind" = forgejo ]; }; then
      mkdir -p -m 700 "$XDG_CONFIG_HOME/tea"
      umask 077
      quoted=$(printf %s "$token" | sed "s/'/''/g")
      printf "logins:\n- name: '%s'\n  url: 'https://%s'\n  token: '%s'\n  user: '%s'\n  default: true\n" \
        "$host" "$host" "$quoted" "$user" > "$XDG_CONFIG_HOME/tea/config.yml"
    fi
    break
  fi
  i=$((i + 1))
done
exec "$tool" "$@"
