# Process memory API metadata gap

Task: bounded MEM-02 follow-up for the Bun coordinator `mcp:e5ea79c9-80ba-4f6e-b71a-4886c114af80`.
Outcome: blocked for a product fix. The requested ABI stop condition applies. This local carrier contains an original diagnostic and this report. It does not contain a product fix and must not be represented as API or application acceptance.

Worktree: `/work/worktrees/bun-wasm/wave1029-process-memory-api`.
Branch: `wave1029-process-memory-api`.
Base: `cb931998abee52d28f6962685e8669d5fe94e31a`, the exact #390 source named in the assignment. The joined text `390cb931...` was interpreted as PR 390 followed by this 40-character commit, since the joined 43-character string is not a Git object.
Pushed head / PR: none. No push, PR, merge, watch, producer, deployment or other lane mutation occurred. The full local carrier hash is recorded in the external copy at `/work/reports/wave-20261029/bun/process-memory-api/RESULT.md`.

## Finding and runtime proof

`crates/bunwasm-runtime/src/js/process.ts:358-359` returns constant zero for `constrainedMemory()` and `4294967296 - native.memoryUsage().rss` for `availableMemory()`. The native call returns engine usage, not host availability. There is no host availability or effective constraint field to reuse.

`reproduce.ts` erases the actual `process.ts` with Node's own TypeScript eraser and executes that factory. The factory gets complete valid memory-usage records. It also executes the actual Browser `memoryUsage()` method extracted from `web/src/engine-host.js`; that method is not reimplemented. Other factory dependencies are limited to startup stubs and native Node's EventEmitter. This is a source/API probe, not a built QuickJS/JSC guest or browser acceptance run.

Observed at the final probe, in bytes:

| Input | `constrainedMemory()` | `availableMemory()` |
| --- | ---: | ---: |
| JSC-shaped valid `rss: null`, heap used 8388608, heap total 16777216 | 0 | 4294967296 |
| Same usage with valid Worker initialization requesting old 32 / young 4 MiB | 0 | 4294967296 |
| Numeric `rss: 0` boundary | 0 | 4294967296 |
| Numeric `rss: 65536` boundary | 0 | 4294901760 |
| Numeric `rss: 1073676288`, one page below the guest maximum | 0 | 3221291008 |
| Numeric `rss: 1073741824`, at the guest maximum | 0 | 3221225472 |
| Actual Browser method with no `performance.memory` | 0 | 4294967296 |
| Actual Browser method with known 8 MiB used / 16 MiB total JS heap | 0 | 4286578688 |

The page-boundary inputs are arithmetic controls with valid record shapes, not claims that a zero-size or full-size guest was instantiated. The JSC record is a valid response shape taken from its implementation, not a sample from a newly built JSC engine. Browser values are capability controls of its actual method, not observations of a browser process.

The live Node v26.12.1 reference returned RSS 98250752 and available memory 7701970944. Feeding that exact memory-usage object into the actual factory returned available memory 4196716544. Its `constrainedMemory()` was 18446744073709552000, the JavaScript representation of libuv's unsigned maximum for a present mechanism with no constraint. The factory instead returned zero.

A real Node Worker with old 32 / young 4 MiB limits reported those actual limits, available memory 7682568192 and the same constrained value as its parent. Thus V8 heap limits are not Node process-wide OS constraints or free memory. These changing host readings are evidence from this run, not fixed expected numbers.

All of `4294967296 - null`, committed capacity used as RSS, and `max - committed capacity` lose necessary information. At the maximum, reusable allocator space may remain; below it, a host group can refuse growth. The Browser JS heap and native WebAssembly allocations can be outside Bun core linear memory. A core-only subtraction cannot describe their process-wide availability.

## Existing boundary and exact known / unknown information

| Boundary | Known | Unknown or unavailable through this boundary |
| --- | --- | --- |
| `crates/bunwasm-cli/max-memory.txt`, read by `max_memory.rs` and `scripts/src/program-profile.ts` | 1073741824 bytes, 16384 pages; a declared growth ceiling | Live usage, reusable allocator bytes, host grant, host free memory, Worker effective enforcement |
| QuickJS `crates/bunwasm-engine-quickjs/src/vm.rs:455-488` | `rss = max(current Wasm pages * 65536, QuickJS malloc size)`; heap counters | True RSS, process-wide free memory, group headroom. Its `rss` is capacity on Wasm, not live allocations |
| JSC `crates/bunwasm-engine-jsc/src/vm.rs:744-752` | Heap used/capacity/extra/ArrayBuffer counters; `rss = null` | RSS and host availability. `memory_counter` at line 50 also maps unavailable u64 counters to null |
| Browser `web/src/engine-host.js:558-562` | Chromium `performance.memory` heap figures when supported | RSS, whole-process memory and free memory. Unsupported counters become zero today; those zeros do not establish zero use |
| Native Worker `crates/bunwasm-host/src/process/mod.rs:632-642` and `main.rs:360-373` | Requested old + young values become `memoryLimitMb`; native host uses the resulting bytes in StoreLimits | Effective enforced bytes do not return to the guest. Request metadata is not a host acknowledgement |
| Node host `web/scripts/node-host.ts:128-132` | Forwards resourceLimits to the physical Node Worker | Those V8 limits do not bound all external data or the shared core; they are not OS process availability |
| Browser Worker | Requested limits in worker initialization | Browser cannot enforce V8 generation/code-range limits. `docs/worker-threads.md:95-100` already states that requested values do not claim enforcement |
| Native group `crates/bunwasm-host/src/shm.rs` | Host-only budget limit/committed accounting; group committed bytes and free region pages | No guest query exports these. `GroupSnapshot.free_bytes` counts free chunks inside committed group regions, not allocator live memory or free physical memory |
| Shared JS `runtime.d.ts:420` | Currently declares five numbers | This type excludes valid native nulls. Merely widening it does not create the missing constraint/availability source |

`Engine::memory_usage` at `crates/bunwasm-runtime/src/engine.rs:170` returns `Val`. `crates/bunwasm-engine-quickjs/src/value_natives.rs:163-165` forwards it directly. `platformInfo` in `natives.rs:1548-1561` has only version/revision/architecture. `runtime_shm` imports at `shm.rs:1686-1793` have growth, regions, pins, futexes and parallelism, with no budget/availability query. The native host's budget and Store limit do not cross the current ABI.

## Primary API references

- [Node process.availableMemory](https://nodejs.org/api/process.html#processavailablememory) defines free bytes available to the process.
- [Node process.constrainedMemory](https://nodejs.org/api/process.html#processconstrainedmemory) uses OS constraints and permits zero for unknown constraints.
- [Node Worker resourceLimits](https://nodejs.org/api/worker_threads.html#new-workerfilename-options) limits the JS engine and excludes external data such as ArrayBuffers.
- [libuv memory queries](https://docs.libuv.org/en/v1.x/misc.html#c.uv_get_available_memory) distinguishes OS constraints, free memory and unknown values.
- [Node's native implementation](https://github.com/nodejs/node/blob/v24.14.0/src/node_process_methods.cc#L230-L237) calls the constrained and available libuv queries separately; it does not derive either from RSS.

These official primary sources were inspected during this task. The local reference executable was Node v26.12.1; the current documentation identifies itself as v26.13.0.

## Required next unit

Owner: the same Bun MEM-02 coordinator, paired with Waffle only for a host/runtime capability contract. This is a follow-up to `next-plan.md` Workstream A and MEM02 stage 1, not a new capacity policy. No owning plan or authority file was edited here.

The minimum missing contract is an authoritative native snapshot with separately typed known/unknown values for effective constraint and available memory, plus a defined scope. At least these facts must remain separate:

1. Bun linear-memory declared maximum and current committed capacity.
2. Effective host-enforced per-guest limit and group growth grant, if known.
3. Process-wide available bytes, if the host can measure the whole relevant process.
4. Engine-local live/committed heap values and allocations outside core memory.

The Rust boundary must construct this snapshot from the existing authority and actual host state. A Worker request must not be treated as an acknowledgement. No JS environment parsing can prove a limit was enforced. A group grant or region-free counter must retain group scope and cannot silently become process-wide free memory.

For Node-compatible presentation, define how unknown availability is exposed before implementation. libuv's free-memory query returns zero when unknown; its available-memory query uses free memory when the OS constraint is unknown. This can justify an explicitly documented unknown sentinel, but it does not justify treating the build ceiling as free memory. `constrainedMemory()` already permits zero for unknown; constant zero alone is not proof of a defect where no constraint is observable. Whether a guest limit is presented through this OS-named API must be defined consistently across native and Browser engines.

Do not add a second max-memory reader, hardcoded cap, profile/flag, engine fallback or per-process claim based on partial counters. Correct the local TypeScript usage type to admit the native unknowns in the same implementation unit, then let type errors expose arithmetic consumers. In particular, `process.resourceUsage().maxRSS`, `node:os.freemem()` and `v8.getHeapStatistics()` have related capacity/unknown claims; they were identified, not changed by this bounded lane.

The follow-up needs actual-factory tests with known/unknown availability, known enforced lower Worker limits, zero/exhaustion and page boundaries. It also needs native host snapshot tests and Browser capability tests. Register new factory tests under `checks/runtime-*.json` for the runtime job, update the explicit AST delta receipt in `scripts/runtime-process.test.ts`, and retain its pinned unrelated syntax hash. Do not make an arithmetic-only test pass by raising a cap or loosening assertions. A separate paired guest run establishes host integration after the source is reviewed; this report establishes none.

## Verification

The exact commands ran through the shared PC queue, from this exclusive tree after `source env.sh`, with `PATH` prefixed by the mise shims:

```sh
bun /work/platform-production/heavy/current/run.js --class light process-memory-api-final-proof -- node bun/process-memory-api/reproduce.ts .
bun /work/platform-production/heavy/current/run.js --class light process-memory-api-final-red -- node bun/process-memory-api/reproduce.ts . --contract
bun /work/platform-production/heavy/current/run.js --class light process-memory-api-final-types -- node /work/projects/bun-wasm/node_modules/typescript/bin/tsc --noEmit --strict --target ES2024 --module NodeNext --moduleResolution NodeNext --allowImportingTsExtensions --types node --typeRoots /work/projects/bun-wasm/node_modules/@types bun/process-memory-api/reproduce.ts
```

- Diagnostic: exit 0. `observed.json` contains complete final readings; `diagnostic.log` contains the runner identity.
- Contract: exit 1. Exact failure: `AssertionError [ERR_ASSERTION]: Valid JSC rss:null must not fabricate available bytes above the guest maximum`. `red-output.json` and `red.log` retain that run.
- Strict TypeScript: exit 0. `typecheck.log` retains the command's output. The existing type compiler and Node declarations were read only. There was no install or write to shared dependencies.
- Product red-to-green: unavailable. There is no fix, and no green API/guest claim. Diagnostic success means the bug was reproduced.
- No CI manifest was added for this report-only diagnostic. It is intentionally outside ordinary discovery and must not land as a passing product regression test. The next implementation unit owns registered tests as described above.
- No Rust changed; the full Rust formatter is therefore not applicable. No upstream code was copied or adapted.

## Decisions and cleanup

Fix Root Causes ruled out `MAX - rss`: the counter and the maximum do not carry the required meaning. Type System Discipline kept null explicit in the reproducer instead of casting it into a number. Boundary Discipline placed the missing facts at the native host/Rust boundary. Build the Lever produced the rerunnable actual-factory probe. These skills were read during the task. The assigned no-children and no-publication rules override the generic Poteto delegation/PR steps.

Resources before setup included unrelated shared heavy jobs and waiting jobs. They were inspected and preserved. This lane created one exclusive worktree, the original TypeScript reproducer, small report files, short-lived queue-owned Node processes, and one Worker per probe. Each Worker has a five-second termination guard and a `finally` cleanup. There were no servers, containers, mounts, routes, profiles, downloads, installs, dependency overlays or build outputs. No task-created process remains after the external cleanup audit.

Retain this clean, unpublished diagnostic carrier until the coordinator assigns the ABI follow-up and no longer needs its exact-base reproducer. Cleanup owner is the Bun coordinator. Use `git worktree remove` when that condition is met. Preserve the report evidence until the follow-up is reviewed. The external result records the final worktree/report sizes and cleanup audit.
