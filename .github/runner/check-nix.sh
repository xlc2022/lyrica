#!/usr/bin/env bash
# Run the two checks together. Both use the same Nix daemon and build locks.
set -euo pipefail
features=(--extra-experimental-features "nix-command flakes")
log="$RUNNER_TEMP/flake-check.log"
: >"$log"
timeout --kill-after=30s 40m nix "${features[@]}" flake check -L >"$log" 2>&1 &
check=$!

# shellcheck disable=SC2317 # Called by the EXIT trap.
finish() {
  # A failed install or sandbox build must not wait out a cold flake build.
  if [[ -n ${check:-} ]]; then
    kill "$check" 2>/dev/null || true
    checked=0
    wait "$check" || checked=$?
  fi
  echo "::group::nix flake check (exit $checked)"
  cat "$log"
  echo "::endgroup::"
}
trap finish EXIT

.github/runner/npm-ci.sh
tools=$(nix "${features[@]}" build --no-link --print-out-paths .#sandbox-tools)
closure=$(nix "${features[@]}" build --no-link --print-out-paths .#sandbox-closure)
PATH="$tools/bin:$PATH" LYRICA_SANDBOX_TOOLS="$tools" LYRICA_SANDBOX_CLOSURE="$closure/store-paths" \
  npx vitest --run core/test/sandbox.test.ts -t "the sandbox with the NixOS tools|the browsers in the sandbox" || {
    tests=$?
    echo "::error::Sandbox tests failed (exit $tests)."
    exit "$tests"
  }

# Show where the remaining time goes without dumping thousands of build lines
# into the test output. Check for completion every second, not once a minute.
next=0
while kill -0 "$check" 2>/dev/null; do
  if (( SECONDS >= next )); then
    quiet=$(( $(date +%s) - $(stat -c %Y "$log") ))
    echo "Sandbox tests passed. Waiting for nix flake check (${SECONDS}s elapsed, last output ${quiet}s ago)."
    tail -n 2 "$log" | cut -c1-240 | sed 's/^/nix: /'
    next=$((SECONDS + 60))
  fi
  sleep 1
done
checked=0
wait "$check" || checked=$?
check=
case "$checked" in
  0) echo "Nix flake check passed." ;;
  124) echo "::error::Nix flake check exceeded 40 minutes. See the build log below." ;;
  *) echo "::error::Nix flake check failed (exit $checked). See the build log below." ;;
esac
exit "$checked"
