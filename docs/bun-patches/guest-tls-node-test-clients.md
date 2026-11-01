### Guest TLS Node test-client selection

The selector records the eight Bun-checked-in TLS client sources at Bun commit `9510e74152073d850a18758ca41114d8f214ffa6` (Bun `1.4.4`). It reads complete blobs with `git show`, checks the exact byte count, Git blob SHA-1, and SHA-256, and emits a deterministic census of 123 source cases in 38 bounded ledger groups. The selector does not copy or execute upstream server fixtures.

The source classification is explicit. `test-tls-check-server-identity.js` remains an original, unmodified identity oracle. Connected and pending sockets, abort cleanup, high-water marks, CA/client vectors, and the supported net.Socket WANT regression are ported to an external native fixture. The arbitrary Duplex stream-writes file remains deferred as a whole. Hostname and upgrade files retain their full case census while marking server-side, arbitrary-Duplex, Bun-native, HTTPS/HTTP/2, and process-lifecycle cases deferred. Every selected case starts as `not-executed`; optional evidence must bind the case ID, source hash, classification, runner, and qualification mode.

Files selected, relative to `vendor/bun/`:

- `test/js/node/test/parallel/test-tls-check-server-identity.js`
- `test/js/node/test/parallel/test-tls-connect-given-socket.js`
- `test/js/node/test/parallel/test-tls-connect-abort-controller.js`
- `test/js/node/test/parallel/test-tls-connect-hwm-option.js`
- `test/js/node/test/parallel/test-tls-client-verify.js`
- `test/js/node/test/parallel/test-tls-connect-stream-writes.js`
- `test/js/node/tls/node-tls-connect-hostname-verification.test.ts`
- `test/js/node/tls/node-tls-upgrade.test.ts`

The copied files carry Node.js/Bun repository MIT provenance. Files without an in-blob notice are marked as such in the ledger; future adapters must preserve the upstream license record and must use freshly generated certificates instead of expired historical fixture material.

Run a future selection from a Bun checkout or bare object database with:

```sh
bun scripts/tls-upstream-selection.ts \
  --checkout /work/projects/bun-wasm/vendor/bun \
  --reference 9510e74152073d850a18758ca41114d8f214ffa6 \
  --output /work/tmp/tls-upstream-selection.json
```

The command fails closed on a missing or changed blob, an unsafe path, a different reference, duplicate case IDs, or evidence that upgrades a deferred/oracle-only case into a guest pass. This record is a source ledger and compatibility selection, not an executed Bun guest TLS result.
