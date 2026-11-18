# JSC Proxy get forwarding

`Source/JavaScriptCore/runtime/ProxyObject.cpp` in `jsc/webkit-wasi.patch`, Bun's WebKit fork at `3d3257150c40a1aabdc5f8b48d5b33d0413674cb`. Class **Port**. The two extracted helpers adapt the original default-read and trap-call bodies from that file. No separate original adapter is introduced.

## Problem and scope

Reading through nested Proxies with no `get` trap repeatedly entered native property lookup. On Linux WebKit with a 512 KiB host stack, that path trapped even though the existing guest soft recursion guard ran. This unit removes recursion only between consecutive Proxy targets during `[[Get]]`. Other Proxy operations, actual JavaScript traps, Proxy handlers and ordinary-object to Proxy prototype alternation keep their existing native paths.

## Implementation

The WASI path walks one current Proxy at a time. Each level captures its target, checks revocation and looks up its own handler trap with its own cache. A present trap receives that target, the original key and the original receiver. Only an actual trap result is checked against that target's invariants. A final non-Proxy target uses the original `PropertySlot(receiver, Get)` lookup. Non-WASI builds retain recursive forwarding through the extracted helpers.

The original 512-byte entry reservation and soft guard remain. Each forward uses the same `WASM_RESERVE_STACK(512)` macro followed by the same soft guard. Its `__builtin_alloca` allocation lasts until the function returns, so charges accumulate without adding host frames. There is no chain-count cap or budget change. Compiler epilogues restore the entry stack pointer on every ordinary return, including guest exceptions.

Captured handlers and fresh trap functions use `EnsureStillAliveScope` across nested execution. Their liveness is preserved for the existing pointer-spilling finalizer even when a handler getter revokes its Proxy. Stable target links alone do not prove those values remain alive.

## Checks

`checks/native-proxy-get-forwarding.json` owns the semantic fixture. It checks explicit receivers, lookup order, repeated-read cache mutation, revocation, fresh traps with nested GC, target invariants, keys, callable targets, native reentry, two 200000-deep caught errors and successful reads after each failure. The original `stack-getter-headroom` assertions remain unchanged. The embedding gate runs the new fixture on its actual guest pair.

The finalized split and shared-group products must show a decrement from the evolving stack pointer on every forward and restoration on every return. The existing CLoop frame floor of 4896 bytes and ceiling of 328 value slots remain unchanged. Real VM and Linux browser results are recorded with the implementation PR. No broader Proxy safety claim follows from these checks.
