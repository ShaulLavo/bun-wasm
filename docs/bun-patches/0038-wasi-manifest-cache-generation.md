## 0038 Version the WASI npm manifest cache by packument adapter generation

File `0038-wasm-version-the-WASI-npm-manifest-cache-by-packumen.patch`. Class
**WASI port**. Upstream `src/install/npm.rs` at Bun revision
`a7733435cf40429e3b35c36072769df2052b80f1`.

On WASI, `PackageManifest::parse` serializes packuments after
`wasi_platform::adapt_packument_json` (0033, `crates/bunwasm-pm/src/platform_manifest.rs`)
has removed or rewritten releases. Upstream keys its `.npm` manifest cache only by
the `bun-npm-manifest-cache-v0.0.8` header and the registry URL hash, and revalidates a
stale entry with its ETag or Last-Modified value. A registry `304` then keeps the
older adapted entry, so releases an earlier adapter dropped stay unresolvable after
the adapter changes.

The patch gives WASI guests their own 49-byte header,
`bun-npm-manifest-v0.0.8-wasi2`, used on both read and write. An entry with any
other header is treated as absent and fetched unconditionally. Native builds keep
the upstream header. Bump the `wasiN` generation whenever the adapter changes which
releases it keeps:

- `wasi2`: releases are no longer dropped over URLs in their `devDependencies`.

## Classification

| Patch or source | Class | Change |
| --- | --- | --- |
| [0038](#0038-version-the-wasi-npm-manifest-cache-by-packument-adapter-generation) | WASI port | WASI-only `.npm` manifest cache header carrying the packument adapter generation. |

[Parent context](bun-patch-series.md).

[Ledger scope and pinned revisions](scope.md).
