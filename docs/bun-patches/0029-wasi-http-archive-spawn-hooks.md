## 0029 WASI HTTP client, libarchive, and spawn backend hooks

File `0029-wasm-add-WASI-HTTP-client-libarchive-and-spawn-backe.patch`. Class **Port**.
Upstream `src/bun_core/output.rs`, `src/http/Cargo.toml`, `src/http/error.rs`,
`src/http/lib.rs`, `src/libarchive/lib.rs`, `src/spawn/ctrl_c.rs`, `src/spawn/lib.rs`,
`src/spawn/process.rs`, and `src/spawn_sys/spawn_process.rs` at Bun revision
`a7733435cf40429e3b35c36072769df2052b80f1`, plus new WASI-only module `src/http/wasi.rs`.

Upstream `bun_install` talks to registries over `bun_http`, extracts tarballs through
`bun_libarchive`, and runs lifecycle scripts and helper binaries through `bun_spawn`.
On `wasm32-wasip1`, BoringSSL/uSockets, C libarchive, and POSIX `posix_spawn` / `waitpid`
do not exist; the guest instead receives HTTP and child-process capabilities through the
`runtime_net` and `runtime_proc` host imports (documented in `docs/host-abi.md`).

The patch adds `#[cfg(target_os = "wasi")]` arms across these three boundaries:

- `bun_http`: drops the `bun_dns` and `bun_uws` target dependencies on WASI, adds
  `src/http/wasi.rs` providing the `AsyncHTTP` / `HTTPThread` / `HTTPClientResult` types
  and `extern "Rust"` hooks (`__bun_wasi_http_enqueue`, `__bun_wasi_http_tick`), and
  exposes `Error::RedirectLoop` and `Error::InvalidRedirectURL`.
- `bun_libarchive`: routes `Archiver::extract_to_dir` on WASI to an `extern "Rust"` hook
  `__bun_wasi_extract_to_dir` and makes the pure-Rust path-normalization and deferred
  symlink helpers (`normalize_npm_entry_path`, `directory_mode`, `first_path_component`,
  `is_symlink_target_safe`, `create_deferred_symlinks`) `pub` so the WASI extraction
  adapter reuses Bun's own safety checks verbatim.
- `bun_spawn` / `bun_spawn_sys`: enables `PosixSpawnOptions`, `PosixStdio`, and
  `PosixSpawnResult` on `target_os = "wasi"` and forwards `spawn_process`, `spawn_sync`,
  `Process::watch`, `Process::wait`, and `Process::kill` to `extern "Rust"` hooks.
- `bun_core::output`: disables ANSI color emission by default when stdout/stderr are not
  TTYs on WASI.

`crates/bunwasm-pm` (`dist/bun-pm.wasm`) implements these `extern "Rust"` symbols on top
of the host ABI and pure-Rust `flate2` + `tar`.

## Classification

| Patch or source | Class | Change |
| --- | --- | --- |
| [0029](#0029-wasi-http-archive-spawn-hooks) | Port | Add `target_os = "wasi"` backend hooks in `bun_http`, `bun_libarchive`, `bun_spawn`, and `bun_core::output`. |

[Parent context](bun-patch-series.md).

[Ledger scope and pinned revisions](scope.md).
