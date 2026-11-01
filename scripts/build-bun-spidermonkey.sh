#!/usr/bin/env bash
# Compose an experimental SpiderMonkey side with a generic untagged common core.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
source "$root/env.sh"
cd "$root"
: "${SPIDERMONKEY_NATIVE_DIR:?Set SPIDERMONKEY_NATIVE_DIR to a parent-admitted N1 input directory}"
: "${SPIDERMONKEY_ENGINE_BUILD_DIR:?Set SPIDERMONKEY_ENGINE_BUILD_DIR to a private output directory}"
: "${BUN_CORE_BUILD_DIR:?Set BUN_CORE_BUILD_DIR to a private output directory}"
bun scripts/spidermonkey-side-core-receipt.ts verify-native "$SPIDERMONKEY_NATIVE_DIR"
inputs=$(mktemp "$TMPDIR/bun-spidermonkey-side-inputs-XXXXXX")
trap 'rm -f -- "$inputs"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
bun scripts/spidermonkey-side-core-receipt.ts inputs "$root" "$SPIDERMONKEY_NATIVE_DIR" > "$inputs"
scripts/build-bun-core.sh
scripts/build-engine-spidermonkey.sh
mkdir -p dist
bun scripts/spidermonkey-side-core-receipt.ts tag-core "$BUN_CORE_BUILD_DIR/bun-core.wasm" dist/bun-spidermonkey.wasm
cp "$SPIDERMONKEY_ENGINE_BUILD_DIR/engine.wasm" dist/spidermonkey-engine.wasm
bun scripts/spidermonkey-side-core-receipt.ts write-pair dist/bun-spidermonkey.wasm dist/spidermonkey-engine.wasm "$inputs"
