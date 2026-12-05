# Feature-owned check discovery

Add one `checks/<owner>-<feature>.json` file for a new script test or native fixture:

```json
{
  "owner": "runtime",
  "path": "scripts/example.test.ts",
  "localRuntime": true
}
```

Owners are `runtime`, `web`, `quality`, `package-extra`, `cmake`, `web-browser`,
`browser-guest` and `native`. `browser-guest` checks serve the playground site built from
the same commit's browser guest (`scripts/browser-guest-site.ts`). CI's selected Rust or PR-only Browser producer builds that
site once from its receipt-verified guest and uploads it with its identities
(`browser-guest-site`). Each Chromium and WebKit shard downloads it once and passes it
in `BUN_WASM_BROWSER_SITE`; each check verifies the site's closed inventory, guest and
receipt against the checkout before and after the browsers run, and never bundles it again.
A local run without that variable builds a site in scratch from `dist/bun-browser.wasm`.
Split native manifests default to QuickJS and may declare an `engines` array
containing a nonempty, unique subset of `quickjs`, `jsc`, `browser` and `spidermonkey`.
The native runner runs the runtime preflight once, then executes each
declared engine's fixtures without rebuilding guests or increasing fixture-group
concurrency. CI consumes only the producers selected by its explicit
`BUN_WASM_CHECK_ENGINES` subset; missing artifacts for selected engines fail. Without
that subset, local runs consume every declared engine. JSC selections require
its normal producer, including when the
manifest or fixture is removed. Shared-group manifests continue to infer their
engine from their matching producer and cannot declare `engines`.

Native paths name a directory under `tests/fixtures/`. The existing native gate
compares stdout, stderr and the expected exit through `test.sh`. SpiderMonkey
requires an absolute `SPIDERMONKEY_WASM` and runs the interpreter tier. CI includes
that producer in `BUN_WASM_CHECK_ENGINES`. The separate installer matrix and the
installer checks inside runtime preflight use `INSTALL_ENGINES`, retaining their
three supported engines.
Changed targeted fixtures and manifests select JSC from the verified base, head
and merge ancestor, including removals. Missing selected inputs fail the gate.
Native manifests may select `"profile": "shared-group"`; omission
keeps the ordinary split producer and selection. Shared native checks consume the Rust
job's launcher and the matching engine's shared program through
`bun scripts/test-checks.ts native --profile shared-group`. Shared `browser-guest` checks
run in Chromium against the same group build through
`bun scripts/test-checks.ts browser-guest --profile shared-group`. QuickJS and JSC
each verify the handoff once and run both checks in separate steps on the same runner.
Each check charges shared setup from the first workflow step to its 30-minute hang
cap. The paired runner has a 60-minute outer cap, including GitHub's action
preparation before the first step. Action timeouts round down, and cache actions
reserve time for GitHub's separate file hashing and cleanup.
SpiderMonkey's checks have separate runners. The Shared PIC sysroot proof requires every
selected check and fails on missing artifacts or capabilities. Processes keeps the split
selection. Other paths
name one script test, not a glob or command. The prefix must match the owner.
The runner rejects unknown fields, absent files, symlinks, unsafe paths and duplicate
owners. It sorts by repository path before invoking argv directly, without a shell.
Web manifests retain the three original subprocess batches with ordered `batch`
labels. A failed batch stops a local runner before later batches. Browser guest
manifests also accept these labels. CI puts the selected batches in up to three
measured shards per browser. A newly introduced batch gets its own shard until
grouped. Each shard runs its batches in separate subprocesses with `--batch NAME`.
Each batch's command deadline is twice the measured time of its checks in
`scripts/browser-guest-seconds.ts`, and at least two minutes. Setup is not charged
to it. A shard's job timeout is its longest group of batches plus 15 minutes for
setup and diagnostics; the Storage shard adds the limits of its artifact downloads
and source-cache checks. Every split `browser-guest` check needs a row in that
table, or selection fails. Give a new check a conservative estimate, such as three
times its local run, then replace it with the slowest time its PR's CI logs show.
A failed or timed-out batch leaves a log and
exit status and the shard runs the remaining batches before failing. CI retains
diagnostic files by batch. The required Processes gates wait for every shard and
reject failures, cancellations and unexpected skips. A producer-disabled run skips
the guest jobs.

`web-browser` manifests select `batch` labels. CI uses
`scripts/ci-web-browser-shards.ts` to discover every batch. Interface shares a
runner with preview navigation, and preview shares one with lifecycle. Other
batches get their own runner. Each batch has its own blocking step and five-minute
command hang cap. Runners get 15 minutes for two batches or 10 minutes for one,
including setup and cleanup. The command supervisor reports timeouts and
cleans up descendants. Individual test and hook timeouts still apply.

The parallel runners use `fail-fast: false`. A paired batch still runs after a
failure in the first batch when the job is active. The required Web host job
requires successful browser and unit jobs before running its smoke checks.
Local `test-web-host.sh --browser` runs both the discovered checks and smoke checks.

`localRuntime` retains the former local `check-runtime.sh` selection. It does not
add a second CI owner. The `runtime` owner runs in the compiled native fixture
job. Use `web` with `localRuntime: true` for source-only Node or Bun checks that
also belong in the local runtime preflight. Their Web gate stays blocking without
building native guests. The native selector reads registered harness paths and
fixture directories from the verified base, head and their merge ancestor,
including removed inputs. Every snapshot manifest must be a regular file with
valid metadata; empty files and symlinks fail selection.
Runtime manifests may also declare `inputs` as a nonempty list of exact repository
paths for their helpers and fixtures. These inputs select the existing native
preflight from the same three snapshots, including removed declarations.
Browser guest harnesses and their manifests select fresh production. Browser-only
PR inputs use the separate producer; independent native inputs and non-PR runs
retain the Rust route. Each route uses the existing guest entrypoints and bundles
the site once. Both routes retain the required browser and Processes consumers. A `browser-guest`
manifest may declare `inputs` as a nonempty list of exact repository paths for
feature source or helpers that also need this gate. The selector reads these inputs
from the same three snapshots, including removals. The check keeps its Browser guest
owner and split or shared-group profile. Unrelated Web source and docs stay outside
this producer selection. Source-only `web` checks do not declare producer inputs.
Seven overlapping probes belong to Web CI only; Web also
owns the runtime type project. The native fixture runner sets `BUN_WASM_CI_CHECKS=1`
so `test.sh` runs only Rust-owned probes, without repeating those Web checks.
Local fixture commands still run their original complete runtime preflight.

The Linux native CI step explicitly sets `BUN_WASM_RUNTIME_JOBS=3`. The runtime owner
keeps unclassified files in their original single Bun process. At the same time,
it starts files marked `"isolation": "process"` in separate processes across the
bounded worker slots, taking another isolated file as each slot becomes free. That opt-in
belongs only to runtime manifests whose controls write private scratch outputs
and read produced engine inputs. New files default to serial execution. Ordinary SM
fixtures, suppressed-error controls, and loop controls remain serial because they use a
shared build target or producer compile commands. Audited process-isolated controls
use separate file processes, retaining their internal order, mocks, assertions,
profile settings and hang caps. No test or compilation is added to the plan.

Without this variable, or with `1`, the runtime command is unchanged. Other values
fail before starting checks. The bounded mode sets `RAYON_NUM_THREADS=2` for 2 workers
and `RAYON_NUM_THREADS=1` for 3–4 workers, and owns
a temporary root for `TMPDIR` and `WASM_TABLE_TMP`. It uses the existing command
supervisor with `--until-exit`, preserving each file's existing deadlines rather
than adding an aggregate deadline. Failure stops pending files and waits for
active files. Cancellation requests the supervisor's existing stop state and
drains descendants before removing owned scratch. Other platforms retain the
default command and reject the bounded option.
The existing blocking native verdict and later exports stay in place.

The native CI step sets `INSTALL_ENGINES` from its ordinary JSC producer selection.
The tarball installer matrix runs QuickJS and Browser, adding JSC only when that
producer is selected. Installer source, fixture, and helper changes select JSC.
`INSTALL_ENGINES` accepts a nonempty comma-separated subset of `quickjs,jsc,browser`
without whitespace, unknown names, or duplicates. It cannot be combined with
`INSTALL_ENGINE` or `BUN_WASM`. Without the subset, the matrix still runs all three
engines, or the singular `INSTALL_ENGINE` with its optional `BUN_WASM` override.
A selected missing artifact fails the check. No file-existence filter changes selection.

Package tests and Web's own test directory keep their existing narrow globs.
Do not also register those files. Browser matrix jobs, deadlines, environment,
producer selection, cache inputs, conditional gates and shared artifact producers
stay in their existing scripts and workflow steps. The CMake probe remains after
its prerequisite step. No discovered native fixture can request a rebuild.

```sh
source env.sh
bun scripts/test-checks.ts runtime --list
bun scripts/test-checks.ts native --list
bun scripts/migrations/discover-checks.ts --check
bun test scripts/test-checks.test.ts scripts/ci-quality.test.ts
```

The migration proof reads the immutable old command lines from Git and compares
the selected sets and owners. It checks all original entries, while allowing new
feature-owned tests. It also checks that the two automatic directory commands
stay unchanged. `--write` recreates the original feature manifests. It does not
remove later additions. New script tests must have a manifest; pre-existing
non-CI probes are not silently added to CI.

Feature PRs also run `scripts/feature-versions.ts <base-sha> <head-sha>` in quality
CI. It rejects package, Cargo and local lockfile version churn. Release and
required consumer-pin PRs use their corresponding `release` or `consumer-pin`
label to identify the deliberate exception. No label is needed for feature work.

## A shared-group fixture with more than one command

A native check with `"profile": "shared-group"` may add `"entry": "<name>"` in a second
manifest for the same fixture directory. The entry names another command of the fixture: the
runner reads `cmd.<name>` and compares stdout with `expected.<name>.txt`, where a manifest
without an entry uses `cmd` and `expected.txt`. Each command runs once, or once per
SpiderMonkey tier, with the same 120,000 ms bound, and a wrong exit, wrong output or timeout
of either fails the native shared-group owner.

- A check's identity is its owner, profile, path and entry. Its id is the path, or
  `path#entry`, and that id is what selection, batching, the runner's arguments and its
  result labels carry. Two commands of one fixture share a path, so nothing compares paths.
- An entry name is lowercase letters and digits in words joined by single hyphens, at most
  32 characters. Both of its files must be regular files in the fixture, checked at discovery
  and again before launch. The command is passed as an argument vector.
- The same id twice is an error, and so are two manifests without an entry for one path.
  Only native shared-group checks may share a path. No other owner or profile takes an entry.

`tests/fixtures/shared-wasm-memory` uses this for its 200-worker lane lifetime run
(`checks/native-shared-wasm-memory-lifetime.json`, `cmd.lifetime`), which then starts one
more guest to show that the launcher still serves a new group.

## Native probes consume a producer checkpoint

`native-probe` names a script test and a nonempty `inputs` list of exact
repository paths. The native selector reads those paths and their manifest at
the base, head, and merge ancestor, so deleted probes still select prerequisites.
Lightweight `cmake` utilities must not execute a live probe.

The native-quality job records exact host and WASI archive outputs from its
existing Cargo commands. After both original quality gates finish, it links and
inspects the TLS probe once, then packs it in the existing native checkpoint.
The Rust job verifies that checkpoint and the separate producer-output TLS
digest before running `native-probe` once. Missing inputs fail the blocking gate.
The TLS context binds the run, producer attempt, source, compilers, split profile,
SDK, sysroot, actual archive bytes, full link map, symbols, and link commands.
Source fixture tests do not qualify those live controls.
