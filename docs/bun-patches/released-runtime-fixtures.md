# Released runtime fixture adapters

| Area | Classification | Upstream source and revision | Local change | Reason |
| --- | --- | --- | --- | --- |
| `web/tests/process-runtime-fixture.ts`, `tests/helpers/filesystem-identity.ts` and their callers | Original test adapter | Waffle `packages/waffle/vfs/runtime-bridge.ts` at `d63fb82f539b953606b6f624d0c56de2810efb77` (0.0.174) | Allocate a standalone identity with `allocateVfsIdentity` and bind the fixture-owned port to it directly | A filesystem connection is an identity plus its doorbell port, and the fixture owns that port |
| `web/tests/terminal-output-fixture.ts`, its callers, and `web/tests/fixtures/telemetry-environment-worker.ts` | Original test adapter | Waffle `packages/waffle/browser/terminal-output.ts` at the same revision | Write into the broker-owned ring and dispatch its output notification | Generic workers publish terminal bytes through the bounded output ring |

These adapters call the released APIs. They copy no upstream implementation.
The filesystem adapter opens no temporary port pair: it binds the fixture's own
port to the identity. The terminal adapter rejects partial writes so a fixture cannot
silently lose bytes. Its notification remains separate from its write so tests
can prove that completion waits for queued terminal output.

The process-only fixture rejects directory-lease requests as unexpected
filesystem operations. Tests that need a directory lease use the real runtime.

The telemetry worker uses blocking ring writes for admitted children so the
page can grant output credit through its ordinary notification.
The direct page-root runner uses its existing stdout message transport. This
fixture tests both current launch paths and selects the transport from the request.

The base-program tests require the release's 24 programs and grant stdout both
write and poll rights. The runtime identity test checks one physical Waffle
installation across Bun, the base families, and the unchanged Bash source pin.
