#!/bin/bash
# The same read-only browser layout for the Debian installer and Linux tests.
set -euo pipefail
SRC=$(cd "$(dirname "$0")/.." && pwd)
TOOLS=${1:-/opt/lyrica/tools}
install -d -m 0755 "$TOOLS/bin" "$TOOLS/lib"
PW_VERSION=$(jq -r '.devDependencies["@playwright/test"]' "$SRC/web/package.json")
npx -y "playwright@$PW_VERSION" install-deps firefox >/dev/null
bash "$SRC/tools/camoucat/install.sh" "$TOOLS"

BROWSERS=$TOOLS/lib/chromium

if [ "$(cat "$BROWSERS/version" 2>/dev/null)" != "$PW_VERSION" ]; then
  echo "Installing headless Chromium for screenshots..."
  PLAYWRIGHT_BROWSERS_PATH=$BROWSERS npx -y "playwright@$PW_VERSION" install --with-deps chromium-headless-shell >/dev/null \
    || exit 1
  SHELL_BIN=$(find "$BROWSERS" -type f \( -name headless_shell -o -name chrome-headless-shell \) -perm -u+x | sort -V | tail -1)
  [ -n "$SHELL_BIN" ] || { echo "Chromium missing in $BROWSERS" >&2; exit 1; }
  ln -sfn "$SHELL_BIN" "$TOOLS/bin/chromium-headless-shell"
  printf '%s\n' "$PW_VERSION" >"$BROWSERS/version"
fi
