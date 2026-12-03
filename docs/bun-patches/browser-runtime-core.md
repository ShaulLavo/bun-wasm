## Browser runtime core

Class **Host feature**, **original adapters** in `waffle/core/`, `web/src/fs.ts`, `waffle/fs/`, and `waffle/proc/{pipes,worker-pipes}.ts`.
Waffle's `core/` and `fs/` sources provide the WASI, descriptor, shared-filesystem and memory
backend adapters consumed by `web/`; there is no copied Bun, Node, WebKit, brush-web or
browser_wasi_shim implementation in this layer. The preview1 adapter uses opaque filesystem
handles keyed by object identity (not serialized inode metadata), reference-counted descriptions
and descriptor readiness. The filesystem worker and shared-memory protocol are original
TypeScript adapters with no copied upstream implementation. The OPFS spike informed the
scheduling choice, not the implementation. One worker allocates inodes, owns open identities
and services all guests. Ancestor revocation cancels requests and releases each guest's references; bounded
read/stat caches use a shared mutation epoch. Atomic append selects EOF and writes the whole
request under shared mutation and file locks; conditional creation carries the caller's exclusivity intent. Transient
result handles are pinned together before eviction, and rejected cache reads do not touch guest
buffers. Shared ancestor wakeups also cancel blocked and asynchronous guests if the filesystem
worker fails. The sandbox's original network adapters send notification-only file-change events
after a shared-FS save, rather than replaying its old bytes. Copy-at-spawn and merge-at-exit are removed.
The original `waffle/fs/shared.ts` adapter adds shared file metadata, per-inode locks and
service-owned 64 KiB page tables across 16 MiB SAB segments. Original connection adapters
publish zero-byte growable segment references before execution, so service-owned backing
growth is visible even to a synchronous guest that cannot drain port messages. Retained file reads and in-capacity
writes and appends stay in the guest; namespace edits and geometric capacity growth stay
at the backend boundary. A guest read holds the file lock once and copies straight into guest
buffers; writes and appends also hold the global mutation lock. Each checks revocation once
while holding its locks and reads or writes slot fields only under the lock that guards them.
Negative `fd_pread`/`fd_pwrite` offsets return EINVAL. Original per-connection capability tables let cached opens and closes
change atomic local references while the service retains sole ownership of backend pins. The default configurable storage cap is 1 GiB; pool exhaustion uses
WASI ENOSPC and the per-file page-table limit uses EFBIG. Owner-tagged locks let revocation
reclaim abandoned guest locks without changing allocator state. This is original bun-wasm code,
not an adapted upstream allocator or filesystem. Path walking remains a local MemFS detail. Bun's
reserved socket slot bridge stays configured by `web/`, not imported into the generic core.
Persistence, workspace ownership and storage now belong to Waffle's VFS kernel worker. The
playground and sandbox open one single-owner workspace through `createRuntime({ filesystem })`
with `storage`, `name`, `onBusy: "error"` and `workspaceOwnership`, and show Waffle's
`WORKSPACE_BUSY` and ownership-loss states with Reload. `web/src/fs-worker.ts` only imports
`waffle/workers/fs`. No Waffle filesystem code is copied or wrapped.
Unbundled Node host adapters import Waffle's exported JavaScript memory helper through
`waffle/core/memory-views`, so headless CLI workflows remain dependency-free.
The original browser-build adapter resolves declared exports through the consuming app.
It validates the installed-package boundary and returns consumer-installed aliases for both
exported and relative imports, hiding isolated-cache directory names. No upstream code is copied.


## Classification

| Patch or source | Class | Change |
| --- | --- | --- |
| [`waffle/core/`, `waffle/fs/`, MemFS and pipe adapters](#browser-runtime-core) | Host feature | Original WASI, shared filesystem, IndexedDB persistence, lazy residency, startup diagnostics and descriptor adapters. |
| [`web/tests/persistence-browser-worker.ts`, persistence corpus](#browser-runtime-core) | Host feature | Original browser test adapter reproduces the local storage spike's generated sizes and synthetic bytes; no package contents or upstream implementation. |

[Ledger scope and pinned revisions](scope.md).
