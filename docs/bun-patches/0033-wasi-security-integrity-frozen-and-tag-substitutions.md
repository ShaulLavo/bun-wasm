## Patch 0033: WASI credential sanitization, strict integrity verification, frozen lockfile enforcement, and resolved dist-tag substitutions

Class **WASI port** and **Upstream bug fix**. Applies to `vendor/bun` on branch `wasm` on top of Bun revision `a7733435cf40429e3b35c36072769df2052b80f1`, exported as `patches/bun/0033-wasm-sanitize-credentials-enforce-integrity-frozen-l.patch`.

### Local changes

- `vendor/bun/src/options_types/schema.rs`: under `#[cfg(target_os = "wasi")]`, `NpmRegistry::from_url` strips URL userinfo instead of promoting it into registry credentials, matching the documented credential policy in `docs/install.md`.
- `vendor/bun/src/install/npm.rs`: under `#[cfg(target_os = "wasi")]`, `Scope::build` rejects query-bearing or embedded-auth registry URLs before making requests, and `PackageManifest::parse` passes scope secrets to `wasi_platform::adapt_packument_json` so unsafe metadata responses fail before caching or lockfile serialization.
- `vendor/bun/src/install/migration/npm_lock.rs` and `vendor/bun/src/install/lockfile/bun.lock.rs`: under `#[cfg(target_os = "wasi")]`, non-empty malformed or unsupported integrity strings reject with an integrity error (never echoing the supplied string) instead of degrading to `Integrity::default()`.
- `vendor/bun/src/install/wasi_platform.rs`, `vendor/bun/src/install/PackageManager/PackageManagerEnqueue.rs`, and `vendor/bun/src/install/PackageManager/install_with_manager.rs`:
  - Reject `bun ci` / `--frozen-lockfile` when the lockfile is missing (`LoadResult::NotFound`) or when an existing lockfile requires Wasm platform reconciliation.
  - Strip URL userinfo from existing `bun.lock` package URLs and force-save the sanitized lockfile.
  - Run post-resolution Wasm substitution checks (`reconcile_wasi_resolved_substitutions`) so dist-tags and wide ranges (such as `rollup@latest` resolving to `4.0.0`) substitute their Wasm package (`@rollup/wasm-node@4.0.0`) after the tag resolves.

### Why

- Preserves all security guarantees documented in `docs/install.md` and exercised by `tests/install/security.ts`: no URL userinfo or echoed secrets in `bun.lock`, metadata caches, diagnostics, or request headers; no silent acceptance of malformed/unsupported integrity hashes.
- Prevents `bun ci` / `--frozen-lockfile` from installing without a lockfile or installing incompatible native binaries from a native `bun.lock`.
- Ensures major-filtered Wasm substitutions (`rollup@4` -> `@rollup/wasm-node`) apply whether requested via an explicit semver range or via a dist-tag like `latest`.

## Classification

| Patch or source | Class | Change |
| --- | --- | --- |
| `patches/bun/0033-wasm-sanitize-credentials-enforce-integrity-frozen-l.patch` (`schema.rs`, `npm.rs`, `wasi_platform.rs`) | WASI port | Enforce WASI credential sanitization, metadata secret filtering, and post-resolution Wasm package substitution. |
| `patches/bun/0033-wasm-sanitize-credentials-enforce-integrity-frozen-l.patch` (`npm_lock.rs`, `bun.lock.rs`, `install_with_manager.rs`) | Upstream bug fix | Reject malformed/unsupported integrity digests and enforce frozen-lockfile presence/compatibility on WASI. |

[Ledger scope and pinned revisions](scope.md).
