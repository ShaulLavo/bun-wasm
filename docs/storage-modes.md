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

Workspace names are `bun-wasm-workspace` for the playground and
`bun-wasm-sandbox-${template}` for the sandbox. Physical backend overrides exist only
in conformance fixtures.

## One tab per workspace

A workspace has one owner tab. A second tab that opens the same workspace stops at
startup with "This workspace is open in another tab. Close it there, then reload." The
first tab keeps working. A reloading tab waits up to three seconds for its previous
document to release the workspace. If a tab loses its workspace anyway, it shows that
its unsaved changes are lost and offers Reload. `memory` tabs never share a workspace.

## Sandbox storage

In `fast` mode the sandbox keeps every template's workspace. When a write runs out of
space, it clears the install download cache and retries the failed install or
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
