# Waffle v4 `runtime_fs` Cooperative Open, Reopen, and Permissions Adapters

Class **Host feature**, **original adapter** in `crates/bunwasm-host/src/process/{wasi.rs,wasi/links.rs,descriptors.rs,mod.rs}` (native Wasmtime host) and **adapted + original Node host adapter** in `web/scripts/{node-process.ts,node-links.ts}` (headless Node WASI host) implementing Waffle host interface 4's `runtime_fs` imports.

| Area | Class | Summary |
| --- | --- | --- |
| [`crates/bunwasm-host/src/process/{wasi.rs,wasi/links.rs,descriptors.rs,mod.rs}`](#native-wasmtime-adapter-original) | Host feature (original) | Original Wasmtime host adapter for `runtime_fs.path_open_cooperative`, `runtime_fs.fd_reopen_alias`, and `runtime_fs.path_permissions_get` (`LOOKUPFLAGS_SYMLINK_FOLLOW`) matching Waffle `@waffle-os/runtime@0.0.167`. |
| [`web/scripts/{node-process.ts,node-links.ts}`](#node-wasi-host-adapter-adapted--original) | Host feature (adapted + original) | Adapted Waffle cooperative alias walk, reserved-parent fixpoint, and validation rules paired with original Node WASI descriptor rights enforcement, `/dev/null` cross-worker codec, and OS-fd inode reopen. |

## Upstream contract reference

- Package: `@waffle-os/runtime@0.0.167` (`waffle-computer/kernel`).
- Reference modules:
  - `packages/waffle/core/wasi/paths.ts` (`pathOpenCooperative`, `reopenAlias`, `pathPermissions`)
  - `packages/waffle/core/fd-reopen.ts` (`reopenDescriptor`, `openInode`)
  - `packages/waffle/core/fd-flags.ts` (`descriptorFlagError`)
  - `packages/waffle/fs/traversal/virtual-paths.ts` (`lookupCooperativePath`, `CooperativeWalk`, `directLogicalAlias`)

## Native Wasmtime adapter (original)

- `bash-web@0.0.115` (`shell-engine.wasm`) targets Waffle host interface 4 and imports `runtime_fs.path_open_cooperative`, `runtime_fs.fd_reopen_alias`, and `runtime_fs.path_permissions_get` with bit 0 (`LOOKUPFLAGS_SYMLINK_FOLLOW`).
- `bunwasm-host` implements these imports directly in Rust over Wasmtime's `WasiP1Ctx`, POSIX `openat`, and `process::descriptors::Endpoint` without copying TypeScript source:
  - Snapshots raw POSIX pathname bytes (including non-UTF-8 byte pathnames) and writes internal Wasmtime descriptor outputs in private scratch memory so shared-memory guest threads cannot race lookup classification or forge internal fds.
  - Performs a scoped component walk respecting live preopens, ancestor search permissions, physical non-directory rejections (`ENOTDIR`), and reserved parent identity (`dev`, `dev/fd`, `proc/self/fd`).
  - Models `/dev/null` as a virtual character device (`Stream::Null`) with per-descriptor rights intersection on `reopen_alias`, and reopens regular files by inode on Linux (`/proc/self/fd`) and identity-checked reopen on macOS (`F_GETPATH` + `(dev, ino)` verification before truncation).
  - Enforces per-descriptor base and inheriting directory rights and synchronous `fdflags` rejection (`ENOTSUP` for `DSYNC`, `RSYNC`, `SYNC`).

## Node WASI host adapter (adapted + original)

- **Adapted from `@waffle-os/runtime@0.0.167`:**
  - `web/scripts/node-links.ts` adapts `directLogicalAlias`, `CooperativeWalk`'s monotone reserved-parent fixpoint (`classifyReservedParents` / `discoverReservedDir`), `matchEndpoint`, and `confirmEndpoint` from `packages/waffle/fs/traversal/virtual-paths.ts` onto `GuestNamespace` + `node:fs` (`lstatSync` `(dev, ino)` keys and `X_OK` search checks instead of `MemFS` `DirNode` pointers, omitting `/etc/machine-id` because the Node fixture host does not configure a virtual machine ID).
  - `web/scripts/node-process.ts` adapts `descriptorFlagError` from `packages/waffle/core/fd-flags.ts` and the capability/oflag validation order of `pathOpenCooperative` / `reopenAlias` from `packages/waffle/core/wasi/paths.ts` and `packages/waffle/core/fd-reopen.ts`.
- **Original Node host glue and reasons:**
  - `openResolvedInode` opens through Node's uvwasi with `UVWASI_INHERITING_RIGHTS` (`0x0fff_ffffn`) and internal `FD_FILESTAT_GET` probing (with `lstatSync` fallback) so directories and regular files are classified and adopted independently of the guest's stat rights.
  - `installNativeRightsWasi` enforces per-binding directory/file rights across Preview1 calls and `fd_fdstat_get`/`fd_fdstat_set_rights` so restricted `fd_reopen_alias` directory bindings cannot use or mutate the source uvwasi descriptor's broader rights.
  - `createNodeNullDevice`, `nodeStdioCodec` (`node-null`), and `pollMixedWithDevices` implement `/dev/null` I/O, mixed-subscription `poll_oneoff`, and cross-worker transfer.
  - `reopenNativeFileFd` reopens adopted `NativeFile` inodes with independent offset 0 via `/proc/self/fd/<fd>` on Linux and `(dev, ino)`-verified path / macOS `lsof -Fn0` live-path lookup before `ftruncateSync`.
