## Descriptor kinds and storage modes

Class **Host feature**. These are original adapters, not copied or translated upstream code.
The matching contract was written against Waffle main `f6017d12f59c81dae75eece5a6cb62c0470d166e`, specifically
`proc/abi.ts`, `core/descriptors.ts`, `fs/vfs.ts` and `browser/shared-fs.ts`. The original
root package, web page and sandbox selected Waffle
`c1cb67c300439af24335d0b2ec481bfb52f79a01` together. Their current published 0.0.111
pin and required caller changes are recorded in
[process memory admission](process-memory-admission.md).

The 2026-10-24 consumer refresh also updates original launcher fixtures for the required
`RuntimeProcessContext.identity`, delegates identity reservation and bounded payload methods
through the persistence test wrapper, and narrows directory entries before reading children.
The shell lists a non-directory entry without assuming it has children. These changes adapt
to Waffle's public types and entry kinds; they copy no upstream implementation. The real
installer tests arrange the blocked parent during mutation rather than before preflight,
because Waffle now reports an intermediate non-directory during lookup. They retain the
rollback race and expect the canonical WASI ENOTDIR value, 54. The consumer WASI fixture
now tests real symlink capability confinement instead of expecting unsupported creation.
The first-spawn bundle check classifies Waffle's split intrinsic-capture modules and typed
process errors as eager control code. Unknown nested modules still fail that check.

`crates/bunwasm-runtime/src/host.rs` imports `runtime_proc.fd_kind`. The original descriptor
metadata adapter in `natives.rs` retains libc fstat and its rights checks before restoring the
missing FIFO type for kind 1 only. The native Wasmtime adapters in
`crates/bunwasm-host/src/process/{descriptors,mod,wasi}.rs` inspect the effective descriptor
namespace without reading a payload or moving a file cursor. Closed descriptors return BADF;
files, directories, terminals and runtime pipes remain distinct through duplication and remapping.

`web/src/playground/playground.ts` and `sandbox/src/sandbox.ts` use the public `fast|safe|memory` mode contract.
Their outer startup handlers share `web/src/startup.ts` to expose typed failures even when
construction fails before a filesystem exists. Both pages retain the existing workspace
names and never switch stores on failure. The editor-gate fixture
`web/tests/fixtures/startup-filesystem.ts` only injects faults (a paused startup, a failed
startup and a failed write) into the real page filesystem. It does not expose a product
backend selector or change workspace ownership; the real page and Waffle's filesystem worker
still own the busy refusal, recovery and persistence. The editor gate uses the production consumer-package
resolver, so shared root and web source select the sandbox's runtime when building
the sandbox. Its fault-injection plugin runs first, and the original assertion
still requires exactly one runtime-owned filesystem. No runtime copy or editor
assertion is dropped to accommodate separate dependency installations.
The old physical-store selector is removed from product pages. Conformance fixtures alone use
Waffle's internal implementation override to retain IndexedDB and OPFS backend tests. Runtime-child startup-refusal tests also follow Waffle's current host-only diagnostics contract,
leaving inherited stderr untouched while the parent consumes the typed START_FAILED result. No old
request shapes, version detection or compatibility fallback are added. See
[storage modes](../storage-modes.md) and [the process ABI](../host-abi.md#process-imports).


## Classification

| Patch or source | Class | Change |
| --- | --- | --- |
| [Descriptor kinds and storage modes](#descriptor-kinds-and-storage-modes) | Host feature | Original Rust descriptor-kind adapters and page startup handling adopt the pinned Waffle contract without guessing pipe types or changing workspace names. |

[Ledger scope and pinned revisions](scope.md).
