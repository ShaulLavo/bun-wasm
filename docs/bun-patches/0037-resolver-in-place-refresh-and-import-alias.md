## 0037 In-place resolver refresh and package import alias helpers

File `0037-wasm-add-in-place-resolver-refresh-and-package-impor.patch`. Class
**Host feature**. Upstream `src/bun_alloc/lib.rs`, `src/resolver/dir_info.rs`,
`src/resolver/fs.rs`, `src/resolver/lib.rs`, `src/resolver/package_json.rs`,
`src/resolver/resolver.rs`, and `src/resolver/tsconfig_json.rs` at Bun revision
`a7733435cf40429e3b35c36072769df2052b80f1`.

`crates/bunwasm-runtime/src/resolve.rs` delegates runtime module resolution
(relative paths, extensions, `node_modules`, `exports`, `imports`, `main`,
`module`, and `tsconfig.json` `paths`/`baseUrl`) directly to upstream
`bun_resolver::Resolver`.

Two small upstream hooks are needed without duplicating resolver logic:

1. **Isolated refreshable resolver (`RefreshableResolver`)**:
   Ordinary `Resolver` instances keep using the process-global, append-only
   `DirInfo`, `EntriesOptionMap`, `EntryStore`, `FilenameStore`, and
   `intern_package_json` singletons so all existing `&'static` `PackageJSON` /
   `TSConfigJSON` / `Entry` references remain valid for the life of the process
   (including across re-entrant `Bun.build` plugin callbacks).
   `RefreshableResolver` (`src/resolver/resolver.rs`, re-exported from
   `src/resolver/lib.rs`) owns its `bun_ast::Log` allocation via `Box::into_raw`
   (explicitly dropping `ManuallyDrop<Resolver<'static>>` before reclaiming the
   raw `log_ptr`, avoiding Stacked Borrows invalidation on move) and initializes
   `FileSystem` through a mutex-synchronized double-checked `FileSystem::init`
   guard (`INSTANCE_INIT_LOCK`) that returns raw `INSTANCE.get().cast::<FileSystem>()`
   without creating an exclusive `&mut MaybeUninit<FileSystem>` reborrow. It
   allocates its own private, droppable `DirInfo::HashMap`
   (`DirInfo::new_owned_map` / `DirInfo.owner_map` in `src/resolver/dir_info.rs`),
   its own private, droppable `EntriesOptionMap` (`new_owned_entries_map` in
   `src/resolver/lib.rs`), and a bounded raw-pointer `OwnedBytesArena`
   (`ephemeral_strings`, cleared together with `dir_cache` and `owned_entries`
   via `BSSMapInner::clear_reset()` on `bump_generation()` / `Drop`), exposing
   only owned/`Copy` snapshot methods (`resolve_owned`,
   `resolve_owned_with_override`, `package_module_type`, `bump_generation`,
   `check_external_freshness`) — never `DirInfoRef`, `EntryLookup`, or `&'static`
   manifest borrows. Inside `ActiveRefreshScopeGuard`, `DirEntry` owns its
   raw-pointer `*mut Entry` slots and `>31`-byte basename buffers
   (`owned_entries` / `owned_strings` allocated via `Box::into_raw` in
   `src/resolver/fs.rs` so `Vec` growth never retags active pointers) and
   interns directory paths in `ephemeral_strings` rather than `DirnameStore`,
   freeing entries before strings on refresh, directory error, `clear_caches()`,
   or `DirEntry::drop` with zero `EntryStore`, `FilenameStore`, or `DirnameStore`
   growth regardless of how many distinct names or deleted temporary directories
   cycle through the resolver. `check_external_freshness()` validates unchanged
   directories via `DirStat` (`fstat`/`stat` device, inode, size, link count,
   mtime, and ctime) so repeated lookups in unchanged directories skip
   `fd_readdir` while resetting lazy symlink/unknown `stat_entries` via shared
   `&Entry` references, prunes deleted/cold listings once cached entries exceed
   budget, drops negative `NOT_FOUND` index entries via
   `BSSMapInner::clear_not_found_keys()` once `index_len()` reaches
   `MAX_INDEX_ENTRIES`, and calls `bump_generation()` (which reclaims all
   retired listings via `clear_caches()`) on guest mutations or when
   directory/string caps are hit. Public `FilenameStore` and `DirnameStore` APIs remain strictly
   process-lifetime; only crate-private resolver helpers route transient paths
   into `ephemeral_strings`, and `ActiveRefreshScopeGuard::suspend()` hides the
   private scope before entering caller-supplied override callbacks. Monotonic
   `u64` generation tracking (`GLOBAL_RESOLVER_GENERATION`,
   `DirEntry.full_generation`, `dir_entry::Err.full_generation`, and
   `DirInfo.generation` + `Flags::Missing`) refreshes stale `DirInfo`,
   `DirEntry`, and cached `EntriesOption::Err` slots in place without `u16::MAX`
   wrap-around, deduplicates ancestor-queue slots and guards `dir_info_uncached`
   against self-parent cycles on unnormalized paths such as `//app`, enforces
   exact-case lookup on case-sensitive targets and disambiguates coexisting
   case-differing entries via `DirEntry.case_collisions`, uses a recycled temporary `Log` in
   `parse_tsconfig` so `tsconfig.json` and `extends` chains do not grow
   `dirname_store`, reuses unchanged `PackageJSON` parses
   (`src/resolver/package_json.rs`), overwrites changed `PackageJSON` boxes in
   place, and frees replaced or dropped `PackageJSON` and `TSConfigJSON` boxes
   cleanly.
2. **In-band `#imports` external override hook
   (`resolve_owned_with_override`)**:
   `RefreshableResolver::resolve_owned_with_override` (`src/resolver/resolver.rs`)
   installs a scoped per-call predicate checked inside `load_as_package_imports`
   on `Status::PackageResolve` — strictly after upstream `tsconfig.json` `paths`,
   `baseUrl`, and `ImportKind`-specific extension resolution — so
   `bunwasm-runtime` applies registered `Bun.plugin` object-module and
   `mock.module()` overrides without duplicating or diverging from upstream
   precedence.

## Classification

| Patch or source | Class | Change |
| --- | --- | --- |
| [0037](#0037-in-place-resolver-refresh-and-package-import-alias-helpers) | Host feature | Add isolated `RefreshableResolver` with private droppable `DirInfo` and `EntriesOptionMap` caches, owned reclaimable `DirEntry` / `Entry` and transient string storage, monotonic `u64` in-place refresh, self-parent cycle guard, exact-case collision disambiguation, recycled `parse_tsconfig`, and in-band `load_as_package_imports` override hook. |
| `crates/bunwasm-runtime/src/resolve.rs` | Original adapter | Thin runtime wrapper over upstream `bun_resolver::Resolver` (`prefer_module_field = false`), keeping builtin, `Bun.plugin` object-module, `mock.module()`, `file:` URL, and `ResolveNote` translation. |
| `crates/bunwasm-glue/src/extra.rs` (`resolver-stubs`) | Original adapter | Weak `__bun_resolver_init_package_manager` fallback shared by `bunwasm-runtime`, `bunwasm-cli`, `bunwasm-transpiler`, and `bunwasm-build` without pulling `bun_resolver` into `bunwasm-tools`. |

[Parent context](bun-patch-series.md).

[Ledger scope and pinned revisions](scope.md).
