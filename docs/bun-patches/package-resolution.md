## Package resolution

`crates/bunwasm-runtime/src/resolve.rs` delegates package discovery, `exports`,
`imports`, `main`/`module`, extension probing, and `tsconfig.json`
`paths`/`baseUrl` resolution directly to upstream `bun_resolver::Resolver`
(`vendor/bun/src/resolver/` at the pinned revision in [scope](scope.md)) with
`Target::Bun` options and `prefer_module_field = false` (matching upstream
`src/runtime/jsc_hooks.rs`). See
[0037](0037-resolver-in-place-refresh-and-import-alias.md) for the upstream
in-place refresh and `#imports` alias hooks.

Because resolution runs upstream `bun_resolver`, package boundaries, pattern
specificity, conditional and array targets (including rejecting null/invalid
array entries), self-references, `tsconfig.json` `paths`/`baseUrl`, and
malformed `package.json` diagnostics match native Bun 1.4. `resolve.rs` keeps
only the runtime-specific hooks: builtin names, `Bun.plugin` object modules,
`mock.module()` overrides, `file:` URL decoding, `require()` target caching,
and `forget_required()` cache invalidation.

`resolve_tests.rs` uses real temporary package directories and cleans each one
on drop. The feature-owned `package-resolution` and
`resolver-tsconfig-and-invalidation` fixtures exercise actual imports,
`createRequire`, and `Bun.resolveSync` calls in compiled guests.

## Classification

| Patch or source | Class | Change |
| --- | --- | --- |
| `crates/bunwasm-runtime/src/resolve.rs` | Original adapter | Thin runtime wrapper over upstream `bun_resolver::Resolver` for builtins, mocks, plugin object modules, `file:` URLs, and cache invalidation. |
| `resolve_tests.rs`, `tests/fixtures/package-resolution/`, `checks/native-package-resolution.json`, `tests/fixtures/resolver-tsconfig-and-invalidation/`, `checks/native-resolver-tsconfig-and-invalidation.json` | Host feature | Original resolver regressions and blocking guest fixture registrations. |

[Ledger scope and pinned revisions](scope.md).
