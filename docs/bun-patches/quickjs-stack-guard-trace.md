# QuickJS stack guard trace (diagnostic variant)

Class **Host feature**, diagnostic only. The upstream source is QuickJS-ng in
rquickjs-sys 0.13.0. The local files are `third_party/rquickjs-sys/quickjs/quickjs.c`
and `quickjs.h`. This change is written against bun-wasm tree
`7bfa26c21622c98dca4365599578726e009c832d` (synthetic commit `0def720c`), where
`quickjs.c` is blob `93f9bb02` and `quickjs.h` is blob `eff75cf2`. It is a separately
labelled diagnostic variant of that pair, not the qualified pair, and it does not
change any refusal threshold.

Twenty-three guards throw the same `RangeError: Maximum call stack size exceeded`: the
native budget at each C entry, the frame-stack limit, the parsers, module linking,
serialization, JSON and proxies. The error then gets its stack from a JavaScript
callback that the same guard refuses when the native budget is spent, so the error
keeps no frames. Nothing recorded which guard refused or what was running.

## Engine (quickjs.c, quickjs.h)

`JS_ThrowStackOverflow` becomes a macro that passes `__LINE__` minus
`JS_BUNWASM_GUARD_LINE_SHIFT` (11, the lines this change adds above the first guard)
to `js_throw_stack_overflow_at`. No guard is edited, and a reported site is a line of
the unchanged source. `scripts/check-quickjs-stack-guard-sites.ts` binds both exact
blobs, the real macro expansion and shift, and exactly the 23 guard/function pairs in
`scripts/fixtures/quickjs-stack-guard-sites.json`; any source edit must regenerate
and review that table.

While the trace is off, a refusal does one extra null test and the `stack` getter one
extra load. Once `JS_bunwasm_EnableStackGuardTrace` turns it on (it is never turned
off before the runtime is freed), each refusal appends one fixed-size event before the
error object exists, without calling JavaScript or the allocator: the guard line, the
native bytes in use where the observer sampled them (below the guard, so this is
observer-time shadow-stack use, not the exact use at the refusing comparison or the
host's headroom), the budget, frame-stack bytes live, committed and allowed, live
activations by how they were entered, and the newest six frames by printable-ASCII
name, file tail, line and column. A refusal while a stack is being formatted is its
own `format-throw` kind.

The first eight RangeErrors a refusal throws are kept by reference and never replaced.
A read of one's stack through the native getter appends a `stack-read` event naming
that refusal and the reader's frames, at most eight per error. A read identifies an
object, not a fatal error: attribution needs the reader path, the process and the
diagnostic output tied to the actual exit.

Every loss of information is a sticky invalid bit that only freeing the runtime
clears, and that taking events never clears: event loss to the sixteen-event buffer,
a ninth error or read, a refusal that left no RangeError to keep, a live frame
without a function, a frame walk that stopped at its 1,024-frame bound, and a
saturated counter. No limit was widened for this.

`JS_bunwasm_TakeStackGuardEvents` moves events into caller storage with a status;
`JS_bunwasm_StackGuardPending` is true while events wait or the bits changed.
`JS_bunwasm_GetErrno`/`SetErrno` let the writer restore errno. `JSRuntime` gains one
pointer as its last member. quickjs.c asserts the record layout, which the Rust
bindings assert again for both targets.

## Glue (crates/bunwasm-engine-quickjs/stack-guard-trace.c)

An original adapter. `scripts/build-engine-quickjs.sh` links it into the QuickJS side
with `--wrap` for `bun_core_dispatch`, `bun_core_idle`, `bun_core_poll`,
`bun_core_exit`, `JS_NewRuntime` and `JS_FreeRuntime` (`QUICKJS_GUARD_TRACE_WRAPS` in
`scripts/src/program-profile.ts`, recorded in the side's receipt). The Rust engine
source is unchanged: an earlier Rust drain changed ThinLTO inlining enough to grow
`CoreClient::call`'s shadow-stack frame, so it was replaced by this object, and only
the targets of those calls move.

The trace starts when `BUN_WASM_QUICKJS_STACK_GUARD_TRACE` is exactly `1` at runtime
creation, before any JavaScript. A failed start is reported, never an untraced run.
Before each wrapped crossing the glue writes the waiting events to stderr as
`[bunwasm-stack-guard] {json}` lines and ends the drain with a `checkpoint` record;
before a direct exit it writes an `end` record. It runs out of line and returns
before the real import, calls no JavaScript, leaves the pending exception alone,
allocates nothing, and restores errno. Short and interrupted writes are retried; a
write that fails, or makes no progress eight times in a row, latches an output bit,
after which only checkpoint and end records are attempted, each on a new line.

A reader trusts a stream only with an enabled `start` record, a final valid
`checkpoint` or `end` record, and a normal process ending: every normal ending
crosses a wrapped import after the last JavaScript ran.

## Checks

- `scripts/check-quickjs-stack-guard-trace.ts` (native contract test
  `stack_guard_trace_native_contracts`): unchanged, off and on engines refuse at the
  same asserted depth at 36 and 256 KiB; guard kinds, formatter separation, an
  incidental caught-and-read error against a separately reported one, a frame-stack
  refusal inside the walk bound; the C layout; disposable negative controls for each
  invalid bit; and the glue's opt-in, sink failures, errno, pending exception,
  reentry and pre-exit end record.
- `scripts/quickjs-stack-guard-trace.test.ts` (`checks/web-quickjs-stack-guard-trace.json`):
  the site table, the glue/link wrap binding, and the static gate's controls (unmodified and moved-data
  modules pass; changed literals, changed data, unproven addresses, off-operand sizes and a wrapper
  holding a shadow-stack frame across the real call fail).
- `scripts/compare-quickjs-guard-trace-wasm.ts`: the static gate on the produced side
  against the original, with relocation normalization and enumerated differences.
  Initialized bytes without a proven object relocation must keep their region-relative
  position. Equal bytes elsewhere are insufficient; unanchored relocation words fail closed.

## Classification

| Patch or source | Class | Change |
| --- | --- | --- |
| `quickjs.c`: `JSRuntime`, `JS_ThrowStackOverflow`, `JS_FreeRuntime`, `js_error_get_stack`, new code at the end | Host feature | Record each refusal at its guard and each read of a kept error's stack, with sticky invalidity. |
| `quickjs.h`: event, frame and status layout, five functions | Host feature | Fixed-layout readout without JS values. |
| `third_party/rquickjs-sys/src/bindings/{wasm32-wasip1,x86_64-unknown-linux-gnu}.rs` | Host feature | Bindgen-form declarations and layout assertions; no Rust caller. |
| `crates/bunwasm-engine-quickjs/stack-guard-trace.c`, `scripts/build-engine-quickjs.sh`, `scripts/src/program-profile.ts`, `scripts/guest-core-receipt.ts` | Original adapter | Opt-in, drain and records at the side's core crossings, linked by wrapping. |
| `scripts/check-quickjs-stack-guard-*.ts`, `scripts/compare-quickjs-guard-trace-wasm.ts`, `scripts/fixtures/quickjs-stack-guard-*` | Original test adapter | Host controls, source binding and the Wasm static gate. |

[Existing QuickJS patches](quickjs.md). [Wasm stack guards](wasm-stack-guards.md).
