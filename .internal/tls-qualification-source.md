# Early browser PostgreSQL TLS source

Status: Approved source unit. Not a TLS application pass, producer grant, or byte admission.

`scripts/tls-qualification.ts` implements `pg-early` on Chromium. It requires an explicitly reviewed TLS source head and tree, pinned delivery and parent intake hashes, and the pinned source-release hash. No paths come from CURRENT. No guest build, pin change, C1 source copy, public route, or deployment occurs.

## Input contract

`--delivery` is the complete immutable delivery directory containing `DELIVERY.json` and `inputs/ADMISSION.json`. The semantic producer contract is `bun-wasm.complete-producer-delivery.v2`. The existing outer manifest has `source`, `files`, and `nativeBacking`, rather than a manufactured schema or TLS-ready flag. The runner reuses `requireCompletePublicationFiles`, `verifyPublicationBuilds`, and `verifyPublicationNativeBacking`.

`--admission` is Next's `independent-parent-byte-admission`, owned by `mcp:e5ea79c9-80ba-4f6e-b71a-4886c114af80`. It must independently admit the same delivery root and exact source. Its existing reference objects bind `deliveryManifest`, `producerAdmission`, `sourceRelease`, `canonicalReuse`, and `sourceArchive` by absolute path, byte count, and SHA-256. Its byte-intake and before/after/preseal custody checks remain required. The runner rehashes the complete inventory, rejects extra files and links, rechecks canonical original bytes, and compares the three custody snapshots with the parent's identities.

The explicit expected TLS head/tree and source-release hash are trust inputs supplied after independent source review. They are never inferred from a package version or a boolean. The intake tuple and the source release must both explicitly select runtime 0.0.110, relay 0.0.109 and host interface 1, and the intake must name QuickJS/JSC/browser. `tlsReleaseTuple` in `scripts/tls-qualification-inputs.ts` is the only accepted tuple. The old runtime107 and runtime109/relay109 packets, including the pre-TLS unit6 source `ffbccf9a`, cannot pass.

Complete dependency bytes must already be authenticated by the existing complete delivery inventory or its canonical-reuse `staged` records. A canonical original is identified by its retained absolute `originalPath`, delivery member `path`, byte count, and SHA-256. The runner does not mint a dependency receipt or grant source authority.

Both `--host-source/node_modules` and `--host-source/web/node_modules`, plus the entire supplied pg `node_modules`, must be ordinary-file trees with exact authenticated membership and no extras. Each project's `package.json` and `bun.lock` must be authenticated too. The pg project is the parent directory of the explicitly supplied pg `node_modules` directory. No dependency install occurs in this CLI. Missing existing inventory coverage produces `TLS_EXISTING_INPUT_CONTRACT_MISSING` before setup. Runtime version strings are only a consistency check after exact bytes have passed.

`--host-source` is a clean checkout of that same reviewed head/tree, with the real C1 `web/src/net/relay.ts`, runner, workers, and normal browser builder. Installed `waffle` must be 0.0.110 and `waffle-relay` must be 0.0.109. The page bundles these real source files. It does not copy C1 implementations or install dependencies.

`--pg-node-modules` is a separate, ordinary-file installation containing pg 8.16.3 and its dependencies. `--pg-tarball` and `--pg-tarball-sha256` pin the independently checked public pg 8.16.3 tarball. The runner compares every pg package file and rejects additions, changes, missing members, and links. It never changes repository pins or locks. Only preflighted pg files can be seeded. Their bytes are checked again immediately before the response that copies them into the guest. Authenticated host trees and frozen locks are rechecked before setup, dynamic module loading, and browser build. The bounded result retains the original absolute byte/hash identities of the parent intake, delivery manifest, producer admission, source release, source archive, canonical-reuse record, nine custody snapshots, pg archive, and frozen locks. Emitted host bundle identities are retained separately. Results above 256 KiB fail rather than truncate provenance.

## Future command

Run only after parent-reviewed production and independent byte intake. All path variables below must name real supplied inputs.

```sh
source env.sh
bun scripts/tls-qualification.ts \
  --stage pg-early --browser chromium --engine browser \
  --delivery "$TLS_DELIVERY" --delivery-sha256 "$TLS_DELIVERY_SHA256" \
  --admission "$TLS_ADMISSION" --admission-sha256 "$TLS_ADMISSION_SHA256" \
  --source-release-sha256 "$TLS_SOURCE_RELEASE_SHA256" \
  --reviewed-head "$TLS_REVIEWED_HEAD" --reviewed-tree "$TLS_REVIEWED_TREE" \
  --host-source "$TLS_HOST_SOURCE" \
  --pg-node-modules "$TLS_PG_NODE_MODULES" \
  --pg-tarball "$TLS_PG_TARBALL" --pg-tarball-sha256 "$TLS_PG_TARBALL_SHA256" \
  --database-machine "$TLS_DATABASE_MACHINE" \
  --database-address "$TLS_DATABASE_ADDRESS" --relay-address "$TLS_RELAY_ADDRESS" \
  --output "$TLS_RESULTS/pg-early"
```

The page and relay run together on `127.0.0.1`, ports 43839 and 43840 by default. `--page-port` and `--relay-port` override them explicitly. PostgreSQL runs as the remote Mesh user's private native process on a separately approved fleet host. That host needs writable `/work/tmp`, Bun, OpenSSL, `initdb`, `postgres`, and `pg_isready` on its command path. Ports 45433 and 45434 must be free. No container or image is created. The database and page machines need their existing fleet reservation and runner qualification before this command.

## What the fixture checks

The guest runs ordinary unmodified pg through `startRun`. Positive and TLS failure clients use literal `ssl: true`. The plaintext control alone uses `ssl: false`. The generated CA enters the guest filesystem and `NODE_EXTRA_CA_CERTS` before process start. It is absent in a fresh runtime for the no-extra-CA control.

The successful query reads `pg_stat_ssl WHERE pid=pg_backend_pid()` and requires `ssl`, matching backend PID, TLS 1.2 or 1.3, and a cipher of at least 128 bits. Separate fresh-process cases check missing extra CA, wrong hostname, SSLRequest rejection, and PostgreSQL's rejection of plaintext authentication.

The relay uses `waffle-relay/node`, with exact loopback origin, fresh signed token, and three exact logical destination entries. Each maps to the run-owned raw proxy. There is no TLS option on the relay. The page forces the WebSocket carrier and checks one real connection per case. Existing host fetch selection remains unchanged.

The raw proxy retains only bounded protocol headers and counters. It rejects raw startup bytes on TLS paths and any byte after an SSLRequest rejection. A separate native TLS destination uses the generated server certificate for the trust-failure cases and counts decrypted startup bytes. Its actual endpoint must first observe a known native TLS positive control. Trust-failure cases require zero plaintext bytes after physical connection drain. This native TLS control is not a pg query or a substitute for the browser guest.

This early runner does not establish public bundled roots, expired/not-yet-valid certificates, HTTPS/WSS breadth, the entire three-engine fixture matrix, or successful-client internal verification-event ordering. The PR 3 native/client tests and reviewed source still own that internal barrier. The result must not be described as full G1 or final TLS acceptance on its own.

## Ownership and cleanup

Preflight completes before directories, page builds, keys, database processes, relay, or browser creation. Cancellation is checked before validation, immediately after validation, and before every acquisition. Owners register release before acquiring a scratch directory, process, listener, runtime, relay, browser, context, page, or guest. A resource returned after cancellation still belongs to that release. The owned cleanup stack closes page consumers, Chromium, the page server, relay, raw sockets, remote native fixtures/PostgreSQL, and local scratch in reverse order. Remote scratch removal is checked on the actual database host. Per-case lifecycle data comes from the actual runtime `disposed` getter, the retained-consumer lease registrations used by the real runner and C1 adapter, and the native relay server's actual TCP active count. Both cleanup callbacks must resolve and those observations must show zero remaining leases and relay connections. Old completion booleans alone are rejected. Filesystem absence and child exits retain their actual error/status observations. Only bounded redacted results and resource ledgers remain. Credentials, keys, decrypted payloads, and guest stderr are not logged.

Source tests use tiny parser-only bytes. They assert that invalid evidence never calls setup, that source/hash/custody mismatches fail, that query/carrier/engine context is mandatory, and that teardown runs after setup and exercise failure. They do not create an admitted artifact.

## Integration prerequisites

The currently available delivery has no authenticated original-file coverage for a complete pg installation or the ignored host dependency trees and their frozen project locks. Those existing canonical inputs must come from the approved source/consumer handoff. This unit fails closed if they are missing; it does not collect hashes of arbitrary current installs and call them authenticated.

The canonical complete-publication helper still names `inputs/runtime107-release.tgz`. The one combined runtime110/relay109 production (`/work/reports/wave-20261105/bun/runtime110-qualification-contract/CONSUMER-CONTRACT.json`) must supply the real reviewed complete-delivery contract and matching host checkout. This unit neither renames a 107 or 109 file to 110 nor relaxes the canonical closure helper.

The only existing parent intake, unit6's `bun-wasm.c1-parent-byte-admission.v1`, does not satisfy this parser: it has no `kind`, `owner`, `parentByteIntakePassed`, `packetBytesAdmitted`, `tuple.engines`, `byteIntake`, `gates.beforeAfterPresealCustody`, `sourceRelease`, `canonicalReuse` or `sourceArchive`. The runtime110 intake must provide them, or this parser must be reconciled with its real schema in a reviewed change; it does not accept guessed equivalents.

The native TLS driver and exposed JS client are separate reviewed work. Their exact integrated source must enter the sole producer and independent parent intake before any live command. The future lifecycle and browser code here has only source tests, types, and lint in this task. Its first authorized live run must validate the remote native fixture, carrier, package preparation, teardown, and verification barrier. Missing functionality remains a failure, never a passing stub.
