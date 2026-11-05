# Prepare C1 before the report claim

Status: Approved. This is control tooling, not part of the C1 product cohort.

The product checkout remains at `ffbccf9a4bdf9628a75d751b0160ce79ba842ce0`,
tree `27e95136c2e3ee91897c206b96184c2cef5fa55b`. Its parent union is
`bdbac44b3e078d29a940232ca23971e44786fc4b`, tree
`230939d6d9706d743d439dd909b89e3e79913ade`.
Do not copy these control scripts into that checkout or run its producer from
this older control checkout. Pin this control commit separately.

Use the parent's T3-prepared, clean product checkout. Supply a JSON config
matching `C1PreflightConfig` in `scripts/c1-producer-preflight.ts`.
`scripts/c1-producer-inputs.json` owns the required input and copy inventory.
Generate file identities with `fileIdentity`, and copy identities with
`copyTreeIdentity(name, source)`. Every identity must come from actual inputs.
The dependency donors must have the same frozen manifests as the product.
Install them privately with `--frozen-lockfile --ignore-scripts --backend=copyfile`.
Never run lifecycle scripts to manufacture a passing preflight.

All roots must be absolute, absent, mutually disjoint, and outside input roots.
The report's parent must already exist. The command has one argument, the
preserved unit3 controller template. Its pinned bytes are also retained as
`scripts/fixtures/c1-unit3-controller.txt`. The executable is an absolute Python
interpreter. The PR458 guard is `scripts/producer-start.ts`, run with Node 24 or
later. Both interpreter and Node have required byte identities.

```sh
source env.sh
bun /pinned/control/scripts/c1-producer-launch.ts /private/config.json check
bun /pinned/control/scripts/c1-producer-launch.ts /private/config.json dry-run
```

`check` validates every input read-only, apart from disposable private Git
indexes. Every mode then runs the sourced recipe entry proof described below,
at the configured private root, and removes that root again. `dry-run` also
exports the exact tracked product source as an input snapshot and stages the
product copies there. This snapshot is not a Git checkout. Neither mode invokes
the guard, controller, guest builds or native builds.
An absent input or changed identity is a blocker, not an admitted product result.

After independent review, the parent supplies the fresh unit 6 authority record
and uses the normal runner for the same entry point with `launch`:

```sh
C1_AUTHORITY_PATH=/parent/issued/unit6.json \
  bun /pinned/control/scripts/c1-producer-launch.ts /private/config.json launch
```

The record must have `unit: "6"`, `producerAuthorized: true` and
`authorizedUnits: 1`. Its `source.runnerFixCommit` and `source.runnerFixTree`
name the product, `freshRoots` names the configuration's report, artifact,
private and browser scratch roots, `control.head` and `control.tree` name this
control checkout, and `candidateConfig.sha256` is the SHA-256 of the
configuration file's bytes. The exhausted unit 4 and unit 5 records are refused
by name. Authority is checked after input validation and before the sourced
entry proof.

The configuration's `browserTmpRoot` is a fourth fresh root for the browser
matrix. The product runner creates its TMPDIR as
`<root>/bun-wasm-engine-interruption-XXXXXX`, 36 bytes longer than the root.
machine-fleet keeps a browser TMPDIR at 48 bytes or fewer because Chromium adds
about 45 bytes for its singleton socket, so the root may have at most 12 bytes,
for example `/work/tmp/c6`. Its parent must be a physical path. Unit 5's
34-byte `<private>/t` would have become 70 bytes. Pre-claim also checks that the
exact product still derives the TMPDIR this way. The launcher creates the root
with mode 0700 next to the private root and removes it in the same teardown,
after the outer owner drains the recipe group.

## Sourced recipe environment

The controller's first recipe is
`source jsc/common.sh; check_jsc_inputs_stamp; $BUN scripts/build-wasi-sysroot.ts`.
`jsc/common.sh` sources the product `env.sh`, which prepends
`$WASM_TOOLS/cmake/bin`, `$WASM_TOOLS/ninja`, `$CARGO_HOME/bin`, the private
Wasmtime, Binaryen and wasm-tools directories, and `$WASI_SDK_PATH/bin` on
every sourcing. Unit 4 staged CMake and Ninja into the private `WASM_TOOLS`, so
those copies shadowed the canonical tools that the original sysroot receipt
pins, and the builder correctly refused the receipt.

The donor identity still covers the full tool selection, but
`receiptCanonicalTools` (CMake and Ninja) are not staged. The sourced PATH then
reaches the receipt's canonical tools, which the prepared environment places
next. No receipt, validator or native input changes.

Before any claim, `scripts/c1-producer-entry.ts` stages the private copies at
the configured private root and runs under `bwrap` with the whole filesystem
read-only and no network. Only the private root is writable. The JSC root and
WebKit object store get discarded overlays, so the recipe's temporary index
and Git objects never reach the native backing. The product root gets a
discarded overlay, with the staged product copies mounted where the claimed
producer puts them. In that view it:

1. sources `env.sh` once as the Browser and tools recipes do, then
   `jsc/common.sh`, then `env.sh` twice more, and requires every round to
   resolve the same tools and values;
2. compares the product's `wasiSysrootInputs` result, with the Waffle
   directory its builder resolves, against the original sysroot receipt,
   field by field;
3. compares `jsc_inputs_hash` against the original JSC input stamp;
4. requires every pinned tool on the sourced PATH to have its configured
   bytes, CMake and Ninja at the receipt paths, SDK tools from the native SDK,
   and Wasmtime, Binaryen, wasm-tools and Rust from the private copies;
5. runs the controller's exact native recipe string, which must take the
   original receipt's verification branch.

Product and native stat and Git status are compared before and after.

The launcher validates all inputs before calling the exact PR458 guard. The
absolute guarded command is Bun running this control checkout's `after-claim`
entry. Only after the claim does it prepare private dependencies in the product
checkout, private cache copies, and pinned release archives. It renders the
preserved controller with private setup removed, inherited prepared environment,
and Network metadata from the single authenticated receipt read. It adds the
default Browser, separate source-cache Browser, and tools recipes before the
split producer. The source-cache profile uses `engine-host,bun-build`, without
`bun-transpiler`, and keeps its artifact and receipt separate from the default
Browser. The original controller, reports, authority records,
Network handoff, native backing, and earlier product deliveries are not edited.

The guard claim is retained on every outcome. The controller retains reports
and artifact outputs. The outer launcher owns its new dependency destinations, source outputs, and
private root. It removes them only after the controller process group drains,
including cancellation. The adapted Python cleanup stops its direct child and
writes `controller-cleanup.json`; the outer launcher writes the authoritative
`cleanup.json` after filesystem teardown.
It never removes tracked nested `node_modules` fixtures. Relative fixture
symlinks are preserved, including dangling ones inside the copied tree. Internal
absolute cache aliases are rebased to private relative links; external aliases
are rejected. Tool copying uses an explicit selection, not arbitrary old caches.
No hard links are used.

The prospective controller writes `DELIVERY.json` once. Its inventory covers
all delivery payload files but excludes the manifest itself. The outer
`RESULT.json` records the final manifest hash. The executable sealing regression
checks both identities against the actual synthetic files. The original unit3
controller fixture and historical evidence remain unchanged. No earlier delivery
may be resealed. Producer completion still requires independent parent byte intake.


## Every recipe runs in the sourced product environment

The prepared environment scrubs ambient Rust flags, launcher overrides and the
Playwright cache path. The adapted controller's `run()` then prefixes every
recipe with `RECIPE_PRELUDE` (`source ./env.sh`), exported by
`scripts/c1-producer-entry.ts`, exactly as CI and the product build scripts
start. env.sh restores `CARGO_TARGET_WASM32_WASIP1_RUSTFLAGS` against the
native sysroot and selects this host's Playwright cache. `stages.json` records
the executed command, prelude included.

Without it, three later stages break or diverge:

- The split producer captures core inputs unsourced, while
  `build-bun-core.sh` sources env.sh before its own capture. The core receipt
  then records the target flags and the producer rejects it after the build
  (`Program input compatibility mismatch`). `engine-producer.ts verify` and the
  outer publication captures have the same gap.
- The source-cache Browser recipe evaluated only the guest tool helper, so it
  lost the patched-sysroot link flags that CI gets from `source env.sh`.
- Browser stages picked whatever Playwright cache the caller had.

The pre-claim proof runs the native recipe through the same prelude, and its
first probe round is the prelude alone. Repeated sourcing must stay identical.

The JSC embedding stage alone binds
`BUN_WASM_LAUNCHER="$BUN_WASM_ENGINE_ROOT/launcher/bun-wasm"`, the launcher the
split producer builds and receipts. Its handshake would otherwise fall back to
`$CARGO_TARGET_DIR/release/bun-wasm`, which this pipeline never builds. The
binding is stage-local: a global value would make the producer's launcher step
try to admit a supplied launcher, and preflight refuses ambient
`BUN_WASM_LAUNCHER` and `BUN_WASM_LAUNCHER_RECEIPT`.

## Complete outer publication

`scripts/c1-controller-publication.ts` loads validators from the exact approved
product checkout, not from this older control tree. It captures source, vendor,
and native inputs before the build, after validation, and immediately before
staging. Each later capture must equal its original capture. It records a fresh
vendor patch bundle and generated code, retains the original native backing
receipts and headers, and copies the original shell ZIP and sidecars unchanged.
No old guest or component candidate is selected.

The controller runs the maintained guest smokes for the default and source-cache
Browser profiles, the JSC embedding check, split verification, and the normal
Chromium, Firefox, and WebKit publication matrix.

Each smoke variant restages product `dist`. The admitted shell is mode 0444 and
the split producer copies that mode into `split/dist`, so unit 5's second
variant could not overwrite its own earlier copy. Staging now writes a fresh
0644 copy beside the destination and renames it over the task-owned file. The
original and `split/dist` files keep their bytes, modes and inodes.

The `publication-matrix` command runs the product runner with
`TMPDIR=TMP=TEMP=browserTmpRoot`. When the runner reports its scratch directory,
the wrapper checks, while it exists, that it is a direct physical child of the
root and at most 48 bytes, and stops the runner otherwise. It records the result
in the report as `publication-matrix-tmpdir.json` and requires the root to be
empty after the runner exits. Completion requires their
actual successful exits and retained evidence, matching original build receipts,
served gzip bytes, and complete phase custody.

The module exports two read-only pre-claim helpers:

- `publicationEvidencePaths(native)` returns eight absolute original evidence
  paths for `{ jsc: string, shell: string }`. The parent authenticates every path
  in `native.files` before the guard.
- `validatePublicationEvidence(native)` checks the original JSC header identity
  and shell origin, ZIP, and sidecars without writing any files.

The shell root is the grandparent of `native.shell`. Select an original root
that actually retains its ZIP; do not fill a historical incomplete root with new
files. The JSC header manifest remains at the original native delivery path.

The delivery retains `inputs/runtime107-release.tgz` because the exact product
registry requires that legacy filename. Its bytes remain the admitted runtime
109 archive. Both the fd3 artifact and its original Network receipt are copied
under `inputs/network/` and reauthenticated before completion. Neither is rebuilt.

Before either completion status is written, the exact product's
`requireCompletePublicationFiles` validates the actual staged files. The
single-write `DELIVERY.json` still excludes itself from its inventory, and the
outer `RESULT.json` binds its final hash. These statuses do not grant parent byte
admission, C1 host qualification, application acceptance, or deployment.
