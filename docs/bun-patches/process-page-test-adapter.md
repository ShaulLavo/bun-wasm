# Process page test adapter

Class **Host feature**, **original test adapters** in
`web/tests/process-page-adapter.ts` and `web/tests/process-page-assets.ts`.
No upstream Bun, Node or WebKit code is copied or patched. The original command
and page remain unchanged from bun-wasm
`3b46c7fb6cc4eef1fb5493d05ebf16a90473d396`.

The local result check requires a transported non-null record, strict success,
the complete ordered 23-case inventory, and an actual `errors` array equal to
`[]`. That array carries the original host's `pageerror.message` evidence, not
console output. Missing results remain distinct from present wrong results;
the eventual shared policy must set `requireResult: true`. Partial checks and
currentTest survive failure. Observation waits for complete original-module
finalization, not the provisional desktop global.

Filesystem options derive from the published Waffle `RuntimeOptions` type.
Waffle 0.0.110 supports `filesystem.name`; omitting `mode` preserves IndexedDB
fast mode. The exact native name is `bun-process-${run}`, matching the approved
`ownedDatabase("bun-process")` policy. A local registration callback confirms
that name before opening; it does not implement the shared wire ACK or ledger.

Asset preparation invokes only the existing `processBundle("supervisor", out)`
in an owned Bun subprocess, retaining its captured-bundle branch. Cancellation
kills that producer and awaits exit before settling. If exit remains unconfirmed,
the promise stays pending and the host must retain scratch under its cleanup
bounds. Every output file maps lazily below `/current/`, including chunks, Worker
siblings, mirrors, maps and index HTML. Mapping rejects symlinks and preserves
Blob MIME types. Preparation never deletes caller-owned or captured input data.

These helpers are not a native runner. The pinned package has no supported shared
test-host export. Native dispatch, page roles, early error hooks, reporting,
retirement and exact-name storage cleanup remain unwired. The same-process
monotonic calculation rejects future or nonfinite start times and retains the
120-second absolute limit, 90 seconds from navigation completion, and original
10-second page waits. It is not a watchdog. Artifact and benchmark modes are
unchanged.
