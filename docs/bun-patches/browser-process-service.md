## Browser process service

Class **Host feature**, **original adapters** in `waffle/proc/`,
`web/src/{bun-executor,bun-launcher,subprocess-broker,worker,runner,shared-fs}.ts`,
`web/src/engine-host.js`, `web/src/net/{host,trampoline}.ts`,
`web/scripts/{node-host,node-spawn,node-signals,node-process}.ts`, the `node-host.mjs` entry, `waffle/core/wasi.ts`,
`crates/bunwasm-host/src/{main,slots}.rs`,
`crates/bunwasm-host/src/process/{mod,descriptors,pipe,stdin,stdio,wasi}.rs`, and
`crates/bunwasm-runtime/src/{host,natives,lib}.rs` plus `src/js/spawn.ts` and `src/js/{process,bootstrap}.js`
and their runtime types. These implement this project's process contract; no upstream
implementation is copied into these original adapters. The separate original mutation hook in
the already-ported EventEmitter is classified under [Node event emitter](node-event-emitter.md#node-event-emitter).
Child creation, pipes, waits, jobs, kills and signals use mandatory `runtime_proc` imports,
not Bun process slots or an optional capability probe. Only the 14 networking slots remain,
at indices 0–13 (`docs/host-abi.md`); there is no separate signal slot.
The generic service shares compiled modules and keeps process ids separate from job ids.
The browser launcher selects an executable's guest adapter instead of inheriting the
spawning process's engine. A small reservation/activation bridge is separate from the
lazily loaded supervisor. All Bun process I/O uses the same process-owned descriptors and
pipe endpoints as other guests; no Bun-only pipe implementation remains.
The shared guest keeps executable names intact. `web/scripts/node-spawn.ts` and
`web/src/runner.ts` register `bun`, `node` and its `nodejs` CLI spelling at each
host's existing executable directories. Node creates matching marker files. The
alias selects the same engine module without rewriting argv, bypassing PATH or
admitting arbitrary executables. These are original adapter registrations over
the Waffle revision pinned in the package manifests, not a new process runtime.

Each process has per-signal default, ignored or handled dispositions. An unhandled SIGINT,
SIGTERM or SIGPIPE immediately selects its typed default outcome and revokes; only handled
signals queue for guest delivery and retain the guest's own exit status. Registration/removal
publish synchronously, and removing a pending handler to default takes that action immediately.
A 65-cell signal table couples disposition with a per-signal pending bit, preserving distinct
signals and clearing pending before once-listener removal. The mandatory `runtime_proc.signal`
import supplies registration, dequeue, fatal polling and self-signals. Cooperative guest event-loop turns
pump handlers without keeping an otherwise idle program alive. The original JS process adapter
initializes SIGPIPE as ignored to match observed Node 26.7.0 and Bun 1.4.2 behavior, with no upstream
implementation copied. Registering a SIGPIPE listener selects handled delivery and removing the
last listener restores default (including once listeners), matching both native runtimes.
Removing unrelated listeners preserves the initial ignored disposition. Generic host signal
controllers retain the preview1 default.
EPIPE remains catchable by the guest; an escaping EPIPE follows the ordinary uncaught-error path,
prints the error and exits 1. It does not synthesize SIGPIPE or consume pending signals, even when
a SIGPIPE listener exists. Physical host signals are forwarded separately. Plain preview1 guests retain default
SIGPIPE and its status 141. Typed signal decisions precede worker error hooks, which must not
relabel default signal death as an ordinary worker error. The Node host installs generic process
and signal imports alongside the networking slot dispatcher, guarded by process lifetime.
SIGKILL immediately records 137 and revokes before physical termination; it cannot be caught
or ignored. A shared atomic terminal-result primitive arbitrates guest completion, startup
failures and default actions, preserving the winning status and whether it came from an ordinary
exit or a signal. The native Wasmtime adapter also retains an immutable typed outcome: default
actions select immediately, while handled signals do not take the fatal cancellation path.
The native child adapter selects its terminal outcome before reporting an instance-setup
error, including failures in Wasm start sections, networking slots and paired initializers
before `_start`. An already-selected fatal signal remains signal death without a false
startup diagnostic. A genuine startup failure keeps its portable errno and diagnostic;
ignored or pending handled signals do not hide it. Store and descriptor teardown still
precedes child completion publication. Original `startup_tests.rs` tiny-Wasm and writer
controls cancel inside slots and Wasm start sections, cancel before entry, preserve genuine
malformed-slot and trap failures, and reject late kills during diagnostic writes without
rebuilding a guest engine or timing a race.
The original `runtime_proc.wait` adapter returns the immutable outcome kind and code on
every host; no child-pipe metadata selector remains. The guest allocates its two directional
worker control pipes through `runtime_proc.pipe` and binds their dynamically assigned child fds
in the spawn request. Native worker completion closes the incoming reader and
outgoing writer before publication, preserving EPIPE/EOF at the correct endpoints.
The shared Bun facade reads that selected kind
rather than guessing from status 143 or a prior kill request. Synchronous spawn error
paths also observe completion before reading the final kind; a forced-stop request is not
proof that signal death won. Worker receivers consult that typed kind before synthesizing
an ordinary uncaught-worker error. Native descriptor and network allocations check their handle ranges before creating
resources, returning EAGAIN at exhaustion instead of wrapping or routing a handle into
another service.
The native linker's original
`wasi_snapshot_preview1::proc_exit` adapter preserves ordinary exit codes 126–255, which
Wasmtime 39.0.2's standard preview-1 implementation rejects as traps. The upstream reference
is `bytecodealliance/wasmtime`, `crates/wasi/src/p1.rs` at
`f66a5b61465c937aba66d73cd5d82f763cc3074f`; no implementation is copied. The adapter
uses the launcher's existing byte-sized OS exit convention (for example, -1 becomes 255),
then returns Wasmtime's typed `I32Exit` so normal exits cannot be confused with traps or
negative child-control results. Root and child stores use the same linker setup. The browser
WASI adapter and host-JS engine exit adapter apply the same byte-sized convention before
publishing completion. Original tiny-Wasm and host-engine tests cover negative and oversized
values through the real exit path and child wait/final-signal transport. The original Rust `readStdin` adapter flushes buffered
stdout before blocking, so a parent's readiness-before-input handshake cannot deadlock.
These are original host protocol extensions, not copied upstream implementations.
Filesystem revocation no longer claims
that `Worker.terminate()` proves death: an original admission/critical-section guard in
`waffle/fs/{protocol,client,shared,service}.ts` proves host operations quiescent before lock
reaping and physical termination; an ordinary guest exit acknowledgement also proves quiescence.
Children use independent process revocation identities while
sharing the filesystem service's root revocation word. New browser fixtures and timing
harnesses are original test programs, not copies of the spike implementations.

The browser playground installs the private shared-object service on its page-owned Waffle
runtime. `web/src/runner.ts` gives browser-engine root workers a leased route, forwards the
executor's native `bun-shared-connect` message, retires authority at logical terminal selection
before the filesystem fence, closes late or mismatched ports, and releases the route with the
root worker. The page owner preserves the installation across persisted BFCache pagehide events
and closes it on a real unload. This is an original caller activation adapter; it does not change
Waffle's runtime or the public package adapter. The real Vitest 3.2.4 browser fixture exercises
the startup shared buffer and transferred `MessagePort` with `useAtomics=false`, and its ordinary
async test, thread-pool test, and intentional rejection all pass through the maintained app matrix.


### Node WASI descriptor delegation

`web/scripts/node-process.ts` uses the public `installNodeWasiDescriptors` and
`nodeWasiDescriptor` exports from `waffle/proc/node-wasi`. The pinned package is
Waffle 0.0.105 at `a03b2a51f8a5eb40d1b93820f0f129867110b6c2`, with upstream
source in `packages/waffle/proc/node-wasi.ts`. Bun keeps no local descriptor
translation or polling implementation.

The remaining close adapter is original Bun startup-cleanup policy. Waffle
captures the supplied preview1 `fd_close` for native-handle release and replaces
the guest-facing import with its descriptor-table close. Bun decorates that input
to ignore only `ERR_WASI_NOT_STARTED`. Before `wasi.start` binds memory, Node WASI
still owns its preopens, and Bun must release its process host after startup
failure. Other thrown values propagate unchanged. Waffle retains ownership of
reference counts, native releases, descriptor allocation, rights and polling.
Bun still owns native stdio, worker control pipes and its no-watch `runtime_fs`
answers. No Waffle or Node implementation is copied or patched.

The real Node fixture `web/tests/fixtures/node-descriptors.ts` covers unstarted
preopen cleanup, close error identity, exactly-once release, rights and ordinary
descriptor operations with pipe and file stdio. The existing `node-runtime-fs`
fixture also disposes a host before WASI starts.


## Classification

| Patch or source | Class | Change |
| --- | --- | --- |
| [`waffle/proc/`, browser and Bun process adapters](#browser-process-service) | Host feature | Original process supervisor, executable registry including nodejs, jobs, registered signal dispositions including Node/Bun's ignored SIGPIPE default, immutable final-kind query and byte-sized exit statuses. |
| [`web/scripts/node-process.ts`](#node-wasi-descriptor-delegation) | Host feature | Original Bun startup-close policy over the public pinned Waffle descriptor adapter; no copied generic translation or polling. |
| [`web/src/playground/playground.ts`, `web/src/runner.ts`, shared-object root activation](#browser-process-service) | Host feature | Original page-owned runtime installation and per-root shared-object route activation, native connect acceptance, late-port rejection, and teardown; verified by the real browser Vitest worker pool. |

[Ledger scope and pinned revisions](scope.md).

Startup diagnostics now acquire their writer lazily, after the immutable typed
terminal outcome is selected. An already-selected signal does not acquire the
standard-error lock. Native regressions check diagnostic acquisition itself,
not only a writer callback after acquisition.

### Root observation ownership

The original adapters in `web/src/{runner,subprocess-broker,worker}.ts` and
`web/scripts/node-spawn.ts` use Waffle's
canonical `proc/observation` transfer and native-return capture. The runner retains
that association before asynchronous Worker acquisition. It stores the acquisition
promise before runtime callbacks can reenter disposal and never reads a recycled
producer to decide a late observer's result. Native return does not certify physical
reader closure or replace filesystem, terminal, notification or memory-group cleanup.
The Worker entry retains observation across its terminal and nested-host imports and
leaves terminal reporting to the generic bootstrap. No Waffle implementation is
copied or patched. The browser child launcher remains service-owned and unchanged.
The Node adapter captures each Worker's native termination separately from logical
process exit. Pending stops remain owned after an exit event, and rejected stops
retain their exact reason instead of reporting successful disposal.

The 0.0.129 consumer migration reads requests and descriptors from the current
`ProcessRecord.image` and forwards each posted transport's actual generation.
The Node adapter captures its process record and image before installing Worker
callbacks. Messages, errors and exits from a retired image cannot affect its
successor at the same PID. A retired Worker's native return cannot terminate the
successor's process observation or remove its Worker from cleanup ownership.
Focused controls retain the existing startup diagnostic and physical-stop checks.
These are original caller adaptations to
`packages/waffle/proc/{table,worker-client,supervisor,observation}.ts` at
`557d0f2502ad2e2d2dd9042486e1b25c101cbcda`, host interface 2. No upstream
implementation is copied or patched, and this migration adds no Node exec path.

The published runtime source reference is `waffle-computer/kernel`,
`packages/waffle/proc/{observation,worker-client}.ts` and
`packages/waffle/browser/{worker,process-broker}.ts` at
`6e0608451a3f89c1fa0e4f17dacdc6edc5cbc900`, runtime 0.0.118 with host interface 2.
The matching public program family is 0.0.20. Web, sandbox and the shell guest builder
select reviewed, merged Bash source `161153b839b58cdb6f9e1385698aaf4ba9453432`.

The original bundle gate in `scripts/runtime-size.ts` classifies the exact observation
module as eager lifecycle control alongside outcome and directory cells. Its real
browser bundle must not import the supervisor, registry or Worker service. Unknown
observation-related modules still fail closed, and observation bytes remain in the
measured bundle contributions and size totals. No producer implementation is copied.

Waffle 0.0.129's `packages/waffle/proc/exec.ts` at
`557d0f2502ad2e2d2dd9042486e1b25c101cbcda` contains completion-word helpers
and the `ProcessReplaced` unwind type. The bundle gate classifies that exact
module as lifecycle control. A real browser bundle checks its dependency graph
while supervisor, registry, worker-client and unknown exec service modules remain
rejected. Its bytes remain in the measured size totals.
