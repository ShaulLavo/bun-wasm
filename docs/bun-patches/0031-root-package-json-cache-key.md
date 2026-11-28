## 0031 root package.json cache keys when PWD is /

File `0031-install-avoid-double-slash-root-package.json-cache-k.patch`. Class
**Upstream bug**. Upstream `src/install/PackageManager.rs`,
`src/install/PackageManager/WorkspacePackageJSONCache.rs`, and
`src/install/PackageManager/updatePackageJSONAndInstall.rs` at Bun revision
`a7733435cf40429e3b35c36072769df2052b80f1`.

When a project lives at the POSIX filesystem root (`top_level_dir == "/"`),
`strings::without_trailing_slash(b"/")` returns `b"/"`. Concatenating `b"/package.json"`
in `PackageManager::init` and `update_package_json_and_install_with_manager_with_updates`
produced `b"//package.json"`, whereas `AutoAbsPath::init_top_level_dir().append(b"package.json")`
(used by `pnpm.rs` during `pnpm-workspace.yaml` migration) produced `b"/package.json"`.

`WorkspacePackageJSONCache` keyed its map on the raw byte slice, so the same root
`package.json` was cached twice under `b"//package.json"` and `b"/package.json"`. Edits
written through one key (such as migrating `pnpm-workspace.yaml` or updating catalog
ranges during `bun update --latest`) were invisible to callers reading through the other
key, causing empty installs or stale lockfiles whenever a workspace ran at `/` (the
default mount root in WASI sandboxes).

The patch strips a lone root `/` prefix before appending `SEP_PACKAGE_JSON` in
`PackageManager.rs` and `updatePackageJSONAndInstall.rs`, and normalizes leading `//`
prefixes to `/` in `WorkspacePackageJSONCache::get_or_insert` on non-Windows targets.

## Classification

| Patch or source | Class | Change |
| --- | --- | --- |
| [0031](#0031-root-package.json-cache-keys-when-pwd-is-/) | Upstream bug | Avoid `//package.json` vs `/package.json` key mismatches in `WorkspacePackageJSONCache` when the workspace root is `/`. |

[Parent context](bun-patch-series.md).

[Ledger scope and pinned revisions](scope.md).
