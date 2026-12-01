# Waffle v4 `runtime_fs` Cooperative Open, Reopen, and Permissions Adapters

Class **Host feature**, **original adapters** in `crates/bunwasm-host/src/process/{wasi.rs,wasi/links.rs,descriptors.rs,mod.rs}` (native Wasmtime host) and `web/scripts/{node-process.ts,node-links.ts}` (headless Node WASI host) implementing Waffle host interface 4's `runtime_fs` imports.

| Area | Class | Summary |
| --- | --- | --- |
| [`crates/bunwasm-host/src/process/{wasi.rs,wasi/links.rs,descriptors.rs,mod.rs}`](#waffle-v4-runtime_fs-cooperative-open-reopen-and-permissions-adapters) | Host feature | Original Wasmtime host adapter for `runtime_fs.path_open_cooperative`, `runtime_fs.fd_reopen_alias`, and `runtime_fs.path_permissions_get` (`LOOKUPFLAGS_SYMLINK_FOLLOW`) matching Waffle `@waffle-os/runtime@0.0.166`. |
| [`web/scripts/{node-process.ts,node-links.ts}`](#waffle-v4-runtime_fs-cooperative-open-reopen-and-permissions-adapters) | Host feature | Original Node WASI host adapter for `runtime_fs.path_open_cooperative`, `runtime_fs.fd_reopen_alias`, `/dev/null` cross-worker device transfer, and `runtime_fs.path_permissions_get` (`LOOKUPFLAGS_SYMLINK_FOLLOW`) matching Waffle `@waffle-os/runtime@0.0.166`. |

## Upstream contract reference

- Package: `@waffle-os/runtime@0.0.166` (`ShaulLavo/waffle`).
- Reference modules:
  - `packages/waffle/core/wasi/paths.ts` (`pathOpenCooperative`, `reopenAlias`, `pathPermissions`)
  - `packages/waffle/core/fd-reopen.ts` (`reopenDescriptor`, `openInode`)
  - `packages/waffle/core/fd-flags.ts` (`descriptorFlagError`)
  - `packages/waffle/fs/traversal/virtual-paths.ts` (`lookupCooperativePath`, `CooperativeWalk`)

## Local adapter details and reasons

- `bash-web@0.0.115` (`shell-engine.wasm`) targets Waffle host interface 4 and imports `runtime_fs.path_open_cooperative`, `runtime_fs.fd_reopen_alias`, and `runtime_fs.path_permissions_get` with bit 0 (`LOOKUPFLAGS_SYMLINK_FOLLOW`).
- `bunwasm-host` implements these imports directly in Rust over Wasmtime's `WasiP1Ctx`, POSIX `openat`, and `process::descriptors::Endpoint` without copying TypeScript source:
  - Snapshots raw POSIX pathname bytes (including non-UTF-8 byte pathnames) and writes internal Wasmtime descriptor outputs in private scratch memory so shared-memory guest threads cannot race lookup classification or forge internal fds.
  - Performs a scoped component walk respecting live preopens, ancestor search permissions, physical non-directory rejections (`ENOTDIR`), and reserved parent identity (`dev`, `dev/fd`, `proc/self/fd`).
  - Models `/dev/null` as a virtual character device (`Stream::Null`) with per-descriptor rights intersection on `reopen_alias`, and reopens regular files by inode on Linux (`/proc/self/fd`) and identity-checked reopen on macOS (`F_GETPATH` + `(dev, ino)` verification before truncation).
  - Enforces per-descriptor base and inheriting directory rights and synchronous `fdflags` rejection (`ENOTSUP` for `DSYNC`, `RSYNC`, `SYNC`).
