## Captured Boolean

Runtime JavaScript shares a realm with the program, so a program that replaces
`globalThis.Boolean` changed what the runtime did: `expect(x).toBeTruthy()`
called the replacement. `src/js/bootstrap.js` now captures `Boolean` before any
program code runs and exposes it as `internal.primordials`. Each runtime module
that converts to a boolean binds it with
`const { Boolean } = internal.primordials;`, and the browser host modules bind it
at module scope. Call sites are unchanged.

This is original code. It touches local adapters of Bun and Node sources only by
adding that binding; no upstream source is copied or updated.
`scripts/generate-bun-console.mjs` emits the binding into the generated Console
constructor. `no-restricted-globals` in `.oxlintrc.json` rejects a bare
`Boolean` in runtime, browser host and preview page modules.

The prebuilt bundles that oxlint ignores (`intl.js`, `temporal.js`,
`streams_polyfill.js`, `node_stream_core.js`, `ws_builtin.js`) and Bun's own
builtin modules still read the global.

## Classification

| Patch or source | Class | Change |
| --- | --- | --- |
| [`src/js/bootstrap.js` and runtime modules](#captured-boolean) | Host feature | Runtime boolean conversion no longer reads a global the program can replace. |

[Ledger scope and pinned revisions](scope.md).
