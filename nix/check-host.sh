#!/usr/bin/env bash
# Checks a NixOS host running services.lyrica (docs/daemon.md, "On NixOS"). Run as root
# after the setup page (or `lyrica admin init`). Prints one line per
# check and "All checks passed." at the end, or stops at the first failure.
set -uo pipefail
ok() { printf 'ok    %s\n' "$1"; }
bad() { printf 'FAIL  %s\n' "$1" >&2; exit 1; }

[ "$(id -u)" = 0 ] || bad "run as root"
systemctl is-active --quiet lyrica-caddy && ok "lyrica-caddy is running" || bad "lyrica-caddy isn't running: journalctl -u lyrica-caddy"
systemctl is-active --quiet lyricad && ok "lyricad is running" || bad "lyricad isn't running: journalctl -u lyricad"
[ -x /nix/var/nix/profiles/lyrica/bin/lyrica ] && ok "the lyrica profile points at $(readlink -f /nix/var/nix/profiles/lyrica)" || bad "no /nix/var/nix/profiles/lyrica: journalctl -u lyricad | grep lyrica-nixos-start"
systemctl is-active --quiet lyrica-update.path && ok "lyrica-update.path is watching for Updates" || bad "lyrica-update.path isn't active: Update won't run"
if systemctl cat lyrica-tailscaled >/dev/null 2>&1; then
  ts=$(systemctl show -p Environment --value lyricad | tr ' ' '\n' | sed -n 's/^PATH=//p' | tr ':' '\n' | while read -r d; do [ -x "$d/tailscale" ] && echo "$d/tailscale" && break; done)
  [ -n "$ts" ] || bad "tailscale isn't on lyricad's PATH"
  runuser -u lyrica -- "$ts" --socket /run/lyrica-tailscale/tailscaled.sock status --json --peers=false >/dev/null 2>&1 \
    && ok "lyrica-tailscaled answers lyrica on its socket" || bad "lyrica-tailscaled doesn't answer: journalctl -u lyrica-tailscaled"
fi
pid=$(systemctl show -p MainPID --value lyricad)
grep -q '^NoNewPrivs:[[:space:]]*0' "/proc/$pid/status" && ok "lyricad has NoNewPrivs 0" || bad "lyricad has NoNewPrivs set: homes and sandboxes won't work"
[ -u /run/wrappers/bin/fusermount3 ] && ok "fusermount3 is setuid" || bad "/run/wrappers/bin/fusermount3 isn't setuid"
[ -S /run/lyrica-caddy/admin.sock ] && ok "Caddy's admin socket exists" || bad "no /run/lyrica-caddy/admin.sock"
tools=$(systemctl show -p Environment --value lyricad | tr ' ' '\n' | sed -n 's/^LYRICA_SANDBOX_TOOLS=//p')
[ -d "$tools/bin" ] && ok "sandbox tools at $tools" || bad "LYRICA_SANDBOX_TOOLS isn't set on lyricad"
out=$(runuser -u lyrica -- "$tools/bin/bwrap" --unshare-all --die-with-parent --ro-bind /nix/store /nix/store \
  --ro-bind "$tools" /usr --symlink usr/bin /bin --proc /proc --dev /dev -- /bin/sh -c 'echo sandbox-ok' 2>&1)
[ "$out" = sandbox-ok ] && ok "a sandbox runs as lyrica" || bad "bwrap as lyrica failed: $out"
out=$(runuser -u lyrica -- "$tools/bin/pasta" --config-net -- "$tools/bin/true" 2>&1) && ok "pasta runs as lyrica" || bad "pasta as lyrica failed: $out"
# Only the current run: an earlier run in the same boot may have failed before a fix.
run=$(systemctl show -p InvocationID --value lyricad)
if journalctl -u lyricad _SYSTEMD_INVOCATION_ID="$run" --no-pager | grep -q "network is off for every thread"; then
  bad "the self-test failed: journalctl -u lyricad _SYSTEMD_INVOCATION_ID=$run | grep 'network is off'"
fi
ok "the self-test hasn't refused network (it runs at unlock)"
port=$(systemctl show -p ExecStart --value lyricad | sed -n 's/.* --port \([0-9][0-9]*\).*/\1/p')
[ -n "$port" ] || bad "lyricad's unit names no --port"
"$tools/bin/curl" -fsS -o /dev/null "http://127.0.0.1:$port/" && ok "lyricad answers on 127.0.0.1:$port" || bad "nothing answers on 127.0.0.1:$port"
if [ -f /var/lib/lyrica/searxng-address ]; then
  "$tools/bin/curl" -fsS -o /dev/null "$(cat /var/lib/lyrica/searxng-address)/healthz" && ok "SearXNG answers for web search" || bad "SearXNG doesn't answer: journalctl -u uwsgi -u searx-init"
fi
if [ -f /var/lib/lyrica/kiwix-address ]; then
  "$tools/bin/curl" -fsS -o /dev/null "$(cat /var/lib/lyrica/kiwix-address)/catalog/v2/entries" && ok "kiwix-serve answers for offline Wikipedia" || bad "kiwix-serve doesn't answer: journalctl -u lyrica-kiwix"
fi
if systemctl cat lyrica-mcp-nixos >/dev/null 2>&1; then
  env=$(systemctl show -p Environment --value lyrica-mcp-nixos | tr ' ' '\n')
  mcp="http://$(echo "$env" | sed -n 's/^MCP_NIXOS_HOST=//p'):$(echo "$env" | sed -n 's/^MCP_NIXOS_PORT=//p')/mcp"
  # Any HTTP answer will do: a bare GET is refused by the protocol, but only a connection refusal fails.
  "$tools/bin/curl" -sS -o /dev/null "$mcp" && ok "mcp-nixos answers at $mcp" || bad "mcp-nixos doesn't answer at $mcp: journalctl -u lyrica-mcp-nixos"
fi
echo "All checks passed."
