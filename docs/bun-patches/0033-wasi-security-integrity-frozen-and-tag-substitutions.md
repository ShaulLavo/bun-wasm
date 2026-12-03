## Patch 0033: WASI credential sanitization, strict integrity verification, frozen lockfile enforcement, and resolved dist-tag substitutions

Class **WASI port** and **Upstream bug fix**. Applies to `vendor/bun` on branch `wasm` on top of Bun revision `a7733435cf40429e3b35c36072769df2052b80f1`, exported as `patches/bun/0033-wasm-sanitize-credentials-enforce-integrity-frozen-l.patch`.

### Local changes

- `vendor/bun/src/options_types/schema.rs`: under `#[cfg(target_os = "wasi")]`, `NpmRegistry::from_url` strips URL userinfo instead of promoting it into registry credentials, matching the documented credential policy in `docs/install.md`.
- `vendor/bun/src/install/npm.rs`: under `#[cfg(target_os = "wasi")]`, `Scope::build` rejects query-bearing or embedded-auth registry URLs with clear diagnostics before making requests, and `PackageManifest::parse` passes scope secrets to `wasi_platform::adapt_packument_json` so unsafe metadata responses fail before caching or lockfile serialization.
  The adapter (`crates/bunwasm-pm/src/platform_manifest.rs`) strips tarball URL userinfo and leaves out releases whose tarball URL has a query, fragment or embedded npm authentication, or whose installed dependency groups (`dependencies`, `optionalDependencies`, `peerDependencies`) carry query-, fragment- or credential-bearing URLs. `devDependencies` URLs may carry a Git commit fragment (7 to 64 hex digits), since upstream never installs them from registry metadata. Any other fragment, query or credential there still removes the release, because `bun pm view` prints it. Changing which releases the adapter keeps bumps the WASI manifest cache generation ([0038](0038-wasi-manifest-cache-generation.md)).
- `vendor/bun/src/install/migration.rs`, `vendor/bun/src/install/migration/npm_lock.rs`, `vendor/bun/src/install/yarn_berry.rs`, and `vendor/bun/src/install/lockfile/bun.lock.rs`: under `#[cfg(target_os = "wasi")]`, non-empty malformed or unsupported integrity strings reject with an integrity error (never echoing the supplied string) instead of degrading to `Integrity::default()`, and every migrated lockfile runs `sanitize_and_validate_migrated_urls` in `finish_migration` (plus early checks in `npm_lock.rs` and `yarn_berry.rs`) to strip HTTP(S) transport userinfo and reject query/fragment/embedded-auth URLs or credential-bearing resolution/dependency links before `bun.lock` is written.
- `vendor/bun/src/install/wasi_platform.rs`, `vendor/bun/src/install/PackageManager/PackageManagerOptions.rs`, `vendor/bun/src/install/PackageManager/PackageManagerEnqueue.rs`, and `vendor/bun/src/install/PackageManager/install_with_manager.rs`:
  - Track explicit `--frozen-lockfile` / `bun ci` (`Enable::EXPLICIT_FROZEN_LOCKFILE`) separately from `--production`, so `bun ci` / `--frozen-lockfile` reject a missing lockfile (`LoadResult::NotFound`) or an existing lockfile needing Wasm platform reconciliation, while `bun install --production` still succeeds on a fresh project with no lockfile.
  - Strip URL userinfo from existing `bun.lock` package URLs and force-save the sanitized lockfile.
  - Apply all Wasm package substitutions (`esbuild` -> `esbuild-wasm`, `lightningcss` -> `lightningcss-wasm`, `rollup@4` -> `@rollup/wasm-node`) strictly post-resolution in `get_or_put_resolved_package_with_find_result` after Bun resolves the requested package's own range or dist-tag to an exact semver version (before scheduling the native package's tarball download), requiring an exact-version Wasm companion; `reconcile_wasi_resolved_substitutions` covers existing lockfiles loaded from disk.

### Why

- Preserves all security guarantees documented in `docs/install.md` and `docs/lockfile-migration.md` and exercised by `tests/install/security.ts` and `tests/install/migration-review.ts`: no URL userinfo or echoed secrets in `bun.lock`, metadata caches, diagnostics, or request headers; no silent acceptance of malformed/unsupported integrity hashes.
- Prevents `bun ci` / `--frozen-lockfile` from installing without a lockfile or installing incompatible native binaries from a native `bun.lock`.
- Ensures major-filtered Wasm substitutions (`rollup@4` -> `@rollup/wasm-node`) apply whether requested via an explicit semver range or via a dist-tag like `latest`.

## Classification

| Patch or source | Class | Change |
| --- | --- | --- |
| `patches/bun/0033-wasm-sanitize-credentials-enforce-integrity-frozen-l.patch` (`schema.rs`, `npm.rs`, `wasi_platform.rs`, `migration.rs`, `yarn_berry.rs`) | WASI port | Enforce WASI credential sanitization across installs and migrations, metadata secret filtering, and post-resolution Wasm package substitution. |
| `patches/bun/0033-wasm-sanitize-credentials-enforce-integrity-frozen-l.patch` (`npm_lock.rs`, `bun.lock.rs`, `PackageManagerOptions.rs`, `install_with_manager.rs`) | Upstream bug fix | Reject malformed/unsupported integrity digests and enforce explicit frozen-lockfile presence/compatibility on WASI without blocking fresh `--production` installs. |

[Ledger scope and pinned revisions](scope.md).
