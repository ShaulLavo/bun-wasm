# SpiderMonkey host integration

SpiderMonkey host integration is source-only work. Native hello has not passed,
and these fixtures do not establish G3 or G4 runtime acceptance. The host selection
changes are held for integration after the normal publication contract is reviewed.

## Selection contract

SpiderMonkey uses one paired engine kind, `spidermonkey`. Its core is
`bun-spidermonkey.wasm`, and its companion is `spidermonkey-engine.wasm` in the same
directory. A mismatched tag, wrong companion initializer profile, or missing
companion is an error. Neither host substitutes QuickJS or the Browser engine.

The pending host changes add the executable directory
`/opt/bun/spidermonkey/bin`, browser selection through `?engine=spidermonkey`,
the optional web build input `SPIDERMONKEY_WASM`, and the Node fixture-host option
`--engine spidermonkey=PATH`. They do not change the default engine or engine menu.

## Child environments

`interp` and `pbl` are interpreter tiers, not engine kinds. Each launch supplies
`BUN_WASM_SPIDERMONKEY_TIER=interp` or `BUN_WASM_SPIDERMONKEY_TIER=pbl` in that child's
environment. Concurrent children may select different tiers while sharing the
same compiled core and companion. No host-wide environment mutation selects a tier.
The native engine owns tier validation and context initialization.

## Telemetry contract

The host identifies SpiderMonkey snapshots with `engine: "spidermonkey"`.
Unavailable heap, buffer, and engine counters stay unknown, not zero. Core capacity
and existing allocator counters keep their existing meaning. This work adds no
telemetry ABI, memory cap, GC policy, or observer wrapper.

## Source-only checks

The feature-owned quality manifest discovers
`scripts/spidermonkey-host-plumbing.test.ts`. Its tiny executable pair uses the real
package preparation, Node linker, browser loader, and engine-qualified child
registry. The companion initialization writes `42` into core memory. The tests
read that value before and after initialization, rather than treating a successful
compile as execution evidence. A concurrent worker probe observes separate
`interp` and `pbl` environment values on the same paired module. This proves
host environment isolation, not selection of a real Mozilla interpreter tier.

These tests do not contain Mozilla code or execute SpiderMonkey. Full native
hello, module, CommonJS, serve, spawn, both-tier semantics, and browser runtime
fixtures remain separate gates. They require a corrected G3 runtime and freshly
verified matching artifacts.
