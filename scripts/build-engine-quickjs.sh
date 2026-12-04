#!/usr/bin/env bash
# Actual rquickjs shared module. The registered RUN entry owns the VM and application driver.
# Contract and provenance: docs/bun-patches/quickjs-shared-module.md.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
source env.sh
out=${QUICKJS_BUILD_DIR:?Set QUICKJS_BUILD_DIR to a lane-private build directory}
mkdir -p "$out"
out=$(cd "$out" && pwd)
export CARGO_TARGET_DIR="$out/target"
scratch=''
trap 'if [[ -n "$scratch" ]]; then rm -rf -- "$scratch"; fi' EXIT
# Let mktemp finish reporting ownership even when the whole build group is interrupted.
pending_exit=''
trap 'pending_exit=129' HUP
trap 'pending_exit=130' INT
trap 'pending_exit=143' TERM
allocated=$(trap '' HUP INT TERM; exec mktemp -d "$out/bun-quickjs-build-XXXXXX") || exit "${pending_exit:-$?}"
scratch=$allocated
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
if [[ -n "$pending_exit" ]]; then exit "$pending_exit"; fi
probe_tmpdir() (
  trap '' HUP INT TERM
  local probe
  probe=$(mktemp -d "$1/bun-quickjs-probe-XXXXXX") || return 1
  rmdir -- "$probe"
)
select_tmpdir() {
  local candidate=$1
  [[ -n "$candidate" ]] || return 1
  candidate=$(CDPATH= cd -- "$candidate" 2>/dev/null && pwd -P) || return 1
  probe_tmpdir "$candidate" 2>/dev/null || return 1
  export TMPDIR="$candidate"
}
select_tmpdir "${TMPDIR:-}" || export TMPDIR="$scratch"
guest_environment=$(bun "$root/scripts/guest-build-receipt.ts" environment)
eval "$guest_environment"
# QUICKJS_PROFILE=shared-group: the opt-in memory-group side (docs/shared-group-profile.md).
profile=${QUICKJS_PROFILE:-split}
link_profile=()
init_profile=()
explicit_profile=()
# Core functions the side's Rust std calls and then reads errno for (group-errno.c).
group_errno_wraps=()
case "$profile" in
  split) ;;
  shared-group)
    bun "$root/scripts/src/program-profile.ts" environment quickjs > /dev/null
    group_errno_wraps=(write writev clock_gettime getcwd)
    # The side declares the group address space, like its core (program-profile.ts sharedGroupSideLink).
    group_address_space=$(bun "$root/scripts/src/program-profile.ts" group-address-space)
    link_profile=(--shared-memory "--max-memory=$group_address_space")
    for name in "${group_errno_wraps[@]}"; do link_profile+=("--wrap=$name"); done
    init_profile=(-matomics -mbulk-memory -mmutable-globals)
    explicit_profile=(--group)
    ;;
  *) echo "error: unsupported QUICKJS_PROFILE $profile" >&2; exit 2 ;;
esac
profile_argument=()
[[ "$profile" == split ]] || profile_argument=("$profile")
engine_environment=$(bun "$root/scripts/guest-engine-receipt.ts" environment quickjs "${profile_argument[@]}")
eval "$engine_environment"
inputs=''
# QUICKJS_TRANSFER_FAULT=1: a validation side that refuses every allocation from a transfer's
# first detach on (crates/bunwasm-engine-quickjs/src/transfer_fault.rs). Never a release: like
# a smoke side it gets no receipt, so no program can be staged from it.
unreceipted=''
if [[ "${QUICKJS_SMOKE_EXPORTS:-0}" == 1 ]]; then unreceipted='smoke exports'; fi
# shellcheck source=scripts/src/transfer-fault.sh
source "$root/scripts/src/transfer-fault.sh"
select_transfer_fault QUICKJS_TRANSFER_FAULT
if [[ $transfer_fault == 1 ]]; then unreceipted='a transfer-fault side'; fi
if [[ -n "$unreceipted" ]]; then
  if [[ -e "$out/engine.wasm.engine.json" ]]; then
    echo "error: use a separate QUICKJS_BUILD_DIR for $unreceipted" >&2
    exit 1
  fi
else
  inputs="$scratch/inputs.json"
  bun "$root/scripts/guest-engine-receipt.ts" inputs quickjs "${profile_argument[@]}" > "$inputs"
  if [[ -e "$out/engine.wasm" || -e "$out/engine.wasm.engine.json" ]]; then
    bun "$root/scripts/guest-engine-receipt.ts" verify "$out/engine.wasm" "$inputs"
    printf 'QuickJS engine: verified unchanged origin %s\n' "$out/engine.wasm"
    exit 0
  fi
fi
sysroot=$("$RUSTC" --print sysroot)
"$GUEST_CARGO" fetch --locked --offline --manifest-path "$sysroot/lib/rustlib/src/rust/library/Cargo.toml" --target wasm32-wasip1
# Dep-info paths are relative to the repository root, whatever Cargo configuration says.
CARGO_BUILD_DEP_INFO_BASEDIR="$root" "$GUEST_CARGO" build --locked --offline -Zbuild-std=std,panic_abort --release --target wasm32-wasip1 \
  -j "${CARGO_BUILD_JOBS:-4}" -p bunwasm-engine-quickjs
if [[ -n "$inputs" ]]; then
  # The receipt lists its inputs before the build; the archive's dep-info proves that list complete.
  # It runs before the side exists, so a failure leaves no unreceipted side to block a retry.
  bun "$root/scripts/guest-engine-receipt.ts" coverage "$inputs" "$CARGO_TARGET_DIR"
fi
"$CC_wasm32_wasip1" --target=wasm32-wasip1 --sysroot="$BUN_WASM_SYSROOT" -fPIC "${init_profile[@]}" -O2 -fno-builtin-malloc -fno-builtin-free \
  -DENGINE_CTOR_VALUE=quickjs_ctor_value -c "$root/scripts/src/engine-init.c" -o "$out/engine-init.o"
archive="$CARGO_TARGET_DIR/wasm32-wasip1/release/libbunwasm_engine_quickjs.a"
group_objects=()
if [[ ${#group_errno_wraps[@]} -gt 0 ]]; then
  "$CC_wasm32_wasip1" --target=wasm32-wasip1 --sysroot="$BUN_WASM_SYSROOT" -fPIC "${init_profile[@]}" -O2 \
    -c "$root/crates/bunwasm-engine-quickjs/group-errno.c" -o "$out/group-errno.o"
  group_objects=("$out/group-errno.o")
  # shellcheck source=scripts/src/group-errno-wraps.sh
  source "$root/scripts/src/group-errno-wraps.sh"
  check_group_errno_wraps "$archive" "$out" "${group_errno_wraps[@]}"
fi
exports=(quickjs_ctor_value __stack_pointer __wasm_call_ctors quickjs_memory_telemetry quickjs_memory_telemetry_refresh)
if [[ "${QUICKJS_SMOKE_EXPORTS:-0}" == 1 ]]; then
  exports+=(quickjs_helpers_smoke quickjs_link_smoke quickjs_rust_alloc quickjs_rust_free quickjs_rust_realloc
    quickjs_stack_reenter quickjs_interrupt_smoke quickjs_stack_guard_smoke)
else
  exports+=(quickjs_register quickjs_run)
fi
args=()
for name in "${exports[@]}"; do args+=("--export=$name"); done
args+=("${transfer_fault_wraps[@]}")
"$WASI_SDK_PATH/bin/wasm-ld" --shared "${link_profile[@]}" --Bsymbolic --no-export-dynamic --gc-sections --no-entry \
  --import-memory=env,memory --import-table --allow-undefined "${args[@]}" \
  -o "$out/engine.implicit.wasm" "$out/engine-init.o" "${group_objects[@]}" "$archive"
# No wasm-opt, unlike the core and the JSC side: QuickJS's stack reservations are sized against
# these host frames (docs/stack-limits.md), and even -O1 lets deep recursion trap the host stack.
node "$root/scripts/src/engine-explicit-init.ts" quickjs "$out/engine.implicit.wasm" "$out/engine.named.wasm" "${explicit_profile[@]}"
# The shipped side drops the name section; engine.named.wasm keeps it for profilers.
bun "$root/scripts/wasm-name-sections.ts" strip "$out/engine.named.wasm" "$out/engine.wasm"
wasm-tools validate "$out/engine.wasm"
if [[ -n "$inputs" ]]; then
  bun "$root/scripts/guest-engine-receipt.ts" write "$out/engine.wasm" "$inputs"
fi
