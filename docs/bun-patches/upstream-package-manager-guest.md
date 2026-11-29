## Upstream package-manager guest (`crates/bunwasm-pm`)

Class **Host feature**. Original WASI adapters in `crates/bunwasm-pm/` and
`crates/bunwasm-runtime/src/bunx.rs`, plus thin CLI wiring in `crates/bunwasm-pm/src/cli.rs`
that includes upstream Bun's CLI command modules from `vendor/bun/src/runtime/cli/` at
Bun revision `a7733435cf40429e3b35c36072769df2052b80f1` via `#[path]`.

This lazy `wasm32-wasip1` binary (`dist/bun-pm.wasm`, built by `scripts/build-bun-pm.sh`)
replaces the former bespoke Rust installer under `crates/bunwasm-runtime/src/install/`
(previously recorded in [portable-installer-and-package-commands.md](portable-installer-and-package-commands.md)
and [next-swc-installer.md](next-swc-installer.md)), removing installer code from the core
browser and embedded-engine guests while running upstream `bun_install` on demand.

### Original adapters

- `crates/bunwasm-pm/src/main.rs`: WASI entry point, subcommand dispatch, event-loop pump,
  and `BUN_WASM_INSTALL_CACHE=off` ephemeral cache guard with `atexit` cleanup so early
  `Global::exit` / `Global::crash` failures do not leak temp directories.
- `crates/bunwasm-pm/src/wasi_http.rs`: implements `bun_http`'s WASI hooks over the
  `runtime_net` host fetch ABI with concurrency pooling, `Accept: application/vnd.bun.install-tarball`
  tagging for browser `rewritePackageUrl` and Cache Storage, loopback redirect handling,
  `.npmrc` credential forwarding, and sibling cancellation on teardown.
- `crates/bunwasm-pm/src/wasi_archive.rs`: implements `bun_libarchive`'s WASI extraction
  hook using pure-Rust `flate2` + `tar` while calling upstream `bun_libarchive`'s own path
  normalization, permission calculation, and deferred-symlink validation helpers.
- `crates/bunwasm-pm/src/wasi_spawn.rs`: implements `bun_spawn`'s WASI process hooks over
  `runtime_proc`, including `/dev/null`-equivalent pipe handling for `Stdio::Ignore` and
  POSIX `cwd` normalization.
- `crates/bunwasm-pm/src/platform_manifest.rs`: declarative table of official WASM
  companion packages (Next 15/16 SWC, Rollup, Oxc, LightningCSS, Tailwind Oxide, esbuild,
  Parcel Watcher, Rolldown) exposed to upstream `bun_install` via `__bun_wasi_extra_dependencies`.
- `crates/bunwasm-pm/src/wasi_glue.rs`: minimal symbol shims required to link `bun_install`
  without JavaScriptCore or a native runtime.
- `crates/bunwasm-runtime/src/bunx.rs`: thin `bun x` / `bunx` launcher that installs into
  the bunx cache by delegating `install` to the active `BUNWASM_EXEC_PATH` (resolving
  `bunx`/`node`/`nodejs` aliases to sibling `bun`, defaulting to `/bin/bun`, forwarding
  project `bunfig.toml` via `--config=<path>` and `.npmrc` by path via `BUN_WASM_PROJECT_NPMRC`
  without copying credentials into staging) through `runtime_proc` instead of linking an
  installer into `bunwasm-runtime`.
- `crates/bunwasm-transpiler/src/lib.rs`: exposes upstream `bun_ini` `.npmrc` cache-dir and
  resolved-AST fingerprinting plus `is_dependency_dist_tag` (matching `vendor/bun/src/install/dependency.rs`'s
  `Tag::infer` via upstream `bun_semver::Version::parse_utf8`) to `bunx.rs` without linking
  `bun_install` into core guests.
- `src/assets.ts`, `src/bun-adapter.ts`, `scripts/guest-artifact.ts`, `scripts/publish-guest.ts`,
  `scripts/guest-acceptance.ts`, `web/src/tool-command.ts`, `web/src/engine-loader.ts`,
  `web/src/bun-launcher.ts`, `web/src/runner.ts`, `web/scripts/node-spawn.ts`, and
  `crates/bunwasm-host/src/main.rs`: lazy `bun-pm.wasm` dispatch, verified `pm` descriptor
  publication, and verified `asset.pm`/`pmAsset` or explicit `pmUrl`/`loadPm` loading mirroring `bun-tools.wasm`.

### Upstream CLI modules included via `#[path]`

`crates/bunwasm-pm/src/cli.rs` includes upstream Bun's unmodified CLI driver modules
(`dedupe_command.rs`, `install_command.rs`, `link_command.rs`, `outdated_command.rs`,
`package_manager_command.rs`, `patch_command.rs`, `patch_commit_command.rs`,
`pm_cache_prune_command.rs`, `pm_fetch_command.rs`, `pm_licenses_command.rs`,
`pm_pkg_command.rs`, `pm_trusted_command.rs`, `pm_version_command.rs`,
`pm_view_command.rs`, `prune_command.rs`, `unlink_command.rs`, `why_command.rs`)
without copying or modifying their source, and provides explicit unsupported-command
stubs for `pack_command`, `pm_diff_command`, and `scan_command`.

## Classification

| Patch or source | Class | Change |
| --- | --- | --- |
| `crates/bunwasm-pm/src/{main,wasi_http,wasi_archive,wasi_spawn,platform_manifest,wasi_glue}.rs` | Host feature | Original WASI adapters bridging upstream `bun_install` to `runtime_net`, `runtime_proc`, and pure-Rust tar/gzip extraction. |
| `crates/bunwasm-pm/src/cli.rs` | Host feature | Thin `#[path]` wiring that compiles upstream `vendor/bun/src/runtime/cli/` package-manager commands into `dist/bun-pm.wasm`. |
| `crates/bunwasm-runtime/src/bunx.rs` | Host feature | Delegates `bun x` package installation to `/bin/bun install` (`bun-pm.wasm`) over `runtime_proc`. |

[Ledger scope and pinned revisions](scope.md).
