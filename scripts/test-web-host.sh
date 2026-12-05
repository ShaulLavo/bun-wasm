#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
browser_test() { node "$root/scripts/run-with-timeout.mts" "${BROWSER_TEST_TIMEOUT_SECONDS:-300}" "$@"; }
phase="${1:-all}"
case "$phase" in --setup|--unit|--browser|--smoke|all) ;; *) echo "usage: $0 [--setup|--unit|--browser|--smoke]" >&2; exit 2 ;; esac

if [[ "$phase" != --browser && "$phase" != --smoke ]]; then
  # Release archives already contain prepared Node modules and network assets.
  (cd "$root" && bun "$root/scripts/ci-install.ts" --frozen-lockfile --ignore-scripts)
  (cd "$root/web" && bun "$root/scripts/ci-install.ts" --frozen-lockfile --ignore-scripts)
  (cd "$root/sandbox" && bun "$root/scripts/ci-install.ts" --frozen-lockfile --ignore-scripts)
  [[ "$phase" != --setup ]] || exit 0
  (
    cd "$root/web"
    node_modules/.bin/tsc -p ../crates/bunwasm-runtime/tsconfig.json &
    pid_runtime_tsc=$!
    bun run check &
    pid_web_tsc=$!
    node_modules/.bin/tsc -p tests/engine-interruption.tsconfig.json &
    pid_interrupt_tsc=$!
    (cd "$root/sandbox" && bun run check) &
    pid_sandbox_tsc=$!
    PYTHONDONTWRITEBYTECODE=1 python3 ../scripts/test-bun-suite.py ProvenanceTests &
    pid_provenance=$!
    (
      cd "$root"
      if [[ -n "${ARTIFACT_SIZE_OUTPUT:-}" ]]; then
        bun scripts/runtime-size.ts --json > "$ARTIFACT_SIZE_OUTPUT"
      else
        bun scripts/runtime-size.ts
      fi
    ) &
    pid_size=$!
    status=0
    for pid in "$pid_runtime_tsc" "$pid_web_tsc" "$pid_interrupt_tsc" "$pid_sandbox_tsc" "$pid_provenance" "$pid_size"; do
      wait "$pid" || status=1
    done
    ((status == 0)) || exit "$status"
    bun ../scripts/test-checks.ts web
    if [[ "${BUN_WASM_TEST_JOBS:-1}" -gt 1 ]]; then
      bun scripts/run-unit-tests.ts
    else
      # Bun's 5 second default limit is a speed judgment on a busy machine; this only catches a hang.
      bun run test --timeout 60000
    fi
  )
fi

if [[ "$phase" != --unit ]]; then
  cd "$root/web"
  export SMOKE_PORT="${SMOKE_PORT:-4179}"
  listeners=$(ss -H -ltn "sport = :$SMOKE_PORT")
  test -z "$listeners"
  if [[ "$phase" != --smoke ]]; then
    browser_test bun ../scripts/test-checks.ts web-browser
  fi
  browser_test bun run test:browser
  browser_test env SPLIT_SMOKE_PORT="${SPLIT_SMOKE_PORT:-4180}" bun tests/browser-splitting.mjs
  browser_test env PLAYWRIGHT="$root/web/node_modules/playwright/index.mjs" node ../scripts/test-native-stream-interop.mjs
  browser_test env FS_SMOKE_PORT="${FS_SMOKE_PORT:-4181}" bun tests/browser-filesystem.ts
  browser_test env PERSIST_SMOKE=1 PERSIST_STORAGE=indexeddb PERSISTENCE_PORT="${PERSISTENCE_PORT:-4182}" bun tests/browser-persistence.ts chromium
  browser_test env PERSIST_SMOKE=1 PERSIST_STORAGE=opfs PERSISTENCE_PORT="${PERSISTENCE_PORT:-4182}" bun tests/browser-persistence.ts chromium
  browser_test env EDITOR_PORT="${EDITOR_PORT:-4183}" bun tests/browser-editor.ts chromium
fi
