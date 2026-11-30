## 0035 Keep isolated store project-local with ephemeral cache and ignore missing temp dir in `bun pm cache rm`

File `0035-wasm-keep-isolated-store-project-local-with-ephemera.patch`. Class
**WASI port**. Upstream `src/install/wasi_platform.rs`,
`src/install/isolated_install.rs`, `src/install/PackageInstall.rs`,
`src/install/PackageManager.rs`,
`src/install/PackageManager/PackageManagerOptions.rs`, and
`src/runtime/cli/package_manager_command.rs` at Bun revision
`a7733435cf40429e3b35c36072769df2052b80f1`.

When `BUN_WASM_INSTALL_CACHE=off`, `bunwasm-pm` points `BUN_INSTALL_CACHE_DIR`
at an ephemeral staging directory and removes it on exit. With
`[install] linker = "isolated"` and `globalStore = true`, upstream
`isolated_install.rs` would otherwise symlink project packages into
`<cache_dir>/links/`, and `--backend=symlink` would otherwise symlink package
files into `<cache_dir>/`, leaving dangling symlinks after exit cleanup.
Adding a WASI-only `wasi_platform::has_ephemeral_cache()` hook keeps the
isolated store project-local (`node_modules/.bun`) and rejects
`Method::Symlink` (falling back to the default hardlink/copyfile backend)
whenever the cache is ephemeral. Both checks also trigger when
`wasi_platform::is_bunx_install()` is true so published `bun x` trees stay
self-contained and do not symlink into `<cache_dir>/links/` or cached package
directories that `bun pm cache rm` deletes while a `bun x` tool is running.

In `PackageManager.rs`, a WASI-only `BUN_WASM_PROJECT_NPMRC` env path lets
`bun x` pass the caller project's `.npmrc` path directly to `bun-pm.wasm`
without copying credentials into the persistent bunx staging/cache directory.
In `PackageManagerOptions.rs`, a WASI-only `wasi_platform::is_bunx_install()`
hook keeps project-scoped `frozenLockfile`, `production`, and `dryRun` settings
in `bunfig.toml` from breaking cold `bun x` staging installs while preserving
all registry, scope, cache, and linker settings.

In `bun pm cache rm`, on `target_os = "wasi"` clearing the install cache
delegates to `bunx_lease::clear_cache_dir_preserving_live_bunx` so `bun pm cache
rm` coordinates on the same canonical Bakery cache/bucket locks and live leases
as `bun x` instead of deleting active `bunx/<bucket>/ready-*` trees, in-flight
staging working files, or `.bunx-leases` out from under running callers.
Upstream also scans `platform_temp_dir()` (`/tmp` / `TMPDIR`) for legacy
`.bunx-<uid>` and `bunx-<uid>-*` directories; on `target_os = "wasi"`, that scan
delegates to `bunx_lease::clear_legacy_tmp_bunx_entries` so missing temp dirs
exit cleanly and concurrent `bun pm cache rm` callers sharing a `TMPDIR` retry
transient WASI `fd_readdir`/removal `ENOENT`/`ENOTEMPTY` races without failing.
When deleting an individual legacy entry still fails, `clear_legacy_tmp_bunx_entries`
collects the failure and continues clearing remaining writable siblings; the CLI
reports each failed entry by name (`Could not delete <name>`), prints the count
of successfully cleared cached `bunx` packages, and exits with status 1.

## Classification

| Patch or source | Class | Change |
| --- | --- | --- |
| [0035](#0035-keep-isolated-store-project-local-with-ephemeral-cache-and-ignore-missing-temp-dir-in-bun-pm-cache-rm) | WASI port | Disable `global_virtual_store` and `Method::Symlink` when WASI cache is ephemeral or during `bun x` installs (`is_bunx_install()`), read optional `BUN_WASM_PROJECT_NPMRC` in `PackageManager.rs`, skip project-scoped `frozenLockfile`/`production`/`dryRun` during `bun x` staging installs, coordinate `bun pm cache rm` with live `bun x` cache/bucket locks and leases, and delegate WASI legacy `TMPDIR` bunx cleanup to retry-safe `clear_legacy_tmp_bunx_entries` (which collects per-entry deletion failures and continues through writable siblings) while the CLI reports each failed entry by name, prints the cleared cached `bunx` package count, and exits 1. |

[Parent context](bun-patch-series.md).

[Ledger scope and pinned revisions](scope.md).
