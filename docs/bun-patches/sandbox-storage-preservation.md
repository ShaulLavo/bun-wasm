# Sandbox source preservation

Class **Host feature**, original sandbox adapter. No upstream source is copied.

The workspace catalog (`waffle/workspaces`: `list`, `create`, read-only `open` and
`remove`) is consumed from Waffle 0.0.174, source
`d63fb82f539b953606b6f624d0c56de2810efb77`. Each template's runtime opens its catalog
workspace by id through `createRuntime({ filesystem: { name } })`, so idle workspaces
stay listable.

The sandbox retains complete user trees before reclaiming idle installed projects.
Its catalog adapter, policy, bounded reader, snapshot index, restore markers, and editor
recovery live in `sandbox/src/workspace-*.ts`, `editor.ts`, and `sandbox.ts`. The side index
uses native strict IndexedDB transactions and immutable snapshot identities.
Acknowledgement removes only the matching snapshot after the restored tree flushes.

Only exact catalog-owned generated roots are omitted. Dotfiles, unknown build and
dist paths, files outside the app, binary bytes, deleted template files, and empty
directories are retained. Restored files use the kernel's mode 0644 and directories 0755.
Restored mtimes are deliberately fresh. Links, sockets, hard links, nondefault
modes, incomplete template seeds, file payloads over 8 MiB or 10,000 retained entries,
and reads exceeding five seconds refuse eviction and keep the original workspace.

Waffle owns the catalog, workspace locks and deletion. A workspace a tab holds
fails to open with `EBUSY` and is kept. The adapter reads an idle workspace through a
read-only catalog session, closes it, then removes it; it never touches Waffle's
IndexedDB schema or lock names. Restore rewrites the workspace root around the
runtime's mounts. Preservation failure never authorizes
deletion. Live recovery reclaims only idle projects and retries the failed phase
once. Active-project destruction is outside this adapter.

Pure checks, native IndexedDB checks, and the shared Browser guest site producer
are registered through feature-owned check manifests. The producer packages the
sandbox and playground once from its already-built guest. Browser consumers verify
the same file inventory and guest identity before using that artifact.

Explicit saves of unchanged documents receive their own pending identity, so they
cannot hide another document's failed save. Storage retries share an engine
download already in progress. A terminal filesystem startup failure can be
retried by manual page reload only before any editor document, text or pending
save exists; active source remains in the current page.
Ownership loss remains terminal and retains Reload even when the pending startup
request rejects afterward; it cannot be recategorized as a storage Retry.
