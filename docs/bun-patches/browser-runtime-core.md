## Browser runtime core

Class **Host feature**, **original adapters** in `web/src/fs.ts`, `web/src/fs-worker.ts`,
`web/scripts/no-filesystem.ts` and `scripts/browser-build.ts`.

Waffle owns the WASI layer, descriptors, the filesystem kernel, persistence, workspace ownership and
storage. bun-wasm copies or wraps none of it. The playground and sandbox each open one
single-owner workspace through `createRuntime({ filesystem })` with `storage`, `name`,
`onBusy: "error"` and `workspaceOwnership`. They show Waffle's `WORKSPACE_BUSY` and
ownership-loss states with Reload. `web/src/fs-worker.ts` only imports `waffle/workers/fs`.

`web/src/fs.ts` re-exports Waffle's path `normalize` and adds a UTF-8 `decode` helper.
`web/scripts/no-filesystem.ts` is the filesystem a WASI instance or process ABI receives when it
holds no Waffle file. Node WASI owns the files of the headless Node runner, and guests without
preopens make no path call, so optional capabilities read as absent and any call throws.

Unbundled Node host adapters import Waffle's exported JavaScript memory helper through
`waffle/core/memory-views`, so headless CLI workflows stay dependency-free.
The original browser-build adapter resolves declared exports through the consuming app.
It validates the installed-package boundary and returns consumer-installed aliases for both
exported and relative imports, hiding isolated-cache directory names. No upstream code is copied.

## Classification

| Patch or source | Class | Change |
| --- | --- | --- |
| [`web/src/fs.ts`, `web/src/fs-worker.ts`, `web/scripts/no-filesystem.ts`](#browser-runtime-core) | Host feature | Original path helper, kernel worker entry and empty filesystem for guests that hold no Waffle file. |
| [`scripts/browser-build.ts` package resolution](#browser-runtime-core) | Host feature | Original installed-package resolver for the consuming app's Waffle exports. |

[Ledger scope and pinned revisions](scope.md).
