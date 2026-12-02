import { beginMemorySnapshot, endMemorySnapshot, memoryCommandId, recordMemorySnapshot, registerMemoryProcess, observeMemoryOutcome, recordLaunchFailure } from "./memory-telemetry.js";
import { errorFact, launchFailureFact, type LaunchFailureFact } from "./launch-failure.js";
import { programMetadata } from "../../src/assets.js";
import { isSharedGroupCore } from "../../src/engine-kind.ts";
import { bunEnvironment } from "../../src/executable-paths.js";
// Page-side launchers: one Waffle worker per Bun or preview1 process. The service owns admission,
// descriptors, signals and filesystem fences; these only describe the worker to start.
import type { GuestLauncher } from "waffle/programs";
import type { RuntimeNetworkHelper } from "waffle";
import type { Preview1SocketBinding } from "waffle/adapter/host";
import type { ProcessRuntime } from "../../src/process-runtime.js";
import { normalize } from "waffle/adapter/worker";
import type { Engine, RunRequest } from "./bun-executor.js";
import { pageFacts } from "./engine-stack-budget.js";
import type { BunNetworkOptions } from "./net/helper.js";
import { runtimeRelay } from "./net/relay.js";
import { readOutcome } from "waffle/adapter/host";
import { isPmCommand, isToolCommand } from "./tool-command.js";
import { installLookupServer } from "./net/lookup.js";
import { runtimeSharedObjectRoute, type SharedObjectRoute } from "./shared-objects/runtime.js";
import { entryAssetName } from "./entry-assets.js";
import { PAGE_INSTALL_ENV } from "./install-cache.js";

export interface Preview1LauncherOptions {
  readonly sockets?: readonly Preview1SocketBinding[];
}

export interface BunLauncherOptions {
  /** The module worker URL that runs createBunExecutor (worker.ts). */
  workerUrl: string;
  /**
   * The module worker URL running waffle/workers/notification. Each Bun process gets one
   * helper, so its network poll also wakes on filesystem commits for fs.watch.
   */
  notificationWorkerUrl: string;
  runtime: ProcessRuntime;
  network?: BunNetworkOptions;
  preview1?: Preview1LauncherOptions;
  /** Optional tools artifact supplied by the embedding application, loaded only for lint/fmt. */
  loadTools?(): Promise<WebAssembly.Module>;
  /** Optional package-manager artifact supplied by the embedding application, loaded on first PM command. */
  loadPm?(): Promise<WebAssembly.Module>;
}

/** Where a worker URL is resolved from: the page, as `new Worker(url)` does. */
function base(): string {
  return globalThis.location?.href ?? import.meta.url;
}

/** A worker bundled beside the Bun worker in the same output directory. */
export function siblingWorkerUrl(workerUrl: string, name: string): string {
  return new URL(`./${entryAssetName(name)}`, new URL(workerUrl, base())).href;
}

function sharedGroupLaunch(module: WebAssembly.Module, worker: unknown): "new" | "inherit" | undefined {
  if (!isSharedGroupCore(module)) return undefined;
  return worker ? "inherit" : "new";
}

export function bunLauncher(engine: Engine, options: BunLauncherOptions): GuestLauncher {
  return (context, service) => launchBunProcess(engine, options, context, service);
}
let launchAttempt = 0;

async function launchBunProcess(engine: Engine, options: BunLauncherOptions, context: Parameters<GuestLauncher>[0], service: Parameters<GuestLauncher>[1]) {
  const memoryTelemetryId = crypto.randomUUID();
  registerMemoryProcess(engine, memoryTelemetryId, options.runtime, context, service);
  let revoked = false;
  let helper: RuntimeNetworkHelper | undefined;
  let relay: Awaited<ReturnType<typeof runtimeRelay>>;
  let socketRoot: Awaited<ReturnType<ProcessRuntime["filesystem"]["directoryHandle"]>> | undefined;
  let lookupChannel: BroadcastChannel | undefined;
  let disposeLookup: (() => void) | undefined;
  let released = false;
  let sharedRoute: SharedObjectRoute | undefined;
  let releaseHelper: ((owned: RuntimeNetworkHelper) => void) | undefined;
  const releaseNetwork = () => {
    const owned = helper;
    helper = undefined;
    if (!owned) return;
    if (releaseHelper) releaseHelper(owned);
    else owned.dispose();
  };
  const unregister = context.registerRevocation(() => {
    revoked = true;
    observeMemoryOutcome(memoryTelemetryId, () => readOutcome(context.outcome));
    sharedRoute?.close();
    // A killed process frees its ports when the kill is decided, as a native kernel does. Its
    // Worker can outlive that by far (WebKit cannot terminate one parked in a Wasm wait), and a
    // replacement server on the same port must not wait for it. An ordinary exit keeps its
    // session until physical cleanup, so responses it already wrote still drain.
    if (readOutcome(context.outcome)?.kind === "signaled") releaseNetwork();
  });
  const active = () => !released && !revoked && !options.runtime.disposed && !readOutcome(context.outcome);
  const cleanup = () => {
    if (released) return;
    released = true;
    endMemorySnapshot(memoryTelemetryId, () => readOutcome(context.outcome));
    unregister();
    const failures: unknown[] = [];
    try { releaseNetwork(); }
    catch (error) { failures.push(error); }
    try { socketRoot?.release(); }
    catch (error) { failures.push(error); }
    socketRoot = undefined;
    sharedRoute?.close();
    disposeLookup?.();
    lookupChannel = undefined;
    if (failures.length === 1) throw failures[0];
    if (failures.length) throw new AggregateError(failures, "Bun launch cleanup failed");
  };
  const onMessage = (message: unknown) => {
    if (recordMemorySnapshot(message, memoryTelemetryId)) return;
    try {
      if (!active()) sharedRoute?.close();
      if (sharedRoute?.accept(message)) return;
      if (active()) dispatch?.(message);
    } catch (error) { sharedRoute?.close(); if (active()) context.fail(error); }
  };
  let dispatch: ((message: unknown) => void) | undefined;
  let memoryGroup: "new" | "inherit" | undefined;
  let attempt: number | undefined;
  try {
    if (!active()) throw new Error("Bun process launch was revoked");
    let module = context.module;
    const commandArgs = context.request.argv.slice(1);
    const executable = context.request.argv[0];
    const bunOptions = context.request.env.BUN_OPTIONS;
    if (options.loadTools && isToolCommand(commandArgs, executable, bunOptions)) {
      module = await options.loadTools();
    } else if (options.loadPm && isPmCommand(commandArgs, executable, bunOptions)) {
      module = await options.loadPm();
    }
    if (!active()) throw new Error("Bun process launch was revoked");
    const [{ createRing }, { createBunNetworkHelper, dispatchBunNetwork, disposeBunNetworkHelper }, network] = await Promise.all([
      import("./net/ring.js"), import("./net/helper.js"), options.runtime.network(),
    ]);
    releaseHelper = disposeBunNetworkHelper;
    if (!active()) throw new Error("Bun process launch was revoked");
    const ring = createRing();
    socketRoot = await options.runtime.filesystem.directoryHandle("/");
    if (!active()) throw new Error("Bun process launch was revoked");
    const pathScope = service.networkPathScope(context, socketRoot.handle);
    relay = await runtimeRelay(options.runtime, options.network?.relay);
    if (!active()) throw new Error("Bun process launch was revoked");
    helper = createBunNetworkHelper(network, ring, { ...options.network, connect: options.network?.connect ?? relay?.connect, pathScope });
    options.network?.started?.(helper, { argv: context.request.argv, env: context.request.env, pid: context.pid, job: context.job });
    if (engine === "browser" && typeof BroadcastChannel === "function") {
      lookupChannel = new BroadcastChannel(`bun-wasm-dns-${crypto.randomUUID()}`);
      disposeLookup = installLookupServer(lookupChannel, network);
    }
    if (!active()) throw new Error("Bun process launch was revoked");
    const session = helper;
    dispatch = message => dispatchBunNetwork(session, message);
    if (engine === "browser") sharedRoute = runtimeSharedObjectRoute(options.runtime);
    const memoryTelemetry = beginMemorySnapshot(engine, memoryTelemetryId, memoryCommandId(options.runtime, context.job), module);
    attempt = ++launchAttempt;
    return service.launchWorker<RunRequest>(context, {
      worker: options.workerUrl,
      notificationWorker: options.notificationWorkerUrl,
      // A group core has no other way to link. A guest thread joins its parent's group; every
      // other process starts its own, as on the native host. Only the typed spawn request decides.
      memoryGroup: memoryGroup = sharedGroupLaunch(module, context.request.worker),
      request: {
        engine, memoryTelemetry, adapter: "bun", module, ...programMetadata(module), interruptible: context.interruptible,
        args: context.request.argv,
        env: {
          ...bunEnvironment(context.request.env),
          ...(options.network?.rewritePackageUrl ? PAGE_INSTALL_ENV : undefined),
          PWD: context.request.cwd,
          BUNWASM_EXEC_PATH: normalize(context.request.executable, context.request.cwd),
        },
        stackHost: pageFacts(),
        trace: false, net: ring, lookupChannel: lookupChannel?.name,
        sharedObjects: sharedRoute ? { owner: sharedRoute.owner } : undefined,
      },
      cleanup,
      onMessage,
    });
  } catch (error) {
    const failure = attempt === undefined ? undefined : observeLaunchFailure(error, context, service, options.runtime, memoryTelemetryId, memoryGroup ?? null, attempt);
    try { await cleanup(); }
    catch (cleanupError) {
      observeCleanupFailure(memoryTelemetryId, failure, cleanupError);
      throw cleanupError;
    }
    throw error;
  }
}

function observeLaunchFailure(error: unknown, context: Parameters<GuestLauncher>[0], service: Parameters<GuestLauncher>[1], runtime: ProcessRuntime, id: string, memoryGroup: "new" | "inherit" | null, attempt: number): LaunchFailureFact | undefined {
  try {
    const failure = launchFailureFact(error, context, service, runtime, memoryGroup, attempt);
    recordLaunchFailure(id, failure);
    return failure;
  } catch { /* Diagnostics must not change launch failure or cleanup. */ }
}
function observeCleanupFailure(id: string, failure: LaunchFailureFact | undefined, error: unknown): void {
  if (!failure) return;
  try { recordLaunchFailure(id, { ...failure, cleanupError: errorFact(error) }); }
  catch { /* Keep the original cleanup error and failure semantics. */ }
}

/** Launches a third-party preview1 program, with no Bun slots, in the sibling preview1 worker. */
export function preview1Launcher(options: Pick<BunLauncherOptions, "workerUrl" | "network" | "preview1"> & { runtime?: ProcessRuntime }): GuestLauncher {
  return (context, service) => launchPreview1(options, context, service);
}

async function launchPreview1(
  options: Pick<BunLauncherOptions, "workerUrl" | "network" | "preview1"> & { runtime?: ProcessRuntime },
  context: Parameters<GuestLauncher>[0],
  service: Parameters<GuestLauncher>[1],
) {
  const request = preview1Request(context);
  const sockets = options.preview1?.sockets ?? [];
  if (!sockets.length) return launchPreview1Worker(options.workerUrl, context, service, request);
  if (!options.runtime) throw new TypeError("Preview1 sockets require a runtime");
  const relay = await runtimeRelay(options.runtime, options.network?.relay);
  const owner = await createPreview1Network(options.runtime, sockets, options.network?.connect ?? relay?.connect);
  return launchOwnedPreview1(options.workerUrl, context, service, request, owner);
}

function preview1Request(context: Parameters<GuestLauncher>[0]) {
  return {
    module: context.module,
    args: context.request.argv,
    env: { ...context.request.env, PWD: context.request.cwd },
    interruptible: context.interruptible,
  };
}

function launchPreview1Worker(
  workerUrl: string,
  context: Parameters<GuestLauncher>[0],
  service: Parameters<GuestLauncher>[1],
  request: ReturnType<typeof preview1Request>,
) {
  return service.launchWorker(context, {
    worker: siblingWorkerUrl(workerUrl, "preview1-worker.js"),
    request,
  });
}

async function createPreview1Network(
  runtime: ProcessRuntime,
  sockets: readonly Preview1SocketBinding[],
  connect: BunNetworkOptions["connect"],
) {
  const { createPreview1Network: createNetwork } = await import("./lazy-preview1-network.js");
  return createNetwork(runtime, { sockets, connect });
}

function launchOwnedPreview1(
  workerUrl: string,
  context: Parameters<GuestLauncher>[0],
  service: Parameters<GuestLauncher>[1],
  request: ReturnType<typeof preview1Request>,
  owner: Awaited<ReturnType<typeof createPreview1Network>>,
) {
  if (!owner) return launchPreview1Worker(workerUrl, context, service, request);
  try {
    return service.launchWorker(context, {
      worker: siblingWorkerUrl(workerUrl, "preview1-worker.js"),
      network: owner,
      request,
    });
  } catch (error) {
    owner.dispose();
    throw error;
  }
}
