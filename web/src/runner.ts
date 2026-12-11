import { programMemory } from "../../src/program-memory.ts";
import { beginMemorySnapshot, endMemorySnapshot, memoryCommandId, recordMemorySnapshot } from "./memory-telemetry.js";
import { isSharedGroupCore, pairedEngines } from "../../src/engine-kind.ts";
import { programMetadata } from "../../src/assets.js";
// Running bun.wasm from a page: loading the engine's wasm, and starting one `bun …` command in a
// fresh worker with its networking (fetch, Bun.serve previews). Shared by the playground (main.ts)
// and the sandbox (../sandbox/).

import type { ProcessRuntime } from "../../src/process-runtime.js";
import { createPmLoader, createToolsLoader, loadEngineProgram, MODULE_SCOPE } from "./engine-loader";
import { verifyMemoryProfile, type ProgramMemoryProfile } from "./program-profile";
import { createBunNetworkHelper, dispatchBunNetwork, disposeBunNetworkHelper, type BunNetworkOptions, type RuntimeNetworkHelper } from "./net/helper";
import { createRing } from "./net/ring";
import { SubprocessBroker, type ExecutableRegistration } from "./subprocess-broker";
import { siblingWorkerUrl, type Preview1LauncherOptions } from "./bun-launcher.js";
import { entryAssetUrl } from "./entry-assets.js";
import { PAGE_INSTALL_ENV } from "./install-cache.js";
import { createNotificationBridge, type NotificationBridge, claimOutcome, type OutcomeWord, captureNativeReturn, captureProcessObserver, type ProcessObserver, createPreview1Network, waitStatus } from "waffle/adapter/host";
import { isPmCommand, isToolCommand } from "./tool-command";
import { ENGINE_BIN, bunEnvironment, engineEnvironment } from "../../src/executable-paths.js";
import { installLookupServer } from "./net/lookup.js";
import { runtimeRelay } from "./net/relay.js";
import type { Engine, RunRequest, WorkerMessage } from "./bun-executor";
import { pageFacts } from "./engine-stack-budget";
import { runtimeSharedObjectRoute, type SharedObjectRoute } from "./shared-objects/runtime.js";
import type { BunSharedConnection } from "./shared-objects/protocol.js";

const loadTools = createToolsLoader();
const loadPm = createPmLoader();

export function physicalStop(worker: Pick<Worker, "terminate">, terminating: () => void, returned: () => void, stopped: () => void): Promise<void> {
  const terminate = worker.terminate.bind(worker);
  return new Promise<void>(resolve => {
    let completion: unknown;
    try { completion = terminate(); }
    finally { terminating(); }
    const complete = () => { returned(); stopped(); };
    if (completion === undefined) { complete(); resolve(); return; }
    resolve(Promise.resolve(completion).then(complete));
  });
}

export interface RunOptions {
  engine: Engine;
  profile?: ProgramMemoryProfile;
  module: WebAssembly.Module;
  /** Arguments after `bun`; a Preview1 root's complete argv. */
  args: string[];
  /** Bun roots add their engine PATH; a Preview1 root receives exactly this environment. */
  env: Record<string, string>;
  /** Shared service owned by the page, also used by editor and shell. */
  runtime: ProcessRuntime;
  network?: BunNetworkOptions;
  preview1?: Preview1LauncherOptions;
  /** From registerModuleScope(): run the worker under ./__bunwasm/. */
  moduleScope: boolean;
  trace?: boolean;
  /** Skip Bun host slots for arbitrary Preview1 guests. */
  adapter?: RunRequest["adapter"];
  /** An existing process transport to root the run at; the run creates one otherwise. */
  runtimeProcess?: RunRequest["runtimeProcess"];
}

export interface RunHooks {
  phase?(name: string, duration: number): void;
  stdout(data: Uint8Array): void;
  stderr(data: Uint8Array): void;
}

export interface RunResult {
  code: number;
  /** Set when bun.wasm crashed or the worker failed to start. */
  error?: string;
}

export interface Run {
  readonly done: Promise<RunResult>;
  /** Signal the foreground job with SIGINT; a second call or explicit 9 force-kills it. */
  kill(signal?: 2 | 9 | 15): void;
}

/** `?slots=table|off` on the page: how the wasm engines get host functions (see RunRequest.slots). */
function slotsMode(): RunRequest["slots"] {
  const value = typeof location === "undefined" ? null : new URLSearchParams(location.search).get("slots");
  return value === "table" || value === "off" ? value : "imports";
}

const registeredPrograms = new WeakMap<ProcessRuntime, Set<string>>();
const runtimeProfiles = new WeakMap<ProcessRuntime, ProgramMemoryProfile>();

/** A Preview1 root is a generic program: it gets a snapshot of the caller's exact argv and
 * environment. Only a Bun root gets its engine executable as argv[0], PATH and BUNWASM_EXEC_PATH. */
function rootCommand(options: RunOptions): Pick<RunRequest, "args" | "env"> {
  if (options.adapter === "preview1") return { args: options.args.slice(), env: { ...options.env } };
  const executable = `${ENGINE_BIN[options.engine]}/bun`;
  return {
    args: [executable].concat(options.args),
    env: {
      ...engineEnvironment(options.engine, bunEnvironment(options.env)),
      ...(options.network?.rewritePackageUrl ? PAGE_INSTALL_ENV : undefined),
      BUNWASM_EXEC_PATH: executable,
    },
  };
}

async function preparePreview1Network(
  options: RunOptions,
  request: Omit<RunRequest, "controlGrant">,
): Promise<Awaited<ReturnType<typeof createPreview1Network>> | undefined> {
  if (options.adapter !== "preview1") return;
  const sockets = options.preview1?.sockets ?? [];
  if (!sockets.length) return;
  const relay = await runtimeRelay(options.runtime, options.network?.relay);
  const owner = await createPreview1Network(options.runtime, {
    sockets,
    connect: options.network?.connect ?? relay?.connect,
  });
  request.network = owner?.connection;
  return owner;
}

function registerEngineCommands(subprocess: SubprocessBroker, programs: Set<string>, engine: Engine, module: Extract<ExecutableRegistration, { adapter: "bun" }>["module"]): void {
  for (const command of ["bun", "node", "nodejs"]) {
    const path = `${ENGINE_BIN[engine]}/${command}`;
    subprocess.register(path, { module, adapter: "bun", engine });
    programs.add(path);
  }
}

function registerEnginePrograms(subprocess: SubprocessBroker, programs: Set<string>, selected: Engine, adapter: RunRequest["adapter"], selectedModule: WebAssembly.Module, profile: ProgramMemoryProfile): void {
  const engines: readonly Engine[] = pairedEngines;
  for (const engine of engines.concat(["browser"], selected === "spidermonkey" ? [selected] : [])) {
    const name = `${ENGINE_BIN[engine]}/bun`;
    if (programs.has(name)) continue;
    let loading: Promise<WebAssembly.Module> | undefined;
    const module = engine === selected && adapter !== "preview1" ? selectedModule
      : () => loading ??= loadEngineProgram(engine, profile, () => {}).then(result => result.module);
    registerEngineCommands(subprocess, programs, engine, module);
  }
}

/** A group core links only into a group admitted by the page, charged by that group's owner. */
async function adoptRootProgram(subprocess: SubprocessBroker, transport: Parameters<SubprocessBroker["adoptRuntimeRoot"]>[0], module: WebAssembly.Module, cancelled: () => boolean) {
  const group = isSharedGroupCore(module);
  const controlGrant = await subprocess.adoptRuntimeRoot(transport, group ? "group" : programMemory(module), cancelled);
  if (!controlGrant || cancelled()) return undefined;
  const linkPlan = programMetadata(module).linkPlan;
  if (group && !linkPlan) throw new TypeError("Memory group root requires a prepared link plan");
  const member = group && linkPlan ? subprocess.admitRootGroup({ module, linkPlan }) : undefined;
  return { controlGrant, memoryGroup: member?.request, groupTransfer: member ? Array.from(member.transfer as Iterable<MessagePort>) : [] };
}

function acceptRootSharedConnection(route: SharedObjectRoute | undefined, message: BunSharedConnection, terminal: boolean): string | undefined {
  if (terminal) { route?.close(); message.port.close(); return; }
  try {
    if (route?.accept(message)) return;
    message.port.close();
    return "Bun shared-object route is unavailable";
  } catch (error) {
    route?.close();
    return String(error);
  }
}

/** Fences the relay and stops its worker after the root worker's physical stop, as Waffle's
 * process broker does; a failed stop is reported, never retried. */
function releaseNotifications(bridge: NotificationBridge | undefined): void {
  void bridge?.dispose().catch(error => console.error("bun-wasm: notification relay stop failed", error));
}

/** Starts `bun <args>` in a fresh worker, rooting a process tree in the page's runtime. */
export function startRun(options: RunOptions, hooks: RunHooks): Run {
  const profile = options.profile ?? (isSharedGroupCore(options.module) ? "shared-group" : "split");
  if (options.adapter !== "preview1") verifyMemoryProfile(options.module, profile);
  const registeredProfile = runtimeProfiles.get(options.runtime);
  if (registeredProfile && registeredProfile !== profile) throw new TypeError("A Bun runtime cannot switch program memory profiles");
  runtimeProfiles.set(options.runtime, profile);
  const ring = options.adapter !== "preview1" && globalThis.crossOriginIsolated === true ? createRing() : null;
  const lookupChannel = options.engine === "browser" && options.adapter !== "preview1" ? new MessageChannel() : null;
  let helper: RuntimeNetworkHelper | undefined;
  let networkOwner: Awaited<ReturnType<typeof createPreview1Network>> | undefined;
  let socketRoot: Awaited<ReturnType<typeof options.runtime.filesystem.directoryHandle>> | undefined;
  let disposeLookup: (() => void) | undefined;
  // The runtime exists only on an isolated page, so every run roots a process tree. The root
  // worker, its children and the shell all spawn through the same service; its transport and
  // client chunks load on first use rather than with the page.
  const filesystemIdentity = (options.runtimeProcess?.data as { filesystem?: import("waffle/adapter/host").FilesystemIdentity } | undefined)?.filesystem;
  const pid = options.runtime.identities.pid(), job = options.runtime.identities.job();
  const memoryTelemetryId = crypto.randomUUID();
  const workerUrl = entryAssetUrl(options.moduleScope ? `${MODULE_SCOPE}worker.js` : "./worker.js").href;
  let notifications: NotificationBridge | undefined;
  let request: Omit<RunRequest, "controlGrant">;
  try {
    request = {
      engine: options.engine,
      adapter: options.adapter,
      runtimeProcess: options.runtimeProcess,
      module: options.module,
      ...programMetadata(options.module),
      ...rootCommand(options),
      filesystem: filesystemIdentity ? options.runtime.filesystem.connect(filesystemIdentity) : options.runtime.filesystem.fork(),
      trace: options.trace ?? false,
      stackHost: pageFacts(),
      net: ring,
      lookupPort: lookupChannel?.port2,
      slots: slotsMode(),
    };
  } catch (error) {
    lookupChannel?.port1.close();
    lookupChannel?.port2.close();
    throw error;
  }
  let sharedRoute: SharedObjectRoute | undefined;
  try {
    sharedRoute = options.engine === "browser" && options.adapter !== "preview1"
      ? runtimeSharedObjectRoute(options.runtime) : undefined;
    request.sharedObjects = sharedRoute ? { owner: sharedRoute.owner } : undefined;
  } catch (error) {
    request.filesystem.port.close();
    request.lookupPort?.close();
    lookupChannel?.port1.close();
    lookupChannel?.port2.close();
    sharedRoute?.close();
    throw error;
  }
  let rootOutcome: OutcomeWord | null = null;
  let rootObserver: ProcessObserver | undefined;
  let nativeReturned: (() => void) | undefined;
  let rootPid = pid, rootJob = job;
  let rootAcknowledged = false;
  let rootQuiescence: Promise<void> | undefined;
  let rootConsumerRelease: (() => void) | undefined;
  let worker: Worker | undefined;
  let workerAcquisition: Promise<Worker> | undefined;
  let subprocess: SubprocessBroker | undefined;
  let finished = false;
  let confirmed = false;
  let setupRevoked = false;
  const quiesceRoot = (): void | Promise<void> => {
    if (rootAcknowledged) return;
    return rootQuiescence ??= options.runtime.filesystem.quiesce(request.filesystem);
  };
  let workerStopped = false;
  let workerStop: Promise<void> | undefined;
  const releaseRootConsumer = () => { rootConsumerRelease?.(); rootConsumerRelease = undefined; };
  const stopWorker = (): Promise<void> => {
    sharedRoute?.close();
    if (workerStopped) return workerStop ?? Promise.resolve();
    workerStopped = true;
    const completion = Promise.withResolvers<void>();
    workerStop = completion.promise;
    void workerStop.catch(error => console.error("bun-wasm: root physical stop failed", error));
    const stop = (taken: Worker) => {
      const receipt = subprocess?.captureRootStop();
      const returned = nativeReturned;
      return physicalStop(taken, () => receipt?.terminating(), () => returned?.(), () => receipt?.stopped());
    };
    try {
      const pending = worker ? stop(worker) : workerAcquisition?.then(stop, () => {});
      Promise.resolve(pending).then(() => { releaseRootConsumer(); completion.resolve(); }, completion.reject);
    } catch (error) { completion.reject(error); }
    request.filesystem.port.close();
    request.lookupPort?.close();
    lookupChannel?.port1.close();
    lookupChannel?.port2.close();
    disposeLookup?.();
    releaseNotifications(notifications);
    try { if (helper) disposeBunNetworkHelper(helper); }
    finally {
      try { networkOwner?.dispose(); }
      finally {
        networkOwner = undefined;
        socketRoot?.release();
        socketRoot = undefined;
      }
    }
    return workerStop;
  };
  const stopRoot = () => stopWorker();
  const starting = performance.now();
  let settle: (result: RunResult) => void = () => {};
  const done = new Promise<RunResult>((resolve) => (settle = resolve));
  let selectedResult: RunResult | undefined;
  let outcomeTimer: ReturnType<typeof setTimeout> | null = null;
  function confirm(ownedDisposal = false) {
    if (confirmed || (options.runtime.disposed && !ownedDisposal)) return;
    confirmed = true;
    endMemorySnapshot(memoryTelemetryId);
    // The admission fence proves completion. Never make run.done depend on terminate().
    settle(selectedResult!);
    void Promise.resolve(stopRoot()).catch(() => {});
  }
  function finish(result: RunResult, acknowledged = false, signal?: number, ownedDisposal = false) {
    // Page disposal may take ownership while this run is already awaiting its root fence.
    // Its stop hook runs after the owned fence and must settle that existing outcome too.
    if (finished) { if (ownedDisposal) confirm(true); return; }
    if (options.runtime.disposed && !ownedDisposal) return;
    const observed = rootObserver?.read();
    if (observed?.kind === "terminated") return;
    if (rootOutcome) {
      const winner = observed?.kind === "selected" ? observed.result : claimOutcome(rootOutcome, signal === undefined
        ? { kind: "exited", code: result.code } : { kind: "signaled", code: signal });
      result = (winner.kind === "start-failed" || winner.kind === "exited" && winner.code === result.code) && result.error
        ? { code: waitStatus(winner), error: result.error } : { code: waitStatus(winner) };
    }
    if (!ownedDisposal) subprocess?.revokeRuntimeProcess(rootPid);
    selectedResult = result;
    finished = true;
    sharedRoute?.close();
    if (outcomeTimer !== null) clearTimeout(outcomeTimer);
    outcomeTimer = null;
    if (acknowledged) {
      rootAcknowledged = true;
      options.runtime.filesystem.reap(request.filesystem);
    }
    const rootExit = ownedDisposal ? undefined : subprocess?.rootExit(result.code);
    // Outcome/revocation is immediate; confirmation and physical stop require the filesystem
    // fence. An adopted root's exit already joins it; only a root the service never saw needs its own.
    const quiescence = acknowledged || ownedDisposal || rootExit ? undefined : quiesceRoot();
    if (quiescence || rootExit) void Promise.all([quiescence, rootExit]).then(() => confirm())
      .catch(error => { if (!options.runtime.disposed) console.error("bun-wasm: root teardown failed", error); });
    else confirm(ownedDisposal);
  }
  try {
    rootConsumerRelease = options.runtime.retainConsumer({
      filesystem: request.filesystem,
      // stopWorker logs its own failure.
      revoke: () => { if (finished) return; if (!subprocess) { setupRevoked = true; sharedRoute?.close(); void stopWorker(); return; } finish({ code: 137 }, false, 9, true); },
      stop: stopRoot,
    });
    subprocess = new SubprocessBroker(workerUrl, options.runtime, {
      loadTools, loadPm, network: options.network,
      rootFilesystem: request.filesystem, rootAcknowledged: () => rootAcknowledged,
      stopRoot: () => {
        const observed = rootObserver?.read();
        if (observed?.kind !== "terminated") finish({ code: observed?.kind === "selected" ? waitStatus(observed.result) : 137 }, false, undefined, true);
        return stopWorker();
      },
      output: (fd, data) => (fd === 2 ? hooks.stderr : hooks.stdout)(data),
    });
  } catch (error) {
    sharedRoute?.close();
    releaseRootConsumer();
    // stopWorker logs its own failure.
    void stopWorker();
    throw error;
  }
  if (setupRevoked || finished) {
    sharedRoute?.close();
    releaseRootConsumer();
    // stopWorker logs its own failure.
    void stopWorker();
    throw new Error("Bun root runtime was revoked during setup");
  }
  // Real engine executables are registered once per runtime. Each root inherits an ordinary
  // PATH selecting its engine; explicit absolute paths are never rewritten.
  try {
    let programs = registeredPrograms.get(options.runtime);
    if (!programs) registeredPrograms.set(options.runtime, programs = new Set());
    if (!subprocess) throw new Error("Bun process controller did not initialize");
    registerEnginePrograms(subprocess, programs, options.engine, options.adapter, options.module, profile);
  } catch (error) {
    sharedRoute?.close();
    releaseRootConsumer();
    // stopWorker logs its own failure.
    void stopWorker();
    throw error;
  }
  const onNetwork = (message: unknown) => {
    if (!helper) return;
    try { dispatchBunNetwork(helper, message); }
    catch (error) { finish({ code: 126, error: String(error) }); }
  };
  const onSharedConnection = (message: BunSharedConnection) => {
    const observed = rootObserver?.read();
    const terminal = options.runtime.disposed || finished || Boolean(observed && observed.kind !== "pending");
    const error = acceptRootSharedConnection(sharedRoute, message, terminal);
    if (error) finish({ code: 126, error });
  };
  const onMessage = (event: MessageEvent<WorkerMessage>) => {
    const msg = event.data;
    if (msg.type === "shared-control-allocation") { subprocess?.rootControlAllocated(msg.buffer); return; }
    if (recordMemorySnapshot(msg)) return;
    if (msg.type === "bun-shared-connect") { onSharedConnection(msg); return; }
    if (options.runtime.disposed) return;
    if (finished) {
      if (msg.type === "runtime-proc") subprocess?.rejectRuntimeMessage(msg);
      return;
    }
    if (msg.type === "observation-error") {
      console.error("bun-wasm: root observation failed", msg.message, msg.cleanupErrors);
      return;
    }
    if (msg.type === "cleanup-error") {
      console.error("bun-wasm: root cleanup failed", msg.message);
      finish({ code: msg.code }, false, msg.signal);
      return;
    }
    const observed = rootObserver?.read();
    if (observed?.kind === "terminated") return;
    const selected = observed?.kind === "selected" ? observed.result : null;
    if (selected?.kind === "signaled" && msg.type !== "exit" && msg.type !== "error") {
      // Reject capabilities at the dispatch boundary too: the periodic observer need not have
      // run yet when a guest catches its own terminal unwind and sends more messages.
      if (msg.type === "runtime-proc") subprocess?.rejectRuntimeMessage(msg);
      finish({ code: selected.status }, false, selected.code);
      return;
    }
    if (msg.type === "runtime-proc") {
      void subprocess?.runtimeMessage(msg, rootPid).catch(error => console.error("bun-wasm: process message failed", error));
      return;
    }
    if (msg.type === "phase") {
      const duration = msg.name === "worker-start" ? performance.now() - starting : msg.duration;
      performance.measure(`bunwasm:${msg.name}`, { start: performance.now() - duration, duration });
      hooks.phase?.(msg.name, duration);
      return;
    }
    if (msg.type === "net") {
      onNetwork(msg);
      return;
    }
    if (msg.type === "stdout" || msg.type === "stderr") {
      (msg.type === "stdout" ? hooks.stdout : hooks.stderr)(msg.data);
      return;
    }
    if (msg.type !== "exit" && msg.type !== "error") return;
    if (msg.cleanupErrors?.length) console.error("bun-wasm: root cleanup failed", msg.cleanupErrors);
    // Terminals want CRLF between the error's stack lines.
    if (msg.type === "error") finish({ code: msg.code, error: `bun.wasm crashed: ${msg.message}`.replace(/\r?\n/g, "\r\n") }, true);
    else finish({ code: msg.code }, true, msg.signal);
  };
  const onError = (event: ErrorEvent) => {
    event.preventDefault();
    finish({ code: 1, error: `worker error (${workerUrl}): ${event.message || (event.error instanceof Error ? event.error.message : "the browser could not load or execute the worker script")}${event.filename ? ` at ${event.filename}:${event.lineno}:${event.colno}` : ""}` });
  };
  let interrupted = false;
  let prepared = false;
  const pendingKills: (2 | 9 | 15)[] = [];
  void (async () => {
    if (finished || options.runtime.disposed) return;
    // Acquisition remains owned even if completion or page disposal wins before it returns.
    const { workerProcessState, createWorkerProcessTransport } = await import("./lazy-worker-process.js");
    if (finished || options.runtime.disposed) return;
    const transport = request.runtimeProcess ??= createWorkerProcessTransport({ pid, job, identity: options.runtime.identities.buffer });
    rootObserver = captureProcessObserver(transport);
    nativeReturned = captureNativeReturn(transport);
    const state = workerProcessState(transport);
    rootOutcome = state.signals.outcome;
    rootPid = state.pid;
    rootJob = state.job;
    workerAcquisition = Promise.resolve().then(subprocess.takeWorker.bind(subprocess, workerUrl));
    const taken = await workerAcquisition;
    if (finished || workerStopped || options.runtime.disposed) return stopWorker();
    worker = taken;
    worker.onmessage = onMessage;
    worker.onerror = onError;
    const { port: _port, ...filesystem } = request.filesystem;
    transport.data = { ...(transport.data as object | undefined), filesystem };
    const commandModule = await selectRootCommandModule(options.adapter, options.args, options.env.BUN_OPTIONS, loadTools, loadPm);
    if (commandModule) {
      request.module = commandModule;
      Object.assign(request, programMetadata(request.module));
    }
    if (preparationStopped()) return;
    if (!subprocess) return;
    const adopted = await adoptRootProgram(subprocess, transport, request.module, () => finished);
    if (!adopted) return;
    const { controlGrant, groupTransfer } = adopted;
    request.memoryGroup = adopted.memoryGroup;
    releaseRootConsumer();
    prepared = true;
    for (const signal of pendingKills) kill(signal);
    pendingKills.length = 0;
    if (preparationStopped()) return;
    networkOwner = await preparePreview1Network(options, request);
    if (networkOwner && (preparationStopped() || workerStopped)) {
      networkOwner.dispose();
      networkOwner = undefined;
      return;
    }
    let network;
    if (ring || lookupChannel) {
      network = await options.runtime.network();
      if (preparationStopped()) return;
      if (lookupChannel) disposeLookup = installLookupServer(lookupChannel.port1, network);
      if (ring) {
        const root = await options.runtime.filesystem.directoryHandle("/");
        if (preparationStopped() || workerStopped) { root.release(); return; }
        socketRoot = root;
        const relay = await runtimeRelay(options.runtime, options.network?.relay);
        helper = createBunNetworkHelper(network, ring, {
          ...options.network,
          connect: options.network?.connect ?? relay?.connect,
          pathScope: { filesystem: request.filesystem, directory: root.handle },
        });
        if (workerStopped) { disposeBunNetworkHelper(helper); socketRoot?.release(); socketRoot = undefined; return; }
      }
      if (preparationStopped()) return;
    }
    if (!preparationStopped() && worker) {
      // A networked root sleeps in the network poll; Waffle's page-owned notification relay
      // wakes it on filesystem commits, as launchWorker arranges for every child process.
      // A relay created after the physical stop would have no later stop to release it.
      if (ring && !workerStopped) {
        notifications = createNotificationBridge(siblingWorkerUrl(workerUrl, "notification-worker.js"));
        request.notifications = notifications.connection;
      }
      const transfers = [request.filesystem.port]
        .concat(request.lookupPort ? [request.lookupPort] : [])
        .concat(request.notifications ? [request.notifications.port] : [])
        .concat(request.network ? [request.network.port] : [])
        .concat(groupTransfer);
      request.memoryTelemetry = beginMemorySnapshot(options.engine, memoryTelemetryId, memoryCommandId(options.runtime, rootJob), request.module);
      worker.postMessage({ ...request, controlGrant } satisfies RunRequest, transfers);
      watchOutcome();
    }
  })().catch(error => finish({ code: 126, error: String(error) }));
  function preparationStopped(): boolean {
    if (finished || options.runtime.disposed) return true;
    const observed = rootObserver?.read();
    if (observed?.kind === "terminated") return true;
    const result = observed?.kind === "selected" ? observed.result : null;
    if (!result) return false;
    finish({ code: waitStatus(result) }, false, result.kind === "signaled" ? result.code : undefined);
    return true;
  }
  function watchOutcome(): void {
    if (!rootOutcome || finished) return;
    outcomeTimer = setTimeout(() => {
      outcomeTimer = null;
      const observed = rootObserver!.read();
      if (observed.kind === "terminated") return;
      const result = observed.kind === "selected" ? observed.result : null;
      // A guest can catch a default-signal unwind and keep running. Its already selected fatal
      // outcome is authority to revoke, not an acknowledgement that filesystem locks are free.
      if (result?.kind === "signaled") finish({ code: waitStatus(result) }, false, result.code);
      else watchOutcome();
    }, 4);
  }
  function kill(requestedSignal?: 2 | 9 | 15): void {
    if (finished) return;
    const signal = requestedSignal ?? (interrupted ? 9 : 2);
    interrupted = true;
    if (!prepared && options.runtimeProcess) { pendingKills.push(signal); return; }
    if (!prepared) { finish({ code: 128 + signal }, false, signal); return; }
    // The broker synchronously publishes every job member before any teardown callback. Root
    // HANDLE/IGNORE stays alive; DEFAULT selects its typed outcome without guest cooperation.
    void subprocess?.killJob(rootJob, signal).catch(error => console.error("bun-wasm: job signal failed", error));
    const observed = rootObserver!.read();
    const result = observed.kind === "selected" ? observed.result : null;
    if (result) finish({ code: waitStatus(result) }, false, result.kind === "signaled" ? result.code : undefined);
  }
  return { done, kill };
}

async function selectRootCommandModule(
  adapter: RunOptions["adapter"],
  args: readonly string[],
  bunOptions: string | undefined,
  loadTools: () => Promise<WebAssembly.Module>,
  loadPm: () => Promise<WebAssembly.Module>,
): Promise<WebAssembly.Module | undefined> {
  if (adapter === "preview1") return undefined;
  if (isToolCommand(args, "bun", bunOptions)) return loadTools();
  if (isPmCommand(args, "bun", bunOptions)) return loadPm();
  return undefined;
}
