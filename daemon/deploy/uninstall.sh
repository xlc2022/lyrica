#!/bin/bash
# Removes what install.sh put on a Debian or Ubuntu host: the harness's units, the
# code and tool prefix under /opt/lyrica (every program installed there for
# the sandboxes, eBay's MCP server included), the updater, the CLI, Caddy
# and the kiwix start script under /usr/local, /etc/lyrica, the caches and
# the SearXNG container. It keeps the data: /var/lib/lyrica (every user's
# memories and threads), the update snapshots, Caddy's certificates, the
# Tailscale node, the Wikipedia ZIM files and the three service users, and
# says so. `--purge` deletes those too, for good. It never removes an apt
# package (bubblewrap, Node, tailscale, kiwix-tools and the rest), since
# other things may use them. Run as root, from a checkout or from
# /opt/lyrica/current/daemon/deploy. See docs/guides/server-administration.md,
# "Uninstall".
set -euo pipefail

PREFIX=/opt/lyrica
PURGE=no
case "${1:-}" in
  --purge) PURGE=yes ;;
  "") ;;
  *) echo "usage: $0 [--purge]" >&2; exit 2 ;;
esac
[ "$(id -u)" = 0 ] || { echo "run this as root" >&2; exit 1; }
say() { printf '%s\n' "$*"; }

# The updater's first: one that stops in the middle of a switch starts lyricad again.
UNITS="lyrica-update.path lyrica-update.service lyrica-probation.service lyrica-rollback.service lyricad.service lyrica-caddy.service lyrica-tailscaled.service lyrica-searxng.service lyrica-kiwix.service"
if [ -d /run/systemd/system ]; then
  say "Stopping Lyrica's services..."
  # One by one, and only what is installed: given a unit that isn't there, systemctl does nothing for the others either.
  for u in $UNITS; do
    [ ! -f "/etc/systemd/system/$u" ] || systemctl disable --now --quiet "$u" || say "Couldn't stop $u."
  done
  if systemctl is-active --quiet lyricad; then
    say "lyricad is still running, so nothing was removed. Stop it (systemctl stop lyricad), then run this again." >&2
    exit 1
  fi
fi
for u in $UNITS; do rm -f "/etc/systemd/system/$u"; done
rm -f /etc/sysctl.d/60-lyrica.conf /etc/tmpfiles.d/lyrica-clients.conf
rm -rf /run/lyrica-clients
[ -d /run/systemd/system ] && systemctl daemon-reload

if command -v docker >/dev/null 2>&1; then
  docker rm -f lyrica-searxng >/dev/null 2>&1 || true
fi

say "Removing Lyrica's code, tools, updater, CLI and Caddy..."
# The whole prefix: releases, the bare repository, and tools/ with every
# program an operator installed there for the sandboxes.
rm -rf "$PREFIX" /etc/lyrica \
  /usr/local/lib/lyrica-update /usr/local/lib/lyrica-caddy.stamp /usr/local/lib/lyrica-wireproxy.stamp \
  /usr/local/bin/lyrica /usr/local/bin/lyrica-caddy /usr/local/bin/wireproxy \
  /usr/local/sbin/lyrica-kiwix-start /usr/local/sbin/lyrica-update \
  /usr/local/sbin/lyrica-snapshot /usr/local/sbin/lyrica-restore /usr/local/sbin/lyrica-rollback \
  /var/cache/lyrica-searxng /var/cache/lyrica-tailscale

DATA="/var/lib/lyrica /var/lib/lyrica-snapshots /var/lib/lyrica-update /var/lib/lyrica-caddy /var/lib/lyrica-tailscale /var/lib/lyrica-kiwix"
if [ "$PURGE" = yes ]; then
  say "Deleting Lyrica's data, the snapshots, Caddy's certificates, its Tailscale node and the ZIM files..."
  # shellcheck disable=SC2086
  rm -rf $DATA
  for u in lyrica lyrica-build lyrica-caddy; do userdel "$u" 2>/dev/null || true; done
  for g in lyrica-caddy lyrica-clients; do groupdel "$g" 2>/dev/null || true; done
  say "Done. Lyrica's node is still listed in your tailnet's admin console, and the deploy key in the repository on GitHub if you added one: remove those by hand."
else
  say "Done. Kept, since they hold Lyrica's data or were not installed by install.sh:"
  for d in $DATA; do [ -e "$d" ] && say "  $d"; done
  say "  the lyrica, lyrica-build and lyrica-caddy users, and the lyrica-clients group"
  # Not $0: it may be the installed copy, which is gone now.
  say "To delete those too, run daemon/deploy/uninstall.sh --purge from a checkout of the repository; copy /var/lib/lyrica first if anyone may want their memories back."
fi
say "apt packages (bubblewrap, gocryptfs, passt, nftables, Node, tailscale, kiwix-tools, ...) stay; remove them with apt only if nothing else uses them."
