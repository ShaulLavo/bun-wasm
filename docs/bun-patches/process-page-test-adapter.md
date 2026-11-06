# Process page test adapter

Class **Host feature**, **original test adapter** in
`web/tests/process-page-adapter.ts`. No upstream Bun, Node or WebKit code is copied
or patched. The command and page remain unchanged from bun-wasm
`3b46c7fb6cc4eef1fb5493d05ebf16a90473d396`.

The local preparation records the complete ordered 23-case correctness inventory,
validates strict success and the separate page-error message array, and retains
partial checks and the current case. It observes results only after a supplied
original-module completion promise settles. The tests collect labels from the
original registrations without invoking their bodies and execute the original
outer finalizer with isolated runtime and Worker consumers.

Filesystem options derive from the published Waffle `RuntimeOptions` type.
Waffle 0.0.110 supports `filesystem.name`; omitting `mode` preserves its IndexedDB
fast default. The local callback seam requires exact run-owned name registration
and acknowledgement before calling the supplied opener. It performs no deletion.
The shared host must own exact-name finish cleanup and verify foreign storage.

This is not a native runner. The pinned package has no supported shared test-host
export. Native dispatch, early error observation, reporting, retirement and real
storage cleanup remain unwired until that contract is delivered. The absolute
120-second command deadline, 90-second result wait, and 10-second page waits must
survive integration. Optional artifact and benchmark modes are unchanged.
