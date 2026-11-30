## 0037 Resolver cache clear and package import alias helpers

File `0037-wasm-add-resolver-cache-clear-and-package-import-ali.patch`. Class
**Host feature**. Upstream `src/bun_alloc/lib.rs`, `src/resolver/lib.rs`, and
`src/resolver/resolver.rs` at Bun revision
`a7733435cf40429e3b35c36072769df2052b80f1`.

`crates/bunwasm-runtime/src/resolve.rs` now delegates runtime module resolution
(relative paths, extensions, `node_modules`, `exports`, `imports`, `main`,
`module`, and `tsconfig.json` `paths`/`baseUrl`) directly to upstream
`bun_resolver::Resolver`.

Two small upstream hooks are needed without duplicating resolver logic:

1. **Full directory/manifest cache invalidation (`clear_dir_caches`)**:
   `BSSMapInner::clear` (`src/bun_alloc/lib.rs`), `EntriesMap::clear` and
   `Implementation::clear_entries_cache` (`src/resolver/lib.rs`), and
   `Resolver::clear_dir_caches` (`src/resolver/resolver.rs`) clear the
   key-to-slot hash index without freeing existing arena slots (matching
   `BSSMapInner::remove`), so `bunwasm-runtime`'s `Resolver::forget_required()`
   invalidates cached directory listings, `package.json`, and `tsconfig.json`
   lookups after filesystem writes.
2. **Subpath `#imports` alias pre-check (`resolve_package_import_alias`)**:
   `Resolver::resolve_package_import_alias` (`src/resolver/resolver.rs`) exposes
   upstream `ESModule::resolve_imports` for bare package/builtin targets so
   `bunwasm-runtime` can apply `Bun.plugin` object-module and `mock.module()`
   overrides to `#alias` specifiers before disk resolution.

## Classification

| Patch or source | Class | Change |
| --- | --- | --- |
| [0037](#0037-resolver-cache-clear-and-package-import-alias-helpers) | Host feature | Add `BSSMapInner::clear`, `EntriesMap::clear` / `clear_entries_cache`, `Resolver::clear_dir_caches`, and `Resolver::resolve_package_import_alias`. |
| `crates/bunwasm-runtime/src/resolve.rs` | Original adapter | Thin runtime wrapper over upstream `bun_resolver::Resolver` (`prefer_module_field = false`), keeping builtin, `Bun.plugin` object-module, `mock.module()`, `file:` URL, and `ResolveNote` translation. |
| `crates/bunwasm-glue/src/extra.rs` (`resolver-stubs`) | Original adapter | Weak `__bun_resolver_init_package_manager` fallback shared by `bunwasm-runtime`, `bunwasm-cli`, `bunwasm-transpiler`, and `bunwasm-build` without pulling `bun_resolver` into `bunwasm-tools`. |

[Parent context](bun-patch-series.md).

[Ledger scope and pinned revisions](scope.md).
