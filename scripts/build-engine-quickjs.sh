#!/usr/bin/env bash
# Actual rquickjs shared module. The registered RUN entry owns the VM and application driver.
# Contract and provenance: docs/bun-patches/quickjs-shared-module.md.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
source env.sh
guest_environment=$(bun "$root/scripts/guest-build-receipt.ts" environment)
eval "$guest_environment"
out=${QUICKJS_BUILD_DIR:?Set QUICKJS_BUILD_DIR to a lane-private build directory}
mkdir -p "$out"
out=$(cd "$out" && pwd)
export CARGO_TARGET_DIR="$out/target"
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
trap 'if [[ -n "$inputs" ]]; then rm -f -- "$inputs"; fi' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
if [[ "${QUICKJS_SMOKE_EXPORTS:-0}" == 1 ]]; then
  if [[ -e "$out/engine.wasm.engine.json" ]]; then
    echo 'error: use a separate QUICKJS_BUILD_DIR for smoke exports' >&2
    exit 1
  fi
else
  inputs=$(mktemp "$TMPDIR/bun-quickjs-engine-inputs-XXXXXX")
  bun "$root/scripts/guest-engine-receipt.ts" inputs quickjs "${profile_argument[@]}" > "$inputs"
  if [[ -e "$out/engine.wasm" || -e "$out/engine.wasm.engine.json" ]]; then
    bun "$root/scripts/guest-engine-receipt.ts" verify "$out/engine.wasm" "$inputs"
    printf 'QuickJS engine: verified unchanged origin %s\n' "$out/engine.wasm"
    exit 0
  fi
fi
sysroot=$("$RUSTC" --print sysroot)
"$GUEST_CARGO" fetch --locked --offline --manifest-path "$sysroot/lib/rustlib/src/rust/library/Cargo.toml" --target wasm32-wasip1
"$GUEST_CARGO" build --locked --offline -Zbuild-std=std,panic_abort --release --target wasm32-wasip1 \
  -j "${CARGO_BUILD_JOBS:-4}" -p bunwasm-engine-quickjs
"$CC_wasm32_wasip1" --target=wasm32-wasip1 --sysroot="$BUN_WASM_SYSROOT" -fPIC "${init_profile[@]}" -O2 -fno-builtin-malloc -fno-builtin-free \
  -DENGINE_CTOR_VALUE=quickjs_ctor_value -c "$root/scripts/src/engine-init.c" -o "$out/engine-init.o"
archive="$CARGO_TARGET_DIR/wasm32-wasip1/release/libbunwasm_engine_quickjs.a"
# Diagnostic variant: the stack guard trace glue, linked by wrapping core imports and runtime calls
# (docs/bun-patches/quickjs-stack-guard-trace.md); the Rust archive is unchanged.
"$CC_wasm32_wasip1" --target=wasm32-wasip1 --sysroot="$BUN_WASM_SYSROOT" -fPIC "${init_profile[@]}" -O2 \
  -I "$root/third_party/rquickjs-sys/quickjs" \
  -c "$root/crates/bunwasm-engine-quickjs/stack-guard-trace.c" -o "$out/stack-guard-trace.o"
read -r -a guard_trace_link <<< "$(bun "$root/scripts/src/program-profile.ts" guard-trace-wraps)"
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
"$WASI_SDK_PATH/bin/wasm-ld" --shared "${link_profile[@]}" "${guard_trace_link[@]}" --Bsymbolic --no-export-dynamic --gc-sections --no-entry \
  --import-memory=env,memory --import-table --allow-undefined "${args[@]}" \
  -o "$out/engine.implicit.wasm" "$out/engine-init.o" "$out/stack-guard-trace.o" "${group_objects[@]}" "$archive"
node "$root/scripts/src/engine-explicit-init.ts" quickjs "$out/engine.implicit.wasm" "$out/engine.wasm" "${explicit_profile[@]}"
wasm-tools validate "$out/engine.wasm"
if [[ -n "$inputs" ]]; then
  bun "$root/scripts/guest-engine-receipt.ts" write "$out/engine.wasm" "$inputs"
fi
