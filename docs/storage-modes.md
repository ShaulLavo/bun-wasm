# Browser storage modes

The playground and sandbox accept `?mode=fast` or `?mode=memory`.
Omitting the parameter selects `fast`. In the sandbox, combine it with the existing
`template` parameter, for example `?template=vanilla&mode=memory`.

- `fast` opens the page's IndexedDB workspace. A completed `flush()` checkpoints
  data and metadata; changes after the last completed checkpoint can be lost.
- `memory` keeps an isolated, nonpersistent workspace. Reloading discards its contents.

Any other mode name fails startup with `INVALID_VFS_SETTINGS`. Neither page falls back
to another mode or store. Missing storage capabilities also fail with a visible typed
error, including before filesystem construction finishes. Storage failures keep pending
editor text in the page and offer Retry.

In fast mode both pages keep their workspace in Waffle's workspace catalog, created the
first time it opens. The playground's is named `bun-wasm-workspace` (or
`bun-wasm-workspace-${template}` with a template). Each sandbox template's is named
`bun-wasm-sandbox-${template}`. Start fresh removes the workspace through the catalog.
Memory mode never touches the catalog. Physical backend overrides exist only in
conformance fixtures.

## One tab per workspace

A workspace has one owner tab. A second tab that opens the same workspace stops at
startup with "This workspace is open in another tab. Close it there, then reload." The
first tab keeps working. A reloading tab waits up to three seconds for its previous
document to release the workspace. If a tab loses its workspace anyway, it shows that
its unsaved changes are lost and offers Reload. `memory` tabs never share a workspace.

## Sandbox install retention

In `fast` mode, the sandbox keeps the workspaces tabs have open and one idle install.
It saves an older idle project's user tree, then deletes that workspace from the
catalog. Opening the template again creates a fresh workspace, restores the tree and
reinstalls packages. A workspace another tab holds is never deleted; hidden or frozen
tabs still hold theirs.

The saved tree keeps dotfiles, unknown build and dist paths, binary bytes, empty
directories, files outside the app directory, and intentional template-file
deletions. It leaves out only regenerable roots: the app's `node_modules`, its Bun
install cache, initialization markers, and catalog-owned framework outputs. An edited
package manifest cannot add exclusions.

The limits are 8 MiB of saved file payload, 10,000 saved entries and five seconds
for reading the tree. Paths and metadata need additional storage. Restored files use
mode 0644, directories use 0755, and modification times are fresh. Links, sockets,
hard links, other modes, incomplete seeds and failed or over-budget reads keep the
original workspace. Busy or unsaveable workspaces can exceed the one-idle target.

When a write runs out of space, the sandbox reclaims every other idle install, clears
the install download cache if that frees nothing, and retries the failed install or
checkpoint once. It waits for the post-install checkpoint before starting the dev
server. If saving still fails, keep the page open and copy unsaved text. Browser quota
estimates do not guarantee that a project fits, especially in private windows.

## Focused verification

After installing the pinned dependencies and building both pages:

```sh
source env.sh
(cd web && bun build.ts)
(cd sandbox && bun build.ts)
bun web/tests/browser-startup-mode.ts chromium webkit
```

The browser check uses the actual pages and filesystem workers. It verifies visible typed
errors, unsupported worker capabilities, unchanged workspace names, checkpoint persistence
and memory loss on reload. It creates no deployment and closes its browsers and listener.
