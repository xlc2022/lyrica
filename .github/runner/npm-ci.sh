#!/usr/bin/env bash
# npm ci, building native addons against the headers that ship with Node.
# Without this, each addon's node-gyp downloads the headers into the shared
# ~/.cache/node-gyp. npm builds the addons at the same time, so one build
# could read a header file while another was still writing it, and fail.
set -euo pipefail
node_dir=$(dirname "$(dirname "$(node -p process.execPath)")")
if [[ ! -f $node_dir/include/node/common.gypi ]]; then
  echo "::error::Node's headers are missing from $node_dir/include/node."
  exit 1
fi
npm_package_config_node_gyp_nodedir="$node_dir" npm ci
