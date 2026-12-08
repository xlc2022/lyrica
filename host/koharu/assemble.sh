#!/bin/sh
# Turns a Koharu source tree (the commit KOHARU_COMMIT in the Dockerfile) into
# Headless Koharu's workspace, in place: the desktop app, Sentry, MCP, the LLM and
# diffusion crates and Koharu's downloading runtime are removed, our patches
# applied, our runtime and server added, and our Cargo.lock put in. Run by the
# Dockerfile; also by hand to rebuild the lock or the patches:
#   host/koharu/assemble.sh /path/to/koharu
set -eu
here=$(cd "$(dirname "$0")" && pwd)
cd "$1"
rm -rf crates/koharu crates/koharu-desktop crates/koharu-sentry crates/koharu-agent \
  crates/koharu-canvas crates/koharu-psd crates/koharu-llm crates/koharu-llama crates/koharu-llama-sys \
  crates/koharu-diffusion crates/koharu-diffusion-sys crates/koharu-runtime packages .github \
  crates/koharu-pipeline/examples \
  crates/koharu-pipeline/src/stages/translate/conversation.rs \
  crates/koharu-pipeline/src/stages/translate/model.rs \
  crates/koharu-pipeline/src/stages/translate/turn.rs \
  crates/koharu-ml/src/flux3_klein crates/koharu-ml/src/qwen_image \
  crates/koharu-config/src/secrets.rs
for patch in "$here"/patches/*.patch; do
  git apply --whitespace=nowarn "$patch"
done
cp -r "$here/runtime" crates/koharu-runtime
cp -r "$here/server" crates/koharu-headless
cp -r "$here/textfind" crates/koharu-textfind
cp "$here/Cargo.lock" Cargo.lock
# What must never come back: Sentry, the app shell, the hub client and the
# keyring-backed secrets.
if grep -Eq '^name = "(sentry|sentry-core|tauri|cef|hf-hub|reqwest|keyring|age)"$' Cargo.lock; then
  echo "assemble.sh: a removed dependency is back in Cargo.lock" >&2
  exit 1
fi
