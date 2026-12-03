import { fixtureModule } from "./process-module-fixture.ts";
import { expect, spyOn, test } from "bun:test";
import { createRuntime } from "waffle";
import { FilesystemSection } from "waffle/adapter/host";
import { createWorkerProcessTransport } from "waffle/adapter/host";
import { DescriptorTable } from "waffle/adapter/worker";
import { WorkerProcessClient } from "waffle/adapter/worker";
import { workerProcessState, type WorkerProcessMessage } from "waffle/adapter/host";
import { startRun } from "../src/runner";
import type { RunRequest, WorkerMessage } from "../src/bun-executor";
import { answerNotificationRelayDrop, isNotificationBridgeRequest } from "./notification-worker-fixture";

/** Waits for `check`; the cap only stops a hang, since the real kernel worker starts in its own time. */
async function until(check: () => boolean): Promise<void> {
  const deadline = performance.now() + 10_000;
  while (performance.now() < deadline) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 1)); }
  throw new Error("worker startup did not complete");
}

/**
 * A Worker constructor whose filesystem worker is Waffle's real kernel worker and whose other
 * workers are `fake()`. `track` receives the kernel worker's terminate and returns its replacement.
 */
function routeFilesystemWorker(NativeWorker: typeof Worker, fake: () => object, track: (terminate: () => void) => () => void): typeof Worker {
  return function (url: string | URL, options?: WorkerOptions) {
    if (!String(url).includes("fs-worker")) return fake();
    const worker = new NativeWorker(new URL(import.meta.resolve("waffle/workers/fs")), options);
    worker.terminate = track(worker.terminate.bind(worker));
    return worker;
  } as unknown as typeof Worker;
}

const pidOf = (request?: RunRequest) => request?.runtimeProcess && workerProcessState(request.runtimeProcess).pid;

for (const alreadyFinishing of [false, true]) test(`page disposal fences two roots plus an independent child (root already finishing: ${alreadyFinishing})`, async () => {
  const previousWorker = globalThis.Worker;
  const previousLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
  const previousIsolation = Object.getOwnPropertyDescriptor(globalThis, "crossOriginIsolated");
  type Tracked = { readonly filesystem: boolean; readonly request?: RunRequest; terminated: number; onmessage?: FakeWorker["onmessage"] };
  const workers: Tracked[] = [], events: string[] = [], ports: MessagePort[] = [];
  class FakeWorker {
    onmessage: ((event: MessageEvent<WorkerMessage>) => void) | null = null;
    request?: RunRequest;
    terminated = 0;
    readonly filesystem = false;
    constructor() { workers.push(this); }
    addEventListener() {}
    postMessage(message: RunRequest) {
      if (answerNotificationRelayDrop(this, message)) return;
      if (isNotificationBridgeRequest(message)) { ports.push(message.port); return; }
      this.request = message;
    }
    terminate() { this.terminated++; events.push("process:stop"); }
  }
  globalThis.Worker = routeFilesystemWorker(previousWorker, () => new FakeWorker(), terminate => {
    const tracked = { filesystem: true, terminated: 0 };
    workers.push(tracked);
    return () => { tracked.terminated++; events.push("filesystem:stop"); terminate(); };
  });
  Object.defineProperty(globalThis, "location", { configurable: true, value: new URL("https://example.test/") });
  Object.defineProperty(globalThis, "crossOriginIsolated", { configurable: true, value: true });
  const runtime = createRuntime({ filesystem: { storage: "memory" }, workers: { fs: "https://example.test/fs-worker.js" } });
  const descriptors = new DescriptorTable();
  let section: FilesystemSection | undefined;
  let entered = false;
  const diagnostics = spyOn(console, "error").mockImplementation(() => {});
  try {
    const module = fixtureModule(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
    const hooks = { stdout() {}, stderr() {} };
    const first = startRun({ runtime, engine: "browser", module, args: [], env: {}, moduleScope: false }, hooks);
    const second = startRun({ runtime, engine: "quickjs", module, args: [], env: {}, moduleScope: false }, hooks);
    await until(() => workers.filter(worker => worker.request).length === 2);
    const root = workers.find(worker => worker.request?.engine === "browser")!;
    const transport = root.request!.runtimeProcess!;
    const client = new WorkerProcessClient({ transport, descriptors,
      codec: { export() { throw new Error("unexpected export"); }, import() { throw new Error("unexpected import"); }, discard() {} },
      postMessage: (message: WorkerProcessMessage) => root.onmessage!({ data: message } as MessageEvent<WorkerMessage>),
      prepareSpawn: () => ({ data: { filesystem: runtime.filesystem.createIdentity(), pipeRegistry: (transport.data as { pipeRegistry: unknown }).pipeRegistry } }),
    });
    const childPid = client.spawn(client.pid, { executable: "/bin/bun", argv: ["bun"], cwd: "/", env: {}, job: -1, fds: [] });
    await until(() => workers.some(worker => pidOf(worker.request) === childPid));
    section = new FilesystemSection(root.request!.filesystem);
    section.enter(); entered = true;
    if (alreadyFinishing) first.kill(15);
    // No drain between the finishing root and owner disposal.
    const disposal = runtime.dispose();
    expect(runtime.disposed).toBe(true);
    await Promise.resolve();
    // Idle pool workers never ran a process and may stop at once; process workers wait for the fence.
    expect(workers.filter(worker => !worker.filesystem && worker.request).every(worker => worker.terminated === 0)).toBe(true);
    expect(events).not.toContain("filesystem:stop");
    section.exit(); entered = false;
    await disposal;
    expect(await first.done).toEqual({ code: alreadyFinishing ? 143 : 137 });
    expect(await second.done).toEqual({ code: 137 });
    expect(workers.every(worker => worker.terminated === 1)).toBe(true);
    expect(events.at(-1)).toBe("filesystem:stop");
    expect(diagnostics.mock.calls.map(call => call.map(value => value instanceof Error ? value.stack : value))).toEqual([]);
  } finally {
    diagnostics.mockRestore();
    if (entered) section!.exit();
    descriptors.dispose();
    await runtime.dispose();
    for (const worker of workers) worker.request?.filesystem.port.close();
    for (const port of ports) port.close();
    globalThis.Worker = previousWorker;
    if (previousLocation) Object.defineProperty(globalThis, "location", previousLocation); else Reflect.deleteProperty(globalThis, "location");
    if (previousIsolation) Object.defineProperty(globalThis, "crossOriginIsolated", previousIsolation); else Reflect.deleteProperty(globalThis, "crossOriginIsolated");
  }
});

for (const generic of [false, true]) test(`same-task page disposal owns an unadmitted root worker (generic: ${generic})`, async () => {
  const previousWorker = globalThis.Worker;
  const previousLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
  const previousIsolation = Object.getOwnPropertyDescriptor(globalThis, "crossOriginIsolated");
  const ports: MessagePort[] = [], workers: { filesystem: boolean; starts: number; stops: number }[] = [];
  class FakeWorker {
    state = { filesystem: false, starts: 0, stops: 0 };
    onmessage: ((event: MessageEvent) => void) | null = null;
    constructor() { workers.push(this.state); }
    addEventListener() {}
    postMessage(message: { filesystem?: { port: MessagePort } }) {
      this.state.starts++;
      if (message.filesystem) ports.push(message.filesystem.port);
    }
    terminate() { this.state.stops++; }
  }
  globalThis.Worker = routeFilesystemWorker(previousWorker, () => new FakeWorker(), terminate => {
    const state = { filesystem: true, starts: 0, stops: 0 };
    workers.push(state);
    return () => { state.stops++; terminate(); };
  });
  Object.defineProperty(globalThis, "location", { configurable: true, value: new URL("https://example.test/") });
  Object.defineProperty(globalThis, "crossOriginIsolated", { configurable: true, value: true });
  const runtime = createRuntime({ filesystem: { storage: "memory" }, workers: { fs: "https://example.test/fs-worker.js" } });
  const diagnostics = spyOn(console, "error").mockImplementation(() => {});
  let section: FilesystemSection | undefined, held = false, disposal: Promise<void> | undefined;
  try {
    const transport = generic ? createWorkerProcessTransport({ pid: runtime.identities.pid(), job: runtime.identities.job(), identity: runtime.identities.buffer }) : undefined;
    if (transport) {
      const filesystem = runtime.filesystem.createIdentity();
      transport.data = { filesystem };
      section = new FilesystemSection(filesystem); section.enter(); held = true;
    }
    const module = fixtureModule(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
    const run = startRun({ runtime, engine: "quickjs", module, args: [], env: {}, moduleScope: false, runtimeProcess: transport }, { stdout() {}, stderr() {} });
    // No preparation/microtask drain between starting the run and page disposal.
    disposal = runtime.dispose();
    await new Promise(resolve => setTimeout(resolve, 0));
    if (held) {
      expect(workers.filter(worker => worker.filesystem).every(worker => worker.stops === 0)).toBe(true);
      section!.exit(); held = false;
    }
    await disposal;
    // Disposal before preparation means the run never takes a root worker from the pool.
    expect(workers.filter(worker => !worker.filesystem)).toHaveLength(0);
    expect(workers.every(worker => worker.stops === 1)).toBe(true);
    expect(workers.every(worker => worker.starts === 0)).toBe(true);
    expect(await run.done).toEqual({ code: 137 });
    expect(diagnostics.mock.calls.map(call => call.map(value => value instanceof Error ? value.stack : value))).toEqual([]);
  } finally {
    if (held) section!.exit();
    await (disposal ?? runtime.dispose());
    diagnostics.mockRestore();
    for (const port of ports) port.close();
    globalThis.Worker = previousWorker;
    if (previousLocation) Object.defineProperty(globalThis, "location", previousLocation); else Reflect.deleteProperty(globalThis, "location");
    if (previousIsolation) Object.defineProperty(globalThis, "crossOriginIsolated", previousIsolation); else Reflect.deleteProperty(globalThis, "crossOriginIsolated");
  }
});
