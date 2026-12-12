import { fixtureModule } from "./process-module-fixture.ts";
import { recordProgramMemory } from "../../src/program-memory.ts";
import { programKind, programProfile } from "../../src/engine-kind";
import { prepareProgram } from "../../src/assets";
import { observedAtomics } from "./engine-interruption-atomics";
import { controlLoad, controlStore, controlAdd, workerProcessState } from "waffle/adapter/host";
import { createRuntime, type Runtime } from "waffle";
import type { Engine, RunRequest } from "../src/bun-executor";
import type { RuntimeWorkerRequest } from "waffle/adapter/worker";
import { startRun, type Run } from "../src/runner";
import { preview1SignalClockGuest } from "./engine-interruption-preview1";
import { assertCausalIdleWake, assertFatalEngineCompletion, assertNativeEngineCompletion, engineInterruptionFailure, probeCell, probeLength, snapshotProbe, suppressBudgetNotifications } from "./engine-interruption-probe";
import { measureInterruptionOverhead } from "./engine-interruption-benchmark";
import { defaultSignalGuest, handledSignalGuest, heartbeatBusyGuest, idleSignalGuest, nativeRegexpGuest, nativeRegexpMatchesGuest, stopHeartbeatMessage } from "./engine-interruption-guests";
import { assertFatalSleepSync, assertHandledSleepSync, sleepSyncSignalGuest } from "./engine-interruption-sleep";
import { engineInterruptionTransport } from "./engine-interruption-transport";
import { createRuntimeEngineScope, type EngineInterruptionChild as Child, type EngineInterruptionRoute, type EngineInterruptionScope, type EngineSignal, type EngineSignalDelivery } from "./engine-interruption-scope";
import { FunctionalCases, selectInterruptionEngines, interruptionCore, nativePollingEngines, nativeMatchesPollingEngines, nativeMatchesStopProofName, nativeStopProofName, stopProofName, assertGuestQuiescence, waitFunctionalCondition, type FunctionalCaseIdentity } from "./engine-interruption-cases";
import { CooperativeWorkerStop } from "./engine-interruption-stop";
import { inflightCalls, trackCall } from "./engine-interruption-inflight";
import { thrownText } from "../../scripts/thrown-text.ts";

interface CaseResources {
  workers: Set<ObservedWorker>;
  contexts: { read: () => unknown; final?: unknown }[];
  cleanupErrors: unknown[];
}
let currentCase: CaseResources | undefined;
let currentIdentity: FunctionalCaseIdentity | undefined;
/** What runs outside a case: setup, the case matrix, a benchmark or teardown. */
let activePhase = "setup";
const functional = new FunctionalCases();
Object.assign(globalThis, { engineInterruptionProgress: () => ({ currentIdentity, activePhase, inflight: inflightCalls(), outcomes: functional.outcomes }) });
function captureContext(read: () => unknown): unknown {
  try { return read(); } catch (error) { return { diagnosticError: String(error) }; }
}
async function cleanupCase(actions: readonly (() => void | Promise<void>)[]): Promise<void> {
  const errors: unknown[] = [];
  for (const action of actions) {
    try { await action(); } catch (error) { errors.push(error); }
  }
  if (currentCase) currentCase.cleanupErrors.push(...errors);
  else if (errors.length) throw new AggregateError(errors, "owned cleanup failed");
}

const NativeWorker = globalThis.Worker;
const activeWorkers = new Set<ObservedWorker>();
const guestWorkers = new Map<number, ObservedWorker>();
let hooks = true;
let observeCheckpoints = true;
let idleWaitTimeoutMs = 0;
let instrumentPreview1Root = false;
class ObservedWorker extends NativeWorker {
  private readonly stop = new CooperativeWorkerStop(() => { super.terminate(); activeWorkers.delete(this); });
  readonly probe = new Int32Array(new SharedArrayBuffer(probeLength * 4));
  deferStop = false;
  guestEngine?: Engine;
  guestAdapter?: string;
  exitObserved = false;
  transport?: ReturnType<typeof engineInterruptionTransport>;
  readonly diagnostics: unknown[] = [];
  /** A Browser-engine guest's own loop counter; see heartbeatBusyGuest. */
  heartbeat?: Int32Array;
  constructor(url: string | URL, options?: WorkerOptions) {
    const target = new URL(url, location.href);
    super((instrumentPreview1Root && target.pathname.endsWith("/worker.js") || target.pathname.endsWith("/preview1-worker.js"))
      ? new URL("./engine-interruption-worker.js", target).href : url, options);
    activeWorkers.add(this);
    this.addEventListener("error", event => this.diagnostics.push({ error: event.message }));
    // Registered before the broker's onmessage handler, so the test-only heartbeat never reaches it.
    this.addEventListener("message", event => {
      if (event.data?.type !== stopHeartbeatMessage || !(event.data.buffer instanceof SharedArrayBuffer)) return;
      this.heartbeat = new Int32Array(event.data.buffer);
      event.stopImmediatePropagation();
    });
    this.addEventListener("message", event => {
      if (event.data?.type === "exit") { this.exitObserved = true; this.stop.observeExit(); }
      if (event.data?.type === "engine-interruption-run-returned") this.stop.observeReturn();
      if (["phase", "error", "exit"].includes(event.data?.type)) this.diagnostics.push(event.data);
    });
  }
  override postMessage(message: unknown, options?: Transferable[] | StructuredSerializeOptions): void {
    if (message && typeof message === "object" && "module" in message && "runtimeProcess" in message) {
      const request = message as RuntimeWorkerRequest & Partial<RunRequest>;
      const preview1 = request.engine === undefined || request.adapter === "preview1";
      this.deferStop = request.engine !== "browser" || preview1;
      this.guestEngine = request.engine ?? "browser"; this.guestAdapter = preview1 ? "preview1" : "bun";
      currentCase?.workers.add(this);
      this.transport = engineInterruptionTransport(request);
      if (!request.runtimeProcess) throw new Error("interruption guest requires its actual generic transport");
      guestWorkers.set(workerProcessState(request.runtimeProcess).pid, this);
      message = { ...request, engineInterruption: { evidence: this.probe.buffer, hooks, observeCheckpoints, idleWaitTimeoutMs } };
    }
    if (Array.isArray(options)) super.postMessage(message, options);
    else super.postMessage(message, options);
  }
  // oxlint-disable-next-line typescript/no-misused-promises -- models Waffle's ProcessHandle.terminate(), which may return a promise.
  override terminate(): void | Promise<void> {
    controlAdd(this.probe, probeCell.terminateRequests, 1);
    if (this.deferStop) return this.stop.request();
    this.forceTerminate();
  }
  forceTerminate(): void { this.stop.force(); }
}
// Install teardown before creating the filesystem or any guest worker. In particular,
// default-action tests deliberately suppress the supervisor's physical backstop.
globalThis.Worker = ObservedWorker;
let runtime: Runtime | undefined;
const scopes = new Set<Awaited<ReturnType<typeof scope>>>();
let destroyed = false;
let watchdogExpired = false;
const destroyErrors: string[] = [];
let destruction: Promise<void> | undefined;
function destroy(): Promise<void> {
  if (destruction) return destruction;
  destroyed = true;
  return destruction = (async () => {
    // Capture failure evidence before native stop releases held execution acknowledgements.
    for (const context of currentCase?.contexts ?? []) context.final ??= captureContext(context.read);
    for (const worker of Array.from(activeWorkers)) {
      try { worker.forceTerminate(); } catch (error) { destroyErrors.push(String(error)); }
    }
    for (const owned of Array.from(scopes)) {
      try { await owned.dispose(); } catch (error) { destroyErrors.push(String(error)); }
    }
    const owner = runtime;
    if (owner) await trackCall("runtime.dispose (destroy)", () => owner.dispose()).catch((error: unknown) => { destroyErrors.push(String(error)); });
    globalThis.Worker = NativeWorker;
  })();
}
addEventListener("pagehide", () => { void destroy(); }, { once: true });
Object.assign(globalThis, { engineInterruptionHarness: { destroy } });
// The host waits 530 s (benchmark) or 600 s (functional) for a result. The watchdog fires
// first and publishes every completed outcome, so a hung case is named instead of lost.
const watchdogMs = new URLSearchParams(location.search).has("benchmark") ? 480_000 : 540_000;
const teardownBoundMs = 20_000;
/** WebKit's Error.stack omits the message; keep both. */
function errorWithStack(error: unknown): string | undefined {
  if (!error) return undefined;
  if (!(error instanceof Error)) return thrownText(error);
  const stack = error.stack ?? "";
  return stack.includes(error.message) ? stack : `${String(error)}\n${stack}`;
}
/** Teardown that never settles is recorded as unsafe instead of withholding the result. */
async function boundedDestroy(): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<boolean>(resolve => { timer = setTimeout(resolve, teardownBoundMs, false); });
  const settled = await Promise.race([destroy().then(() => true, (error: unknown) => { destroyErrors.push(String(error)); return true; }), expired]);
  clearTimeout(timer);
  if (!settled) destroyErrors.push(`owned teardown did not settle within ${teardownBoundMs} ms; awaiting ${JSON.stringify(inflightCalls())}`);
}
async function fixtureRuntime(): Promise<Runtime> {
  if (destroyed) throw new Error("engine interruption harness was destroyed");
  const owner = createRuntime({ workers: { fs: new URL("./fs-worker.js", location.href) } });
  runtime = owner;
  try {
    await trackCall("filesystem.mkdirp(/home/user)", () => owner.filesystem.mkdirp("/home/user"));
    await trackCall("filesystem.flush", () => owner.filesystem.flush());
    return owner;
  } catch (error) { await disposeRuntime(owner); throw error; }
}
async function disposeRuntime(owner: Runtime | undefined): Promise<void> {
  try { if (owner) await trackCall("runtime.dispose", () => owner.dispose()); }
  finally { if (runtime === owner) runtime = undefined; }
}
const decoder = new TextDecoder();
const checks: { engine: Engine; name: string; route?: EngineInterruptionRoute | "pm"; delivery?: string; evidence: unknown; elapsedMs?: number }[] = [];
function guestFinished(worker: ObservedWorker | undefined): boolean {
  // The exit message follows stdout/stderr on the same Worker message channel.
  // Wait for that FIFO barrier as well as actual unwind before declaring a marker
  // impossible; runReturned alone can beat queued generic/root output delivery.
  return Boolean(worker?.exitObserved && (worker.guestEngine === "browser" && worker.guestAdapter !== "preview1"
    || controlLoad(worker.probe, probeCell.runReturned) === 1));
}
function equal(actual: unknown, expected: unknown, label: string): void { if (actual !== expected) throw new Error(`${label}: ${JSON.stringify(actual)} !== ${JSON.stringify(expected)}`); }
function truth(value: unknown, label: string): asserts value { if (!value) throw new Error(label); }
async function until(condition: () => boolean, label: string | (() => string), timeout = 15_000, completed?: () => boolean): Promise<void> {
  await waitFunctionalCondition(condition, label, { timeoutMs: timeout, completed, aborted: () => destroyed });
}
function assertDeferredHandledSignal(worker: ObservedWorker): void {
  const evidence = snapshotProbe(worker.probe);
  equal(evidence.handledSignal, 2, "event-loop mode0 call dequeued SIGINT after yield");
  truth(evidence.pendingPreservedBeforeLoopFinished > 0, "mode4 checkpoint preserved authoritative pending SIGINT during synchronous CPU work");
  equal(evidence.pendingLostAtCheckpoint, 0, "mode4 never consumes the shared pending bit");
  equal(evidence.handledBeforeLoopFinished, 0, "no mode0 dequeue before synchronous CPU work yields");
  equal(evidence.checkpointNonzero, 0, "mode4 is a non-dequeue fatal checkpoint");
}
/** A guest publishes its status before it finishes exiting, and a busy or signaled guest may
 * never post its "exit" acknowledgement at all. Its own cleanup can still hold filesystem
 * sections. A native stop inside one leaves a section Waffle never sees close, and
 * runtime.dispose() waits for it forever. Revoke and drain first, as Waffle does. */
async function quiesceGuestFilesystems(base: EngineInterruptionScope, children: readonly Child[], errors: unknown[]): Promise<void> {
  for (const child of children) {
    try { await base.quiesceFilesystem(child); } catch (error) { errors.push(error); }
  }
}
async function scope(
  module: WebAssembly.Module,
  engine: Engine,
  route: EngineInterruptionRoute = "legacy",
  adapter: "bun" | "preview1" = "bun",
  loadPm?: () => Promise<WebAssembly.Module>,
) {
  const workerName = engine === "browser" && adapter !== "preview1" ? "worker.js" : "engine-interruption-worker.js";
  const owner = await fixtureRuntime();
  let base: EngineInterruptionScope;
  try {
    // Every root is now a generic process; the "legacy" label only names the older case set.
    base = await createRuntimeEngineScope(module, engine, owner, new URL(`./${workerName}`, location.href).href, adapter, loadPm);
  } catch (error) { await disposeRuntime(owner); throw error; }
  const resources = currentCase;
  const context = { read: () => Array.from(base.children.values(), child => ({
    pid: child.pid, engine, route, adapter, requestedSignal: controlLoad(child.requestedSignal, 0),
    ordinaryStatus: base.wait(child), stdout: child.stdout, stderr: child.stderr,
    evidence: guestWorkers.has(child.pid) ? snapshotProbe(guestWorkers.get(child.pid)!.probe) : null,
  })), final: undefined as unknown };
  resources?.contexts.push(context);
  let disposed = false;
  const owned = { ...base,
    filesystem: owner.filesystem,
    kill(child: Child, signal: EngineSignal, delivery: EngineSignalDelivery = route === "legacy" ? "host" : "page-kill") { return base.kill(child, signal, delivery); },
    async ready(child: Child): Promise<ObservedWorker> {
      try { await until(() => { base.drain(child); return child.stderr.includes("ready\n"); }, "guest ready", 15_000, () => guestFinished(guestWorkers.get(child.pid))); }
      catch (error) {
        base.drain(child);
        const worker = guestWorkers.get(child.pid);
        throw new Error(`${String(error)}; route=${route} stdout=${JSON.stringify(child.stdout)} stderr=${JSON.stringify(child.stderr)} status=${base.wait(child)} worker=${JSON.stringify(worker?.diagnostics)} probe=${JSON.stringify(worker && snapshotProbe(worker.probe))}`);
      }
      const worker = guestWorkers.get(child.pid); truth(worker, "guest worker not observed");
      equal(worker.transport?.route, "runtimeProcess", "actual production request follows selected route");
      return worker;
    },
    async exit(child: Child, status: number): Promise<void> {
      await until(() => { base.drain(child); return base.wait(child) !== -2; }, `guest exit (${child.stderr})`, 15_000, () => guestFinished(guestWorkers.get(child.pid)));
      base.drain(child); equal(base.wait(child), status, `exit status (${child.stderr})`);
    },
    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      // Capture failure evidence before forced native stop and broker disposal.
      context.final ??= captureContext(context.read);
      const children = Array.from(base.children.values());
      const errors: unknown[] = [];
      await quiesceGuestFilesystems(base, children, errors);
      for (const child of children) {
        try { guestWorkers.get(child.pid)?.forceTerminate(); } catch (error) { errors.push(error); }
      }
      try { await base.dispose(); } catch (error) { errors.push(error); }
      try { await disposeRuntime(owner); } catch (error) { errors.push(error); }
      for (const child of children) {
        guestWorkers.delete(child.pid);
      }
      scopes.delete(owned);
      if (errors.length) {
        if (resources) resources.cleanupErrors.push(...errors);
        else throw new AggregateError(errors, "owned scope cleanup failed");
      }
    },
  };
  scopes.add(owned); return owned;
}
async function runCase(identity: FunctionalCaseIdentity, body: () => Promise<unknown>) {
  const resources: CaseResources = { workers: new Set(), contexts: [], cleanupErrors: [] };
  const beforeWorkers = new Set(activeWorkers), beforeScopes = new Set(scopes);
  const settings = { hooks, observeCheckpoints, idleWaitTimeoutMs, instrumentPreview1Root, notify: observedAtomics.notify };
  let passed = false;
  currentCase = resources; currentIdentity = identity;
  try {
    return await functional.run(identity, async () => {
      const result = await body(); passed = true; return result;
    }, () => ({
      processes: resources.contexts.map(context => context.final ?? captureContext(context.read)),
      workers: Array.from(resources.workers, worker => ({ engine: worker.guestEngine, adapter: worker.guestAdapter,
        evidence: snapshotProbe(worker.probe), exitObserved: worker.exitObserved, diagnostics: worker.diagnostics })),
    }), async () => {
      for (const owned of Array.from(scopes)) if (!beforeScopes.has(owned)) {
        try { await owned.dispose(); } catch (error) { resources.cleanupErrors.push(error); }
      }
      for (const worker of Array.from(activeWorkers)) if (!beforeWorkers.has(worker)) {
        try { worker.forceTerminate(); } catch (error) { resources.cleanupErrors.push(error); }
      }
      for (const [pid, worker] of guestWorkers) if (resources.workers.has(worker)) guestWorkers.delete(pid);
      if (hooks !== settings.hooks || observeCheckpoints !== settings.observeCheckpoints
        || idleWaitTimeoutMs !== settings.idleWaitTimeoutMs || instrumentPreview1Root !== settings.instrumentPreview1Root || observedAtomics.notify !== settings.notify) {
        resources.cleanupErrors.push(new Error("case instrumentation settings were not restored"));
      }
      if (Array.from(activeWorkers).some(worker => !beforeWorkers.has(worker))
        || Array.from(scopes).some(owned => !beforeScopes.has(owned))) resources.cleanupErrors.push(new Error("case-owned resources remain"));
      if (resources.cleanupErrors.length) throw new AggregateError(resources.cleanupErrors, "case cleanup failed");
      // A logical dispose/Worker.terminate call cannot certify a failed CPU guest
      // stopped. Continue only after the instrumented execution really unwound.
      if (!passed) assertGuestQuiescence(Array.from(resources.workers, worker => ({
        evidence: snapshotProbe(worker.probe),
      })));
    });
  } finally { currentCase = undefined; currentIdentity = undefined; }
}
async function testDefault(module: WebAssembly.Module, engine: Engine, signal: 2 | 15, nestedHandler = false, route: EngineInterruptionRoute = "legacy"): Promise<void> {
  const owned = await scope(module, engine, route);
  let diagnostics: () => unknown = () => ({ phase: "before guest spawn" });
  try {
    // fd 1 is buffered even through fs.writeSync; fd 2 is unbuffered here.
    const child = owned.spawn(nestedHandler ? handledSignalGuest(true) : defaultSignalGuest());
    diagnostics = () => {
      const worker = guestWorkers.get(child.pid);
      return { evidence: worker ? snapshotProbe(worker.probe) : null, requestedSignal: controlLoad(child.requestedSignal, 0),
        ordinaryStatus: owned.wait(child), stdout: child.stdout, stderr: child.stderr };
    };
    const worker = await owned.ready(child);
    // Let the synchronous readiness import return before signaling pure-JS work.
    // Default cases never yield; nested cases first finish finite CPU work, then
    // dispatch handled SIGINT on the event loop before entering the guarded loop.
    await new Promise<void>(resolve => setTimeout(resolve, 20));
    equal(controlLoad(worker.probe, probeCell.startLeft), 0, "guest is still executing before the signal");
    if (nestedHandler) {
      equal(await owned.kill(child, 2), 0, "initial handled SIGINT accepted");
      await until(() => { owned.drain(child); return child.stderr.includes("handler-ready\n"); }, "CPU loop entered registered SIGINT handler", 15_000, () => guestFinished(worker));
      equal(owned.wait(child), -2, "registered handler remains alive inside its nested CPU loop");
      assertDeferredHandledSignal(worker);
      equal(child.stderr, "ready\nloop-finished\nhandler-ready\n", "handler entered only after synchronous CPU work yielded");
      await new Promise<void>(resolve => setTimeout(resolve, 20));
    }
    const started = performance.now();
    equal(await owned.kill(child, signal), 0, "signal accepted");
    await owned.exit(child, 128 + signal);
    const result = await owned.outcome(child);
    equal(result.kind, "signaled", "typed signal outcome"); equal(result.code, signal, "selected signal");
    if (engine === "browser") {
      await until(() => !activeWorkers.has(worker), "Bun light physical termination requested");
      truth(controlLoad(worker.probe, probeCell.terminateRequests) > 0, "Bun light still calls native Worker.terminate");
    } else {
      await until(() => controlLoad(worker.probe, probeCell.runReturned) === 1,
        () => `${engine} real _start unwind after signal ${signal}; evidence=${JSON.stringify(snapshotProbe(worker.probe))}`);
      const evidence = snapshotProbe(worker.probe);
      assertFatalEngineCompletion(evidence, signal);
      truth(evidence.checkpointAfterSignal > 0, "CPU-bound engine entered actual runtime_proc.signal mode4 checkpoint after signal");
      equal(evidence.checkpointSignal, signal, "checkpoint observed selected signal");
      truth(evidence.checkpointThrew > 0, "host callback propagated terminal unwind");
      equal(evidence.checkpointNonzero, 0, "mode4 checkpoint does not dequeue handled signals");
      equal(evidence.startEntered, 1, "real _start called once"); equal(evidence.startLeft, 1, "real _start returned/unwound");
      equal(evidence.catchWrites, 0, "catch cannot attempt output after default action");
      equal(evidence.finallyWrites, 0, "finally cannot attempt output after default action");
      equal(evidence.afterWrites, 0, "code after default action cannot attempt output");
      truth(activeWorkers.has(worker), "proof obtained while native terminate remained disabled");
    }
    checks.push({ engine, route, delivery: route === "legacy" ? "host" : "page-kill",
      name: `${route === "runtimeProcess" ? "runtimeProcess-page-" : ""}${nestedHandler ? "nested-SIGINT-handler-" : ""}default-${signal}-status-${128 + signal}`,
      evidence: snapshotProbe(worker.probe), elapsedMs: performance.now() - started });
  } catch (error) {
    throw engineInterruptionFailure(`${engine}/${route} ${nestedHandler ? "nested-handler " : ""}default signal ${signal} proof failed`, error, diagnostics);
  } finally { await owned.dispose(); }
}
/** Resolves once `read()` has kept one value for `quietMs`; a still-changing value times out. */
async function settled(read: () => number, label: string, quietMs = 250): Promise<{ value: number; settledMs: number }> {
  const started = performance.now();
  let last = read(), since = started;
  await until(() => {
    const value = read();
    if (value !== last) { last = value; since = performance.now(); }
    return performance.now() - since >= quietMs;
  }, label);
  return { value: last, settledMs: since - started };
}
// Paired engines: the browser may never stop a worker spinning in Wasm (iOS Safari kept such a
// worker running for minutes after terminate()), so native terminate stays disabled and only
// the engine's own runtime_proc.signal(0, 4) checkpoint may stop the guest.
async function assertPairedStop(worker: ObservedWorker, engine: Engine, started: number): Promise<object> {
  await until(() => controlLoad(worker.probe, probeCell.runReturned) === 1,
    () => `${engine} _start unwind after SIGKILL; evidence=${JSON.stringify(snapshotProbe(worker.probe))}`);
  const unwoundMs = performance.now() - started;
  const evidence = snapshotProbe(worker.probe);
  assertFatalEngineCompletion(evidence, 9);
  equal(evidence.startEntered, 1, "real _start called once"); equal(evidence.startLeft, 1, "real _start unwound");
  equal(evidence.catchWrites, 0, "catch cannot run after SIGKILL");
  equal(evidence.finallyWrites, 0, "finally cannot run after SIGKILL");
  equal(evidence.afterWrites, 0, "code after the loop cannot run after SIGKILL");
  truth(activeWorkers.has(worker), "the engine stopped while native terminate remained disabled");
  const quiet = await settled(() => controlLoad(worker.probe, probeCell.checkpoints), "no engine checkpoint runs after the unwind");
  equal(quiet.value, evidence.checkpoints, "no engine checkpoint ran after _start unwound");
  return { unwoundMs, evidence };
}
// Browser engine: guest JavaScript is the browser's own, so Worker.terminate() is the stop and
// the shared heartbeat shows whether the loop really ended.
async function assertBrowserStop(worker: ObservedWorker, beat: Int32Array, started: number): Promise<object> {
  await until(() => !activeWorkers.has(worker), "Waffle called native Worker.terminate()");
  truth(controlLoad(worker.probe, probeCell.terminateRequests) > 0, "terminate request observed");
  const terminatedMs = performance.now() - started;
  const quiet = await settled(() => controlLoad(beat, 0), "Browser-engine guest heartbeat stopped after Worker.terminate()");
  return { terminatedMs, heartbeatSettledMs: quiet.settledMs, heartbeats: quiet.value };
}
type StopWorkload = "loop" | "regexp" | "regexp-matches";
function stopGuest(engine: Engine, workload: StopWorkload): string {
  if (workload === "regexp") return nativeRegexpGuest();
  if (workload === "regexp-matches") return nativeRegexpMatchesGuest();
  return engine === "browser" ? heartbeatBusyGuest() : defaultSignalGuest();
}
const stopProofNames: Record<StopWorkload, string> = { loop: stopProofName, regexp: nativeStopProofName, "regexp-matches": nativeMatchesStopProofName };
/** The busy-page phase: only the stop proofs, each guest stopped before the next starts. */
async function runBusyStops(module: WebAssembly.Module, engine: Engine): Promise<void> {
  await runCase({ engine, route: "runtimeProcess", name: "SIGKILL-busy-stop" }, () => testKillStop(module, engine));
  if (engine === "browser" || !nativePollingEngines.includes(engine)) return;
  await runCase({ engine, route: "runtimeProcess", name: "SIGKILL-native-regexp-stop" }, () => testKillStop(module, engine, "regexp"));
  if (!nativeMatchesPollingEngines.includes(engine)) return;
  await runCase({ engine, route: "runtimeProcess", name: "SIGKILL-global-regexp-replace-stop" }, () => testKillStop(module, engine, "regexp-matches"));
}
/** A failed proof may leave its paired guest spinning with native terminate disabled. Stop it
 * the same way, by SIGKILL and its own poll, before the case's cleanup and the next case. */
async function stopLeftover(owned: Awaited<ReturnType<typeof scope>>, child: Child | undefined, killed: boolean): Promise<void> {
  const worker = child && guestWorkers.get(child.pid);
  if (!child || !worker || worker.guestEngine === "browser" || controlLoad(worker.probe, probeCell.runReturned) === 1) return;
  if (!killed) await owned.kill(child, 9);
  await until(() => controlLoad(worker.probe, probeCell.runReturned) === 1, `${worker.guestEngine} leftover busy guest unwound after SIGKILL`);
}
/** Waffle's own stop for a busy guest: a page SIGKILL publishes the signaled outcome, then the
 * broker calls Worker.terminate(). The guest must stop running, and its exit must be observed. */
async function testKillStop(module: WebAssembly.Module, engine: Engine, workload: StopWorkload = "loop"): Promise<void> {
  const owned = await scope(module, engine, "runtimeProcess");
  let diagnostics: () => unknown = () => ({ phase: "before guest spawn" });
  let child: Child | undefined, killed = false;
  try {
    const spawned = child = owned.spawn(stopGuest(engine, workload));
    const beat = () => guestWorkers.get(spawned.pid)?.heartbeat;
    diagnostics = () => ({ stdout: spawned.stdout, stderr: spawned.stderr, status: owned.wait(spawned),
      heartbeat: beat()?.[0], evidence: guestWorkers.has(spawned.pid) ? snapshotProbe(guestWorkers.get(spawned.pid)!.probe) : null });
    const worker = await owned.ready(spawned);
    if (engine === "browser" && workload === "loop") await until(() => (beat()?.[0] ?? 0) > 0, "Browser-engine guest heartbeat is running");
    else await new Promise<void>(resolve => setTimeout(resolve, 20));
    if (engine !== "browser") equal(controlLoad(worker.probe, probeCell.startLeft), 0, "guest is still executing before the stop");
    const started = performance.now();
    killed = true;
    equal(await owned.kill(spawned, 9), 0, "SIGKILL accepted");
    await owned.exit(spawned, 137);
    const result = await owned.outcome(spawned);
    equal(result.kind, "signaled", "typed signal outcome"); equal(result.code, 9, "SIGKILL outcome");
    const stop = engine === "browser" ? await assertBrowserStop(worker, beat()!, started) : await assertPairedStop(worker, engine, started);
    const name = stopProofNames[workload];
    checks.push({ engine, route: "runtimeProcess", delivery: "page-kill", name, evidence: stop, elapsedMs: performance.now() - started });
  } catch (error) {
    throw engineInterruptionFailure(`${engine} SIGKILL stop of a busy ${workload} guest failed`, error, diagnostics);
  } finally {
    try { await stopLeftover(owned, child, killed); }
    finally { await owned.dispose(); }
  }
}
async function testNativeInterrupt(module: WebAssembly.Module, engine: Engine): Promise<void> {
  const owned = await scope(module, engine);
  let diagnostics: () => unknown = () => ({ phase: "before guest spawn" });
  try {
    const child = owned.spawn(defaultSignalGuest());
    diagnostics = () => ({ stdout: child.stdout, stderr: child.stderr });
    const worker = await owned.ready(child);
    diagnostics = () => ({ evidence: snapshotProbe(worker.probe), requestedSignal: controlLoad(child.requestedSignal, 0),
      ordinaryStatus: owned.wait(child), stdout: child.stdout, stderr: child.stderr });
    await new Promise<void>(resolve => setTimeout(resolve, 20));
    equal(controlLoad(worker.probe, probeCell.startLeft), 0, "native interrupt guest remains CPU-bound");
    controlStore(worker.probe, probeCell.nativeInterruptRequested, 1);
    await until(() => controlLoad(worker.probe, probeCell.runReturned) === 1,
      () => `${engine} native true-return callback _start unwind; evidence=${JSON.stringify(snapshotProbe(worker.probe))}`);
    await until(() => { owned.drain(child); return owned.wait(child) !== -2; }, "native interrupt ordinary outcome", 15_000, () => guestFinished(worker));
    const result = await owned.outcome(child);
    equal(result.kind, "exited", "native interrupt does not fabricate a selected fatal host outcome");
    equal(controlLoad(child.requestedSignal, 0), 0, "no host signal was requested");
    const evidence = snapshotProbe(worker.probe);
    assertNativeEngineCompletion(evidence);
    if (evidence.startWasiExit) equal(evidence.startWasiExitCode, result.code, "typed WASI exit matches ordinary process outcome");
    equal(evidence.nativeInterruptInjected, 1, "exactly one real mode4 negative response injected");
    equal(evidence.checkpointNonzero, 1, "actual callback returned one native termination request");
    truth(evidence.checkpointReturned > 0, "callback returned rather than throwing");
    equal(evidence.checkpointThrew, 0, "no checkpoint host exception caused native-path unwind");
    equal(evidence.startEntered, 1, "native path entered real _start once"); equal(evidence.startLeft, 1, "native engine left real _start");
    equal(evidence.catchWrites, 0, "interrupted frame catch did not run");
    equal(evidence.finallyWrites, 0, "interrupted frame finally did not run");
    equal(evidence.afterWrites, 0, "interrupted frame continuation did not run");
    truth(activeWorkers.has(worker), "native-path proof obtained without physical Worker.terminate");
    // This covers this interrupted frame, not a prohibition on future VM entries
    // used by runtime error reporting or cleanup after native termination.
    checks.push({ engine, route: "legacy", delivery: "native-callback", name: "native-interrupt-true-unwinds-current-frame", evidence: { ...evidence, outcome: result } });
  } catch (error) {
    throw engineInterruptionFailure(`${engine} native true-return proof failed`, error, diagnostics);
  } finally { await owned.dispose(); }
}
async function testHandled(module: WebAssembly.Module, engine: Engine, route: EngineInterruptionRoute = "legacy"): Promise<void> {
  const owned = await scope(module, engine, route);
  try {
    const child = owned.spawn(handledSignalGuest());
    const worker = await owned.ready(child);
    equal(controlLoad(child.signalState, 2) & 3, 2, "handler registered before readiness");
    equal(await owned.kill(child, 2), 0, "handled SIGINT accepted");
    await owned.exit(child, 23);
    await until(() => controlLoad(worker.probe, probeCell.runReturned) === 1, "handled loop returned from _start");
    const result = await owned.outcome(child);
    equal(result.kind, "exited", "handler retains ordinary chosen exit"); equal(result.code, 23, "handler chosen status");
    equal(child.stdout, "continued 1 true\n", "ordinary continuation after queued handler");
    equal(child.stderr, "ready\nloop-finished\nhandled\n", "Node ordering: synchronous work finishes before handled callback");
    assertDeferredHandledSignal(worker);
    checks.push({ engine, route, delivery: route === "legacy" ? "host" : "page-kill",
      name: `${route === "runtimeProcess" ? "runtimeProcess-page-" : ""}handled-SIGINT-queued-until-yield-and-exits-23`, evidence: snapshotProbe(worker.probe) });
  } finally { await owned.dispose(); }
}
async function testIdleHandled(module: WebAssembly.Module, engine: Engine, route: EngineInterruptionRoute = "legacy", pageDelivered = false): Promise<void> {
  async function runTrial(suppressNotify: boolean, delivery: EngineSignalDelivery) {
    const owned = await scope(module, engine, route);
    let mutation: ReturnType<typeof suppressBudgetNotifications> | undefined;
    try {
      const child = owned.spawn(idleSignalGuest);
      const worker = await owned.ready(child);
      equal(controlLoad(child.signalState, 2) & 3, 2, "idle SIGINT handler registered");
      await until(() => controlLoad(worker.probe, probeCell.idleWaiting) === 1, "guest entered stretched ordinary event-loop service-readiness wait", 15_000, () => guestFinished(worker));
      const generation = controlLoad(worker.probe, probeCell.idleWaitActiveGeneration);
      await new Promise<void>(resolve => setTimeout(resolve, 20));
      equal(controlLoad(worker.probe, probeCell.idleWaitActiveGeneration), generation, "same long wait generation remains entered");
      equal(controlLoad(worker.probe, probeCell.idleWaiting), 1, "idle wait is still entered immediately before kill");
      controlStore(worker.probe, probeCell.idleWaitSampleGeneration, generation);
      if (suppressNotify) mutation = suppressBudgetNotifications(worker.transport!.waitWord, observedAtomics);
      const started = performance.now();
      equal(await owned.kill(child, 2, delivery), 0, "idle handled SIGINT accepted");
      await until(() => { owned.drain(child); return child.stderr.includes("idle-handled\n"); }, "idle event-loop dispatched SIGINT", 15_000, () => guestFinished(worker));
      const handlerLatencyMs = performance.now() - started;
      await owned.exit(child, 23);
      await until(() => controlLoad(worker.probe, probeCell.runReturned) === 1, "idle handler guest _start returned");
      const result = await owned.outcome(child);
      equal(result.kind, "exited", "idle handler retains ordinary exit"); equal(result.code, 23, "idle chosen status");
      equal(child.stderr, "ready\nidle-handled\n", "idle handler output");
      const evidence = snapshotProbe(worker.probe);
      equal(evidence.handledSignal, 2, "idle event loop dequeued authoritative pending SIGINT with mode0");
      equal(controlLoad(child.signalState, 2) & 4, 0, "idle event loop cleared shared pending bit");
      equal(evidence.checkpointNonzero, 0, "idle mode4 checkpoint never dequeues");
      let causalRejection: string | undefined;
      if (suppressNotify) {
        truth(mutation!.count() > 0, "negative control actually suppressed service-readiness notification");
        try { assertCausalIdleWake(evidence, generation); } catch (error) { causalRejection = String(error); }
        truth(causalRejection, "notify-removal mutant must fail the identical positive causal-wake admission");
        equal(evidence.idleWaitSampleCompleted, generation, "negative control completed sampled native wait");
        equal(evidence.idleWaitSampleResult, 2, "notify-removal mutant timed out rather than receiving native ok");
        truth(handlerLatencyMs >= 250, "removed notify must not hide behind production4ms timeout");
      } else assertCausalIdleWake(evidence, generation);
      return { delivery, handlerLatencyMs, generation, suppressedNotifications: mutation?.count() ?? 0, causalRejection, evidence };
    } finally { await cleanupCase([() => mutation?.restore(), () => owned.dispose()]); }
  }
  // Only idle test workers receive this long timeout. Production scheduling and
  // all other waits remain unchanged; CPU benchmark interception stays disabled.
  idleWaitTimeoutMs = 1_000;
  try {
    const deliveries: EngineSignalDelivery[] = pageDelivered ? ["page-kill", "page-killJob"] : ["host"];
    const negativeControls: Awaited<ReturnType<typeof runTrial>>[] = [];
    const trials: (Awaited<ReturnType<typeof runTrial>> & { warmup: boolean })[] = [];
    let complete = true;
    for (const delivery of deliveries) {
      const runDeliveryTrials = async () => {
        const identity = { engine, route, name: "idle-handled-SIGINT", delivery };
        const negative = await runCase({ ...identity, control: "notify-removal" }, () => runTrial(true, delivery));
        if (negative.ok) negativeControls.push(negative.result as Awaited<ReturnType<typeof runTrial>>);
        else complete = false;
        for (let trial = 0; trial < 8; trial++) {
          const positive = await runCase({ ...identity, control: "positive", trial }, () => runTrial(false, delivery));
          if (positive.ok) trials.push({ warmup: trial === 0, ...positive.result as Awaited<ReturnType<typeof runTrial>> });
          else complete = false;
        }
      };
      await runDeliveryTrials();
    }
    if (!complete) return;
    const times = trials.filter(trial => !trial.warmup).map(trial => trial.handlerLatencyMs);
    times.sort((a, b) => a - b);
    const medianMs = times[Math.floor(times.length / 2)]!, maxMs = times[times.length - 1]!;
    const enforceLatency = new URLSearchParams(location.search).has("benchmark");
    const admission = await runCase({ engine, route, name: "idle-latency-summary", delivery: deliveries.join("+") }, async () => {
      if (enforceLatency) {
        truth(medianMs < 10, `${engine} idle SIGINT median ${medianMs}ms must be <10ms on a quiet benchmark host`);
        truth(maxMs < 50, `${engine} idle SIGINT max ${maxMs}ms must be <50ms on a quiet benchmark host`);
      }
    });
    if (!admission.ok) return;
    checks.push({ engine, route, delivery: deliveries.join("+"),
      name: `${pageDelivered ? `${route}-page-kill-and-killJob-` : ""}idle-handled-SIGINT-notifies-blocked-generation-and-exits-23`, evidence: {
      nativeWaitTimeoutMs: 1_000, warmupTrials: deliveries.length, measuredTrials: 7 * deliveries.length, medianMs, maxMs,
      medianBudgetMs: 10, maxBudgetMs: 50, latencyGateEnforced: enforceLatency, negativeControl: negativeControls[0], negativeControls, trials,
      method: `${route}/${deliveries.join("+")} to unbuffered handler stderr, drained every2ms; idle-only native service-readiness wait stretched to1s; exact sampled generation must return native ok; notify-removal negative control must time out and fail identical causal admission; pending-state dequeue remains separate from wake generation`,
    } });
  } finally { idleWaitTimeoutMs = 0; }
}
async function testSleepSyncSignals(module: WebAssembly.Module, engine: Engine): Promise<void> {
  const route: EngineInterruptionRoute = "runtimeProcess";
  const delivery: EngineSignalDelivery = "page-kill";
  // No timeout stretching: this proof measures the real synchronous 1 s sleep.
  equal(idleWaitTimeoutMs, 0, "sleepSync uses unmodified production wait timeouts");
  await runCase({ engine, route, name: "sleepSync-handled-SIGUSR1", delivery }, async () => {
    const owned = await scope(module, engine, route);
    try {
      const child = owned.spawn(sleepSyncSignalGuest(true));
      const worker = await owned.ready(child);
      await until(() => controlLoad(worker.probe, probeCell.idleWaiting) === 1,
        "sleepSync handled guest is blocked in its production wait", 15_000, () => guestFinished(worker));
      equal(controlLoad(child.signalState, 10) & 3, 2, "SIGUSR1 handler registered before sleep");
      equal(await owned.kill(child, 10, delivery), 0, "SIGUSR1 accepted during sleepSync");
      await until(() => child.stderr.includes("after-pump 1\n"), "SIGUSR1 callback delivered after sleepSync", 15_000, () => guestFinished(worker));
      await owned.exit(child, 0);
      const result = await owned.outcome(child);
      equal(result.kind, "exited", "handled sleepSync keeps ordinary process outcome");
      equal(result.code, 0, "handled sleepSync exits normally");
      await until(() => controlLoad(worker.probe, probeCell.runReturned) === 1, "handled sleepSync _start returned");
      const evidence = snapshotProbe(worker.probe);
      const elapsed = assertHandledSleepSync(child.stderr, evidence);
      checks.push({ engine, route, delivery, name: "runtimeProcess-page-sleepSync-SIGUSR1-deferred-handler", evidence: { elapsed, result, stderr: child.stderr, evidence } });
    } finally { await owned.dispose(); }
  });
  await runCase({ engine, route, name: "sleepSync-default-SIGUSR1", delivery }, async () => {
    const owned = await scope(module, engine, route);
    try {
      const child = owned.spawn(sleepSyncSignalGuest(false));
      const worker = await owned.ready(child);
      await until(() => controlLoad(worker.probe, probeCell.idleWaiting) === 1,
        "sleepSync fatal guest is blocked in its production wait", 15_000, () => guestFinished(worker));
      equal(await owned.kill(child, 10, delivery), 0, "default SIGUSR1 accepted during sleepSync");
      await until(() => guestFinished(worker), "default SIGUSR1 unwound sleeping guest", 15_000);
      await owned.exit(child, 138);
      const result = await owned.outcome(child);
      equal(result.kind, "signaled", "default sleepSync signal is terminal");
      equal(result.code, 10, "default sleepSync signal is SIGUSR1");
      const evidence = snapshotProbe(worker.probe);
      assertFatalSleepSync(child.stderr, evidence);
      checks.push({ engine, route, delivery, name: "runtimeProcess-page-sleepSync-default-SIGUSR1-unwinds", evidence: { result, stderr: child.stderr, evidence } });
    } finally { await owned.dispose(); }
  });
}
async function testPreview1Clock(root: boolean): Promise<void> {
  const module = fixtureModule(preview1SignalClockGuest());
  async function runTrial(suppressNotify: boolean) {
    let owned: Awaited<ReturnType<typeof scope>> | undefined;
    let run: Run | undefined;
    let rootRuntime: Runtime | undefined;
    let rootSettled = false;
    let worker: ObservedWorker | undefined;
    let mutation: ReturnType<typeof suppressBudgetNotifications> | undefined;
    let child: Child | undefined;
    let stdout = "", stderr = "";
    const context = { read: () => ({ root, stdout: child?.stdout ?? stdout, stderr: child?.stderr ?? stderr,
      requestedSignal: child ? controlLoad(child.requestedSignal, 0) : undefined,
      ordinaryStatus: child ? owned?.wait(child) : undefined,
      evidence: (worker ?? (root ? guestWorkers.get(1) : undefined)) ? snapshotProbe((worker ?? guestWorkers.get(1))!.probe) : null }), final: undefined as unknown };
    currentCase?.contexts.push(context);
    try {
      if (root) {
        rootRuntime = await fixtureRuntime();
        instrumentPreview1Root = true;
        run = startRun({ engine: "browser", adapter: "preview1", module, args: [], env: { PWD: "/home/user" },
          runtime: rootRuntime, moduleScope: false }, {
          stdout(bytes) { stdout += decoder.decode(bytes); }, stderr(bytes) { stderr += decoder.decode(bytes); },
        });
        void run.done.then(() => { rootSettled = true; });
        await until(() => stderr.includes("ready\n"), "actual legacy Preview1 root ready", 15_000, () => guestFinished(guestWorkers.get(1)));
        worker = guestWorkers.get(1);
        instrumentPreview1Root = false;
      } else {
        owned = await scope(module, "browser", "legacy", "preview1");
        child = owned.spawn(""); worker = await owned.ready(child);
      }
      truth(worker, "actual Preview1 production worker observed");
      equal(controlLoad(worker.probe, probeCell.startEntered), 1, "Preview1 actual _start observer armed before shared-wait collection");
      const observed = worker;
      equal(observed.transport?.route, "runtimeProcess", "signal-only imports use the generic process transport");
      await until(() => controlLoad(observed.probe, probeCell.idleWaiting) === 1, "Preview1 clock entered actual shared interrupt wait", 15_000, () => guestFinished(observed));
      const generation = controlLoad(observed.probe, probeCell.idleWaitActiveGeneration);
      await new Promise<void>(resolve => setTimeout(resolve, 20));
      equal(controlLoad(observed.probe, probeCell.idleWaitActiveGeneration), generation, "same Preview1 clock wait remains entered");
      equal(controlLoad(observed.probe, probeCell.idleWaiting), 1, "Preview1 clock is blocked before page kill");
      controlStore(observed.probe, probeCell.idleWaitSampleGeneration, generation);
      if (suppressNotify) mutation = suppressBudgetNotifications(observed.transport!.waitWord, observedAtomics);
      const started = performance.now();
      if (root) run!.kill(2); else equal(await owned!.kill(child!, 2, "page-kill"), 0, "page Preview1 SIGINT accepted");
      await until(() => {
        if (!root) { owned!.drain(child!); stdout = child!.stdout; stderr = child!.stderr; }
        return stderr.includes("poll-eintr\n");
      }, "Preview1 poll_oneoff returned EINTR and dequeued SIGINT", 15_000, () => guestFinished(observed));
      const latencyMs = performance.now() - started;
      if (root) {
        const result = await run!.done; equal(result.error, undefined, "Preview1 root did not crash");
        equal(result.code, 23, "Preview1 root ordinary exit");
      } else { await owned!.exit(child!, 23); owned!.drain(child!); stdout = child!.stdout; stderr = child!.stderr; }
      await until(() => controlLoad(observed.probe, probeCell.runReturned) === 1, "Preview1 actual _start returned");
      equal(stdout, "", "Preview1 stdout is empty");
      equal(stderr, "ready\npoll-eintr\npoll-clean\n", "EINTR, authoritative dequeue and final nonsticky clock wait");
      const evidence = snapshotProbe(observed.probe);
      equal(evidence.preview1PollPending, 4, "Preview1 EINTR preserves the authoritative pending bit");
      equal(evidence.preview1Delivered, 2, "Preview1 interrupted dequeues actual SIGINT");
      equal(evidence.preview1PendingAfter, 0, "Preview1 pending bit consumed only by interrupted");
      equal(evidence.preview1EmptyDequeues, 1, "Preview1 second dequeue is empty");
      assertNativeEngineCompletion(evidence);
      let causalRejection: string | undefined;
      if (suppressNotify) {
        truth(mutation!.count() > 0, "Preview1 mutant suppressed exact interrupt notification");
        try { assertCausalIdleWake(evidence, generation); } catch (error) { causalRejection = String(error); }
        truth(causalRejection, "Preview1 notify-removal mutant fails identical causal admission");
        equal(evidence.idleWaitSampleResult, 2, "Preview1 notify-removal native wait timed out");
        truth(latencyMs >= 250, "Preview1 removed notify cannot hide behind short rescan");
      } else {
        assertCausalIdleWake(evidence, generation);
        if (new URLSearchParams(location.search).has("benchmark")) truth(latencyMs < 50, "Preview1 page signal must wake clock promptly");
      }
      return { root, latencyMs, generation, suppressedNotifications: mutation?.count() ?? 0, causalRejection, evidence };
    } finally {
      context.final ??= captureContext(context.read);
      instrumentPreview1Root = false;
      await cleanupCase([
        () => mutation?.restore(),
        () => { if (run && !rootSettled) run.kill(9); },
        () => { if (root) (worker ?? guestWorkers.get(1))?.forceTerminate(); },
        () => owned?.dispose(),
        () => disposeRuntime(rootRuntime),
        () => { if (root) guestWorkers.delete(1); },
      ]);
    }
  }
  idleWaitTimeoutMs = 1_000;
  try {
    const identity = { engine: "browser", route: "legacy", name: `preview1-${root ? "root" : "child"}-clock`, delivery: root ? "real-startRun-killJob" : "page-kill" };
    const negative = await runCase({ ...identity, control: "notify-removal" }, () => runTrial(true));
    const positiveCase = await runCase({ ...identity, control: "positive" }, () => runTrial(false));
    if (!negative.ok || !positiveCase.ok) return;
    const negativeControl = negative.result, positive = positiveCase.result;
    checks.push({ engine: "browser", route: "legacy", delivery: root ? "real-startRun-killJob" : "page-kill",
      name: `legacy-preview1-${root ? "root" : "child"}-clock-EINTR-dequeue-and-nonsticky-wait`,
      evidence: { nativeWaitTimeoutMs: 1_000, negativeControl, positive } });
  } finally { idleWaitTimeoutMs = 0; }
}
async function benchmark(module: WebAssembly.Module, engine: Engine, pristine?: WebAssembly.Module): Promise<object> {
  // Correctness cases observe real callbacks. Do NOT add per-checkpoint Atomics,
  // decoder or proxy work to the timed production import path.
  observeCheckpoints = false;
  try {
    const result = await measureInterruptionOverhead(async (mode, source) => {
      hooks = mode !== "candidate-masked";
      const owned = await scope(mode === "pristine" ? pristine! : module, engine);
      try {
        const child = owned.spawn(source);
        await owned.exit(child, 0);
        const worker = guestWorkers.get(child.pid); truth(worker, "benchmark worker missing");
        await until(() => controlLoad(worker.probe, probeCell.runReturned) === 1, "benchmark _start returned");
        const match = /BENCH (\d+) (\d+)/.exec(child.stdout); truth(match, `benchmark output: ${child.stdout} ${child.stderr}`);
        equal(controlLoad(worker.probe, probeCell.slotMasked), hooks ? 0 : 1, "disabled baseline masks optional signal slot before _start");
        return { milliseconds: Number(match[1]), checksum: Number(match[2]) };
      } finally { await owned.dispose(); }
    }, Boolean(pristine));
    return { engine, ...result };
  } finally { hooks = true; observeCheckpoints = true; }
}

async function loadCandidate(engine: Engine, name: string, prefix = "/") {
  const response = await fetch(`${prefix}${name}`); truth(response.ok, `fresh artifact ${name}: HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const fingerprint = async (bytes: Uint8Array<ArrayBuffer>) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), byte => byte.toString(16).padStart(2, "0")).join("");
  const hash = await fingerprint(bytes);
  const artifacts = [{ engine, name, sha256: hash, bytes: bytes.byteLength }];
  const candidate = await WebAssembly.compile(bytes);
  const kind = programKind(candidate);
  const expected = engine === "browser" ? "single" : engine;
  truth(kind === expected, `${engine} core declaration mismatch`);
  if (kind === "single") { recordProgramMemory(candidate, bytes); return { module: candidate, hash, artifacts }; }
  const sideName = programProfile(kind).side;
  const responseSide = await fetch(`${prefix}${sideName}`); truth(responseSide.ok, `fresh artifact ${sideName}: HTTP ${responseSide.status}`);
  const side = new Uint8Array(await responseSide.arrayBuffer());
  artifacts.push({ engine, name: sideName, sha256: await fingerprint(side), bytes: side.byteLength });
  return { module: await prepareProgram({ kind, core: bytes, side }), hash, artifacts };
}

async function testBrowserPmInstall(browserModule: WebAssembly.Module, pmModule: WebAssembly.Module): Promise<void> {
  const owned = await scope(browserModule, "browser", "legacy", "bun", async () => pmModule);
  try {
    await trackCall("filesystem.writeFile(package.json)", () => owned.filesystem.writeFile("/home/user/package.json", JSON.stringify({ name: "pm-acceptance", dependencies: {} })));
    await trackCall("filesystem.flush", () => owned.filesystem.flush());
    const child = owned.spawnArgs(["bun", "install"]);
    await owned.exit(child, 0);
    const worker = guestWorkers.get(child.pid);
    truth(worker, "pm acceptance worker not observed");
    checks.push({
      engine: "browser",
      route: "pm",
      name: "pm-install",
      evidence: { stdout: child.stdout, stderr: child.stderr },
    });
  } finally { await owned.dispose(); }
}

async function runBrowserPmAcceptance(
  artifacts: { engine: Engine; name: string; sha256: string; bytes: number }[],
  modules: readonly { engine: Engine; module: WebAssembly.Module }[],
): Promise<void> {
  let pmModule: WebAssembly.Module | undefined;
  await runCase({ engine: "browser", route: "artifact", name: "load-pm" }, async () => {
    const loaded = await loadCandidate("browser", "bun-pm.wasm");
    pmModule = loaded.module;
    artifacts.push(...loaded.artifacts);
  });
  const browserModule = modules.find(entry => entry.engine === "browser")?.module;
  if (!pmModule || !browserModule) return;
  const readyPm = pmModule;
  await runCase({ engine: "browser", route: "pm", name: "pm-install" }, () => testBrowserPmInstall(browserModule, readyPm));
}

void (async () => {
  const benchmarks: unknown[] = [];
  const artifacts: { engine: Engine; name: string; sha256: string; bytes: number }[] = [];
  const modules: { engine: Engine; name: string; hash: string; module: WebAssembly.Module }[] = [];
  let fatalError: unknown;
  let functionalComplete = false;
  // Busy-guest stops run last, in their own fresh page: a busy guest that ever outlived its
  // proof would spin on in this page's process and starve every case after it.
  const busyPhase = new URLSearchParams(location.search).get("phase") === "busy";
  const publish = (error: unknown) => {
    const safe = functional.safe && destroyErrors.length === 0 && activeWorkers.size === 0 && !watchdogExpired;
    Object.assign(globalThis, { engineInterruptionResult: {
      ok: !error && functional.ok && safe,
      artifacts, checks, outcomes: functional.outcomes, benchmarks, functionalComplete,
      incomplete: !functionalComplete,
      incompleteReason: functionalComplete ? undefined : "Remaining independent cases were not run after a safety, setup or deadline abort; outcomes retain every completed case.",
      error: errorWithStack(error),
      cleanup: { activeWorkers: activeWorkers.size, safe, errors: destroyErrors, watchdogExpired },
      unsafeCleanup: safe ? undefined : "case execution quiescence or owned resource cleanup is unproved",
    } });
  };
  let timeoutError: Error | undefined;
  let finalizing: Promise<void> | undefined;
  const deadline = performance.now() + watchdogMs;
  // Latches the deadline error once, from the timer or from a late finalizer.
  const expire = () => {
    if (timeoutError) return;
    watchdogExpired = true;
    const running = currentIdentity ? `${currentIdentity.engine}/${currentIdentity.route}/${currentIdentity.name}` : activePhase;
    timeoutError = new Error(`engine interruption watchdog expired after ${watchdogMs} ms while running ${running}; awaiting ${JSON.stringify(inflightCalls())}`);
  };
  // One bounded teardown and one publication for both the normal and the watchdog path.
  const finalize = () => finalizing ??= (async () => {
    activePhase = "teardown";
    await boundedDestroy();
    clearTimeout(watchdog);
    // A timer callback can run late; the monotonic deadline decides.
    if (performance.now() >= deadline) expire();
    publish(timeoutError ?? fatalError);
  })();
  const watchdog = setTimeout(() => { expire(); void finalize(); }, watchdogMs);
  try {
    const runEngineMatrix = async () => {
      activePhase = "functional matrix";
      truth(crossOriginIsolated, "engine interruption requires cross-origin isolation");
    const selected = selectInterruptionEngines(new URLSearchParams(location.search).get("engines") ?? undefined);
    const candidates: { engine: Engine; name: string }[] = selected.map(engine => ({ engine, name: interruptionCore(engine) }));
    for (const { engine, name } of candidates.concat([{ engine: "browser", name: "bun-browser.wasm" }])) {
      let module: WebAssembly.Module | undefined, hash = "";
      await runCase({ engine, route: "artifact", name: "load-candidate" }, async () => {
        const loaded = await loadCandidate(engine, name);
        hash = loaded.hash; module = loaded.module;
        artifacts.push(...loaded.artifacts);
      });
      // Other engines and Preview1 remain independent of an unavailable artifact.
      if (!module) continue;
      const loaded = module;
      modules.push({ engine, name, hash, module: loaded });
      if (busyPhase) { await runBusyStops(loaded, engine); continue; }
      await runCase({ engine, route: "legacy", name: "boot" }, async () => {
        const boot = await scope(loaded, engine);
        try {
          const child = boot.spawn("require('node:fs').writeSync(2,'boot\\n');");
          await boot.exit(child, 0);
          equal(child.stderr, "boot\n", `${engine} guest bootstrap`);
        } finally { await boot.dispose(); }
      });
      for (const signal of [2, 15] as const) await runCase({ engine, route: "legacy", name: `default-${signal}` }, () => testDefault(loaded, engine, signal));
      if (engine !== "browser") {
        await runCase({ engine, route: "legacy", name: "native-true-return" }, () => testNativeInterrupt(loaded, engine));
        await runCase({ engine, route: "legacy", name: "handled-SIGINT" }, () => testHandled(loaded, engine));
        await runCase({ engine, route: "legacy", name: "nested-SIGINT-default-15" }, () => testDefault(loaded, engine, 15, true));
        await testIdleHandled(loaded, engine);
        for (const signal of [2, 15] as const) await runCase({ engine, route: "runtimeProcess", name: `default-${signal}` }, () => testDefault(loaded, engine, signal, false, "runtimeProcess"));
        await runCase({ engine, route: "runtimeProcess", name: "handled-SIGINT" }, () => testHandled(loaded, engine, "runtimeProcess"));
        await runCase({ engine, route: "runtimeProcess", name: "nested-SIGINT-default-15" }, () => testDefault(loaded, engine, 15, true, "runtimeProcess"));
        await testIdleHandled(loaded, engine, "legacy", true);
        await testIdleHandled(loaded, engine, "runtimeProcess", true);
        await testSleepSyncSignals(loaded, engine);
      }
    }
    if (!busyPhase) {
      await testPreview1Clock(true);
      await testPreview1Clock(false);
      if (new URLSearchParams(location.search).has("pm")) await runBrowserPmAcceptance(artifacts, modules);
    }
    functionalComplete = true;
    // Never start timings when even one functional scenario is RED. Functional
    // matrix runs have already retained every safely reachable independent case.
    const query = new URLSearchParams(location.search);
    if (functional.ok && query.has("benchmark") && !busyPhase) {
      for (const { engine, name, hash, module } of modules) {
        if (engine === "browser") continue;
        activePhase = `benchmark ${engine}`;
        let pristine: WebAssembly.Module | undefined, pristineSha256: string | undefined;
        let pristineArtifacts: Awaited<ReturnType<typeof loadCandidate>>["artifacts"] | undefined;
        if (query.has("baseline")) {
          const baseline = await loadCandidate(engine, name, "/baseline/");
          pristineSha256 = baseline.hash;
          truth(pristineSha256 !== hash, "pristine baseline must not reuse candidate bytes");
          pristine = baseline.module;
          pristineArtifacts = baseline.artifacts;
        }
        benchmarks.push({ wasmSha256: hash, artifacts: artifacts.filter(file => file.engine === engine), pristineSha256, pristineArtifacts, ...await benchmark(module, engine, pristine) });
      }
    }
      }
      await runEngineMatrix();
  } catch (error) { fatalError = error; }
  finally {
    await finalize();
  }
})();
