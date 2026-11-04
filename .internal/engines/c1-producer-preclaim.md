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

`check` performs read-only input validation, apart from disposable private Git
indexes. `dry-run` additionally exports the exact tracked product source as an
input snapshot, copies the validated dependency inventory, rechecks staged
identities, and removes its private copies. This snapshot is not a Git checkout.
Neither mode invokes the guard, controller, build recipes, or guests.
An absent input or changed identity is a blocker, not an admitted product result.

After independent review, the parent supplies the fresh unit4 authority record
and uses the normal runner for the same entry point with `launch`:

```sh
C1_AUTHORITY_PATH=/parent/issued/unit4.json \
  bun /pinned/control/scripts/c1-producer-launch.ts /private/config.json launch
```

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
Chromium, Firefox, and WebKit publication matrix. Completion requires their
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
