import { pairedEngineKinds } from "../../src/engine-kind.ts";
// Bun's composition over the page runtime's process service. The service owns admission,
// supervision, descriptors, signals and worker lifetimes; this adds Bun's engine programs, the
// run that roots a process tree. Executable resolution belongs to the guest and its PATH.
import type { ProcessExit, SharedControlGrant } from "waffle/adapter/host";
import { checkedSignal } from "waffle/adapter/host";
import type { SignalTransport } from "waffle/adapter/host";
import type { ProcessService, MemoryDeclaration } from "waffle";
import type { RuntimeSupervisor } from "waffle/adapter/host";
import type { RootMemoryGroupMember } from "waffle/adapter/host";
import type { SharedLinkPlan } from "waffle/adapter/host";
import type { ProcessRuntime } from "../../src/process-runtime.js";
import type { WorkerProcessMessage, WorkerProcessTransport } from "waffle/adapter/host";
import type { FilesystemIdentity } from "waffle/adapter/host";
import { bunLauncher, preview1Launcher, siblingWorkerUrl, type Preview1LauncherOptions } from "./bun-launcher.js";
import type { BunNetworkOptions } from "./net/helper.js";
import type { Engine } from "./bun-executor.js";
import { packageService, preparePackageContinuation } from "../../src/package-continuation-installation.js";

type CompiledExecutable = WebAssembly.Module | (() => Promise<WebAssembly.Module>);
export type ExecutableRegistration =
  | { module: CompiledExecutable; adapter: "bun"; engine?: Engine }
  | { module: CompiledExecutable; adapter: "preview1"; cooperative: true }
  | { bytes: Uint8Array | (() => Uint8Array | Promise<Uint8Array>); adapter: "preview1"; cooperative?: false };

export interface SubprocessBrokerOptions {
  network?: BunNetworkOptions;
  preview1?: Preview1LauncherOptions;
  loadTools?(): Promise<WebAssembly.Module>;
  loadPm?(): Promise<WebAssembly.Module>;
  output?(fd: 1 | 2, data: Uint8Array): void;
  rootFilesystem?: FilesystemIdentity;
  rootAcknowledged?(): boolean;
  stopRoot?(): void | Promise<void>;
}

/** One run's view of the page's process service: its root process and the names it spawns. */
export class SubprocessBroker {
  private disposed = false;
  private service?: ProcessService;
  private root?: SignalTransport & { pid: number; job: number };
  private releaseRootLease?: () => void;
  private rootGroup?: RootMemoryGroupMember;
  constructor(workerUrl: string, private runtime: ProcessRuntime, private options: SubprocessBrokerOptions = {}) {
    installBunAdapters(runtime, workerUrl, options.loadTools, options.network, options.preview1, options.loadPm);
  }

  register(name: string, entry: ExecutableRegistration): void {
    if (entry.adapter === "preview1" && !("bytes" in entry) && entry.cooperative !== true) throw new TypeError("Third-party preview1 programs require source bytes or an explicit cooperative assertion");
    const adapter = entry.adapter === "bun" ? `bun:${entry.engine ?? "browser"}` : "preview1";
    if (!name.startsWith("/")) throw new TypeError("Executable registration needs an absolute path");
    const previous = programFiles.get(this.runtime) ?? Promise.resolve();
    const created = previous.then(async () => {
      const existing = await this.runtime.filesystem.lookup(name);
      if (existing) {
        if (existing.kind !== "file") throw new TypeError(`Executable path is a directory: ${name}`);
        return;
      }
      await this.runtime.filesystem.mkdirp(name.slice(0, name.lastIndexOf("/")) || "/");
      await this.runtime.filesystem.writeFile(name, new Uint8Array());
    });
    programFiles.set(this.runtime, created);
    // Registration is synchronous; preparation reports file creation errors to the run.
    void created.catch(() => {});
    this.runtime.registerProgram(name, "bytes" in entry ? { adapter, source: entry.bytes }
      : { adapter, module: entry.module, cooperative: true });
  }
  private async processService(): Promise<ProcessService> {
    await programFiles.get(this.runtime);
    return this.service ??= await this.runtime.processes();
  }
  ready(): Promise<RuntimeSupervisor> { return this.processService().then(service => service.ready()); }
  /** A single-use root worker from the page's service; the run owns its termination. */
  async takeWorker(workerUrl: string): Promise<Worker> { return (await this.runtime.processes()).takeWorker(workerUrl); }
  /** Resolves when `pid` has confirmed its exit, as its parent would observe it. */
  async wait(pid: number): Promise<ProcessExit> {
    const supervisor = await this.ready();
    return supervisor.waitForExit(supervisor.get(pid)?.parentPid ?? this.root?.pid ?? 1, pid);
  }

  /** Roots this run's process tree at a worker the page started with `transport`. */
  async adoptRuntimeRoot(transport: WorkerProcessTransport, memory: readonly MemoryDeclaration[] | "group", cancelled?: () => boolean): Promise<SharedControlGrant | undefined> {
    if (this.disposed) throw new Error("Process broker is disposed");
    const { workerProcessState } = await import("./lazy-worker-process.js");
    const state = workerProcessState(transport);
    this.root = { pid: state.pid, job: state.job, ...state.signals };
    const service = await this.processService();
    if (this.disposed) throw new Error("Process broker is disposed");
    // Marker preparation may outlive a worker error and its already-confirmed run.
    if (cancelled?.()) return;
    await service.adoptRuntimeRoot(transport, {
      memory,
      filesystem: this.options.rootFilesystem, acknowledged: this.options.rootAcknowledged,
      output: this.options.output, stop: this.options.stopRoot, retired: () => this.releaseRoot(),
    });
    this.releaseRootLease = service.retainRoot(state.pid);
    return service.rootControlGrant(state.pid);
  }
  rootControlAllocated(buffer: SharedArrayBuffer): void {
    if (this.root && !this.runtime.disposed) this.service?.rootControlAllocated(this.root.pid, buffer);
  }
  /** Admits the adopted root as the first member of a new memory group. */
  admitRootGroup(program: { readonly module: WebAssembly.Module; readonly linkPlan: SharedLinkPlan }): RootMemoryGroupMember {
    if (!this.root || !this.service) throw new Error("Memory group admission needs an adopted root");
    this.rootGroup = this.service.admitRootMemoryGroup(this.root.pid, program);
    return this.rootGroup;
  }
  /** Capture once for the actual native stop, before invoking it or awaiting its completion. */
  captureRootStop(): { terminating(): void; stopped(): void } {
    const group = this.rootGroup, root = this.root, service = this.service;
    const release = this.releaseRootLease;
    return {
      terminating: () => group?.terminating(),
      stopped: () => {
        // The receipt owns this admission even if the broker later admits the same PID again.
        if (group) group.stopped();
        else if (root && root === this.root && this.rootGroup === group && !this.runtime.disposed) service?.rootStopped(root.pid);
        if (this.rootGroup === group) this.rootGroup = undefined;
        if (this.releaseRootLease === release) this.releaseRootLease = undefined;
        release?.();
      },
    };
  }
  rootStopped(): void { this.captureRootStop().stopped(); }
  private releaseRoot(): void {
    const release = this.releaseRootLease;
    this.releaseRootLease = undefined;
    release?.();
  }
  async runtimeMessage(message: WorkerProcessMessage, senderPid: number): Promise<void> {
    return (await this.processService()).runtimeMessage(message, senderPid);
  }
  rejectRuntimeMessage(message: WorkerProcessMessage, senderPid = this.root?.pid): void {
    void this.processService().then(service => service.rejectRuntimeMessage(message, senderPid)).catch(error => this.report(error));
  }
  revokeRuntimeProcess(pid: number): void { this.service?.revokeRuntimeProcess(pid); }

  /**
   * Signals one process or a whole job. Once the service is active the call enters it
   * synchronously, so every member's outcome is published before any teardown callback runs.
   */
  kill(pid: number, signal: number): Promise<void> {
    const sig = checkedSignal(signal);
    return this.service ? this.service.kill(pid, sig) : this.processService().then(service => service.kill(pid, sig));
  }
  killJob(job: number, signal: number): Promise<void> {
    const sig = checkedSignal(signal);
    return this.service ? this.service.killJob(job, sig) : this.processService().then(service => service.killJob(job, sig));
  }
  /** A run exits only its root; it never owns shared service teardown. */
  rootExit(code: number): void | Promise<void> {
    if (!this.root) return;
    const pid = this.root.pid;
    this.revokeRuntimeProcess(pid);
    return this.service?.rootExit(pid, code);
  }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (!this.options.stopRoot) this.releaseRoot();
  }
  private report(error: unknown): void { console.error("bun-wasm: process controller failed", error); }
}

const programFiles = new WeakMap<ProcessRuntime, Promise<void>>();
const installedAdapters = new WeakSet<ProcessRuntime>();
/** Immutable engine-qualified registrations; concurrent runs never replace a global engine alias. */
export function installBunAdapters(runtime: ProcessRuntime, workerUrl: string, loadTools?: () => Promise<WebAssembly.Module>, network?: BunNetworkOptions, preview1?: Preview1LauncherOptions, loadPm?: () => Promise<WebAssembly.Module>): void {
  if (installedAdapters.has(runtime)) return;
  const packages = packageService(runtime);
  const removals: Array<() => void> = [];
  const rollback = () => {
    for (const remove of removals.reverse()) remove();
    packages.rollback();
    installedAdapters.delete(runtime);
    programFiles.delete(runtime);
  };
  try {
    removals.push(runtime.registerAdapter("preview1", preview1Launcher({ workerUrl, runtime, network, preview1 })));
    const notificationWorkerUrl = siblingWorkerUrl(workerUrl, "notification-worker.js");
    const engines: readonly Engine[] = pairedEngineKinds;
    for (const engine of engines.concat(["browser"])) removals.push(runtime.registerAdapter(`bun:${engine}`, bunLauncher(engine, { workerUrl, notificationWorkerUrl, loadTools, loadPm, runtime, network })));
    const prepared = (programFiles.get(runtime) ?? Promise.resolve()).then(() => preparePackageContinuation(runtime));
    programFiles.set(runtime, prepared.then(() => { packages.commit(); }, error => { rollback(); throw error; }));
    void programFiles.get(runtime)!.catch(() => {});
    installedAdapters.add(runtime);
  } catch (error) { rollback(); throw error; }
}
