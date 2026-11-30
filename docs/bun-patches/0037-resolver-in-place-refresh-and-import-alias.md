## 0037 In-place resolver refresh and package import alias helpers

File `0037-wasm-add-in-place-resolver-refresh-and-package-impor.patch`. Class
**Host feature**. Upstream `src/resolver/dir_info.rs`, `src/resolver/fs.rs`,
`src/resolver/lib.rs`, `src/resolver/package_json.rs`,
`src/resolver/resolver.rs`, and `src/resolver/tsconfig_json.rs` at Bun revision
`a7733435cf40429e3b35c36072769df2052b80f1`.

`crates/bunwasm-runtime/src/resolve.rs` delegates runtime module resolution
(relative paths, extensions, `node_modules`, `exports`, `imports`, `main`,
`module`, and `tsconfig.json` `paths`/`baseUrl`) directly to upstream
`bun_resolver::Resolver`.

Two small upstream hooks are needed without duplicating resolver logic:

1. **Generation-tracked in-place refresh (`bump_generation`)**:
   `DirInfo` (`src/resolver/dir_info.rs`) and `DirEntry` (`src/resolver/fs.rs`)
   track a monotonic `u64` generation (`GLOBAL_RESOLVER_GENERATION` in
   `src/resolver/lib.rs`) so in-place refreshes never wrap at `u16::MAX`.
   `DirInfo` also keeps its interned `package_json_path` and a `Flags::Missing`
   flag so deleted and recreated directories reuse their existing `DirInfo` and
   `DirEntry` slots in place. `Resolver::bump_generation`
   (`src/resolver/resolver.rs`) advances the shared generation floor and resets
   `JsonCache` (`src/resolver/tsconfig_json.rs`). `parse_tsconfig` uses a
   recycled temporary `Log` so neither primary configs nor `extends` chains
   append to `dirname_store`. When a `DirInfo` or `DirEntry` slot is stale,
   `dir_info_cached_locked` / `dir_info_cached_miss` / `dir_info_uncached` and
   `RealFS` refresh existing slots in place under the resolver and entries
   mutexes, reuse unchanged `PackageJSON` parses
   (`src/resolver/package_json.rs`), overwrite changed `PackageJSON` boxes in
   place, and drop replaced or removed `PackageJSON` and `TSConfigJSON` boxes.
   Repeated resolutions after filesystem mutations, directory delete/recreate
   cycles, and `tsconfig` inheritance stay bounded in linear memory, see live
   external additions or higher-priority sibling files, and preserve
   malformed-manifest diagnostics across repeated lookups.
2. **Mutex-guarded subpath `#imports` alias pre-check
   (`resolve_package_import_alias`)**:
   `Resolver::resolve_package_import_alias` (`src/resolver/resolver.rs`) holds
   `self.mutex.lock_guard()` across `dir_info_cached_locked`, the `get_parent()`
   walk, and `ESModule::resolve_imports` for bare package/builtin targets so
   `bunwasm-runtime` can apply `Bun.plugin` object-module and `mock.module()`
   overrides to `#alias` specifiers before disk resolution.

## Classification

| Patch or source | Class | Change |
| --- | --- | --- |
| [0037](#0037-in-place-resolver-refresh-and-package-import-alias-helpers) | Host feature | Add `Resolver::bump_generation`, generation-tracked in-place `DirInfo`/`PackageJSON`/`TSConfigJSON` refresh, and mutex-guarded `Resolver::resolve_package_import_alias`. |
| `crates/bunwasm-runtime/src/resolve.rs` | Original adapter | Thin runtime wrapper over upstream `bun_resolver::Resolver` (`prefer_module_field = false`), keeping builtin, `Bun.plugin` object-module, `mock.module()`, `file:` URL, and `ResolveNote` translation. |
| `crates/bunwasm-glue/src/extra.rs` (`resolver-stubs`) | Original adapter | Weak `__bun_resolver_init_package_manager` fallback shared by `bunwasm-runtime`, `bunwasm-cli`, `bunwasm-transpiler`, and `bunwasm-build` without pulling `bun_resolver` into `bunwasm-tools`. |

[Parent context](bun-patch-series.md).

[Ledger scope and pinned revisions](scope.md).
