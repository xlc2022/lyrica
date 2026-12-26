#!/usr/bin/env bash
# host-api sees every prompt, so it may not start a connection anywhere:
# replies to connections made to it pass, everything it starts is dropped,
# both to other machines (FORWARD, through DOCKER-USER) and to this one
# (INPUT). DNS for outside names goes out from its namespace too, so it is
# dropped the same way. Docker never flushes DOCKER-USER, but a reboot or a
# firewall reload does, so lyrica-host-egress.service runs this before Docker
# starts, so no container runs without the rules (it creates DOCKER-USER if
# Docker hasn't yet). The internal networks have no route to other machines,
# but this one answers on each of their bridges: a second chain on INPUT drops
# what their containers start to it (INTERNAL_BRIDGES in .env, which
# install.sh writes once Docker has made them). Usage: egress.sh apply|remove [host-api address]
set -euo pipefail
cd "$(dirname "$0")"
ip=${2:-$(sed -n 's/^HOST_API_IP=//p' .env)}
[[ -n $ip ]] || { echo "egress.sh: no HOST_API_IP in host/.env" >&2; exit 1; }
chain=LYRICA-HOST-API inner=LYRICA-HOST-INNER
bridges=$(sed -n 's/^INTERNAL_BRIDGES=//p' .env 2>/dev/null || true)
case ${1:-apply} in
  apply)
    # At boot this runs before Docker, which binds host-api to LAN_ADDRESS: on a DHCP
    # machine the address may not be there yet, and the bind would fail. Wait for it.
    lan=$(sed -n 's/^LAN_ADDRESS=//p' .env 2>/dev/null || true)
    if [[ -n $lan ]] && command -v ip >/dev/null; then
      for _ in $(seq 60); do [[ $(ip -o addr show) == *" $lan/"* ]] && break; sleep 1; done
    fi
    # Before Docker starts, its chain may not exist yet: make it; Docker keeps it.
    iptables -N DOCKER-USER 2>/dev/null || true
    iptables -N "$chain" 2>/dev/null || iptables -F "$chain"
    iptables -A "$chain" -s "$ip" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
    iptables -A "$chain" -s "$ip" -j DROP
    for parent in DOCKER-USER INPUT; do
      iptables -C "$parent" -j "$chain" 2>/dev/null || iptables -I "$parent" 1 -j "$chain"
    done
    # On INPUT alone: containers on one bridge may reach each other through FORWARD.
    iptables -N "$inner" 2>/dev/null || iptables -F "$inner"
    for bridge in $bridges; do
      iptables -A "$inner" -i "$bridge" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
      iptables -A "$inner" -i "$bridge" -j DROP
    done
    iptables -C INPUT -j "$inner" 2>/dev/null || iptables -I INPUT 1 -j "$inner" ;;
  remove)
    for parent in DOCKER-USER INPUT; do iptables -D "$parent" -j "$chain" 2>/dev/null || true; done
    iptables -F "$chain" 2>/dev/null || true
    iptables -X "$chain" 2>/dev/null || true
    iptables -D INPUT -j "$inner" 2>/dev/null || true
    iptables -F "$inner" 2>/dev/null || true
    iptables -X "$inner" 2>/dev/null || true ;;
  *) echo "usage: egress.sh apply|remove" >&2; exit 2 ;;
esac
