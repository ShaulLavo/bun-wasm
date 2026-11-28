## 0030 upstream bun_install on wasm32-wasip1

File `0030-wasm-enable-upstream-bun_install-on-wasm32-wasip1.patch`. Class **Port**.
Upstream `src/install/Cargo.toml`, `src/install/lib.rs`, `src/install/PackageInstall.rs`,
`src/install/PackageInstaller.rs`, `src/install/PackageManager/PackageManagerEnqueue.rs`,
`src/install/PackageManager/install_with_manager.rs`,
`src/install/PackageManager/runTasks.rs`, `src/install/PackageManager/security_scanner.rs`,
`src/install/TarballStream.rs`, `src/install/extract_tarball.rs`,
`src/install/git_runner.rs`, `src/install/hoisted_install.rs`,
`src/install/lifecycle_script_runner.rs`, `src/install/npm.rs`, and
`src/install_types/resolver_hooks.rs` at Bun revision
`a7733435cf40429e3b35c36072769df2052b80f1`, plus new WASI-only module
`src/install/wasi_platform.rs`.

The patch adds `#[cfg(target_os = "wasi")]` arms so upstream `bun_install` compiles and
runs inside the single-threaded WASI guest `dist/bun-pm.wasm`:

- **Platform selection and WASM companion packages:** adds `src/install/wasi_platform.rs`
  with an `extern "Rust"` hook (`__bun_wasi_extra_dependencies`) invoked from
  `PackageManagerEnqueue.rs` so `crates/bunwasm-pm/src/platform_manifest.rs` can inject
  official WASM companion packages (such as `@next/swc-wasm-nodejs`, `@rollup/wasm-node`,
  and `@oxc-parser/binding-wasm32-wasi`) without patching target projects.
- **Single-threaded event loop & fail-fast:** drives `bunwasm_glue`'s WASI loop tick
  from `runTasks.rs`, fails fast when fatal download errors accumulate in
  `install_with_manager.rs` and `hoisted_install.rs` (closing stalled siblings instead of
  waiting for an idle timeout), and treats invalid URL / unsupported protocol errors as
  terminal without retrying.
- **Tarball extraction:** routes `TarballStream` and `extract_tarball` through the WASI
  `bun_libarchive` extraction hook without libarchive streaming threads.
- **Lifecycle scripts and POSIX assumptions:** uses `/bin/sh -c` and inherited stdio in
  `lifecycle_script_runner.rs` (instead of `self_exe_path()` or unread POSIX pipes),
  and adapts WASI-specific `openat` / `chmod` / `hardlink` fallbacks in
  `PackageInstall.rs`, `PackageInstaller.rs`, `git_runner.rs`, `npm.rs`, and
  `security_scanner.rs`.

## Classification

| Patch or source | Class | Change |
| --- | --- | --- |
| [0030](#0030-upstream-bun_install-on-wasm32-wasip1) | Port | Add `target_os = "wasi"` arms across `bun_install` and `bun_install_types` so the upstream package manager runs in `dist/bun-pm.wasm`. |

[Parent context](bun-patch-series.md).

[Ledger scope and pinned revisions](scope.md).
