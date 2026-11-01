# SpiderMonkey measurement setup

Status: Approved source setup only. This change authorizes no producer generation, admission, timing campaign, app census, build, release, or deployment. G3 and G4 runtime prerequisites remain blocked. The public107 production hold remains unchanged.

## Membership and candidate schedules

The owner removed Hermes from this campaign. The native labels are `quickjs`, `jsc`, `spidermonkey-interp`, and `spidermonkey-pbl`. Chromium adds `browser`. Browser is unavailable natively and is recorded separately from the four-arm native denominator.

`williamsSchedule` constructs the first row by alternating the lowest remaining index with the highest. Each subsequent row shifts every index modulo the arm count. Odd counts also require the reversed rows.

- Four native arms require four rows per balanced block. Eight candidate rounds repeat that block twice, so every arm has eight observations per workload. Each arm occupies each position twice, and each directed adjacent pair occurs twice.
- Five Chromium arms require ten rows per balanced block. Each arm occupies each position twice, and each directed adjacent pair occurs twice.

These are source defaults for a future registry, not measured results. The old ten-round native and six-round Chromium schedules are invalid for this membership. One app-census round is an explicit census, not a balanced timing experiment. Fewer than six timing observations and high relative MAD remain flagged, never dropped.

## Registry and receipt contract

`engine-arm-registry.ts` parses schema version 2. It keeps the plan's descriptor identity fields and adds complete `program` and `servedGzip` values using the authoritative `ProgramFiles` parser. The registry also requires the admitted launcher identity and a Browser receipt. Measurement labels do not register production engine kinds.

Every file identity contains an absolute path, a positive byte count, and a SHA-256 digest. Every arm has the same source commit and tree. All arms, including Browser, share one exact admission manifest and receipt. The manifest path must be the canonical `manifest.json` read by the owning producer verifier. A separate Browser generation stays blocked until its own authoritative verification contract exists. The two SpiderMonkey labels share identical core, side, and gzip identities, including paths. Their tier environments and cache identities differ.

Browser uses the production `single` program representation, the measurement kind `browser`, and the existing `browser-single` receipt profile. Its receipt includes `buildReceipt`, the identity of the original guest build receipt. The verifier checks that receipt with `verifyGuestBuildReceipt`, checks its source, and verifies the raw and gzip bytes.

The additional admission receipt is an integration contract, not existing producer output. Its fields are `kind: "engine-measurement-admission"`, `evidence`, `admitted: true`, `sourceCommit`, `sourceTree`, `manifestSha256`, and `files`. `files` contains complete absolute file identities for the admitted raw files, gzip files, launcher, and Browser build receipt. Each identity must also occur in the referenced reusable producer manifest, whose paths remain relative to that manifest.

`loadArmRegistry` calls `verifyMeasurementInput`. That function rejects synthetic evidence, verifies files, gzip roundtrips, and actual Wasm engine profiles, verifies the Browser build receipt, and invokes the owning `engine-producer.ts verify split` command. The exact canonical manifest is hashed again after the owning verifier returns. JSON flags alone cannot authorize a measurement. The producer must emit and support this contract before an actual campaign can start. This setup neither emits nor fabricates that output.

Source-only tests use explicitly synthetic receipts and text fixtures, not executable Wasm artifacts. The test-only `verifyArmRegistry(..., { synthetic: true })` option checks file identity logic. It does not provide a production CLI bypass.

## Connected consumers

The native runner requires `--registry` for Wasm measurement. The registry owns arm selection and launcher identity. The runner verifies the actual core and side selected by the launcher, passes tier settings in both the child process environment and guest `--env` arguments, and warms separate label-owned caches. Cold samples disable the Wasmtime cache. Failures remain observations, missing cells remain null summaries, and a failed campaign returns nonzero.

The census registrar and CLI reducer consume the registry. The reducer retains all registered arms and stages, rejects duplicate or unexpected cells, and checks source, program, tier, manifest, admission, and fixture provenance. Blocked, missing, and network-guard observations stay in the denominator. The size reducer keeps `core`, `gzip`, `side`, `sideGzip`, `rawBytes`, and `gzipBytes` for existing table readers. Unknown memory counters and the unmeasured common-core delta remain null.

`app-matrix/engine-arms.ts` supplies typed child requests and `runChromiumSchedule`. That scheduler creates a fresh driver context per arm and round, closes the context before the next arm, and retains blocked and failed workload cells. Cleanup is bounded to five seconds by default. A rejected or timed-out close stops before another context opens and throws `ChromiumScheduleError` with all collected outcomes, the cleanup error, and blocked records for every unattempted cell. This records unconfirmed cleanup, not physical or functional quiescence. Synthetic driver tests cover normal contexts, rejected close and a never-resolving close, with all fifty context attempts represented in the result or partial error. They do not launch Chromium or constitute browser acceptance.

## Compile-phase attribution

The native runner requests a host-only `BUN_WASM_COMPILE_PHASE_PATH` outside the guest mount. A future launcher emitter writes schema version 1 with `source: "launcher"`, `phase: "module-compilation"`, `clock: "monotonic"`, and a finite nonnegative `durationMs`. The duration must cover actual compiler spans, including both core and side where applicable. Cache deserialization and bootstrap are not compiler spans.

The current launcher has no emitter. Its compile value stays null. Guest stderr cannot supply this evidence, and cold wall time minus precompiled wall time is never treated as compile time. The Chromium driver likewise needs a direct host compile-phase measurement. Page-to-ready wall time is not an alternative.

## Remaining owner hooks

- Production kinds stay authoritative in `src/engine-kind.ts`. The exact no-Hermes interface checkpoint `9b1a24dd3caf359c61bc51f988cc8f6fa4d5ba04` registers only QuickJS and JSC. Its parser correctly rejects SpiderMonkey. The later reviewed G3 integration must register SpiderMonkey before this planned registry can admit it. No cast or duplicate kind table bypasses that gate.
- The producer owner must support the no-Hermes generation and admission extension above. The frozen producer does not yet satisfy this contract.
- The package and browser owner must pass the selected guest tier before the first worker starts. `censusChild` supplies the exact engine kind, label, tier, environment, program identities, and cache identity.
- The existing app-matrix and real Chromium UI driver must consume those requests and return the provenance checked by `verifyCensusProvenance`. Their current selectors are outside this change's write scope. No legacy command is emitted that pretends a PBL label is a production engine kind.
- The launcher and browser instrumentation owners must emit real compile-phase observations. Until then, compile measurements remain unavailable.

Independent review and CI are still required before integration into PR 455. This source setup is not runtime qualification.
