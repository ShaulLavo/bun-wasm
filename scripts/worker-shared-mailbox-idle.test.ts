import assert from "node:assert/strict";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { Worker, MessagePort } from "node:worker_threads";
import { once } from "node:events";
import { bunLauncher } from "../web/src/bun-launcher";
import { installRuntimeSharedObjects } from "../web/src/shared-objects/runtime";
import { processRuntimeFixture } from "../web/tests/process-runtime-fixture";
import { sourcePorts } from "./fixtures/shared-objects/source-runtime";
import { outcomeWord } from "waffle/proc/outcome";
import type { RuntimeProcessContext, ProcessService } from "waffle";
import type { RunRequest } from "../web/src/bun-executor";

const exact = readFileSync(new URL("./fixtures/shared-objects/esbuild-run-call-sync.txt", import.meta.url), "utf8");
interface Launch { request: RunRequest; onMessage(message: unknown): void; cleanup(): void; }
test("launcher-selected host wakes idle source receiver for cached esbuild synchronous call without polling", async () => {
const runtime = processRuntimeFixture({}), launches: Launch[] = [], workers: Worker[] = [], nativePorts: MessagePort[] = [];
let installation: ReturnType<typeof installRuntimeSharedObjects> | undefined;
const events: Record<string, unknown>[] = [];
const waiters = new Map<string, (value: Record<string, unknown>) => void>();
const seen = new Map<string, Record<string, unknown>>();
const failed = Promise.withResolvers<never>();
function wait(kind: string) {
  const prior = seen.get(kind);
  if (prior) return Promise.resolve(prior);
  return Promise.race([new Promise<Record<string, unknown>>(resolve => waiters.set(kind, resolve)), failed.promise]);
}
async function launch() {
  let result: Launch | undefined;
  const context = { identity: { pid: launches.length + 1, parentPid: 0, host: null }, outcome: outcomeWord(),
    registerRevocation() { return () => {}; }, fail(error: unknown) { failed.reject(error); },
    module: new WebAssembly.Module(new Uint8Array([0,97,115,109,1,0,0,0])), interruptible: false,
    request: { executable: "/bin/bun", argv: ["bun", "-e", "0"], env: {}, cwd: "/work" },
  } as unknown as RuntimeProcessContext;
  const service = { launchWorker(_context: unknown, options: Launch) { result = options; return { terminate() {} }; } } as unknown as ProcessService;
  await bunLauncher("browser", { runtime, workerUrl: "./worker.js" })(context, service);
  assert(result); launches.push(result); return result;
}
function inactive(launched: Launch) {
  assert.equal(launched.request.sharedObjects, undefined);
  const source = sourcePorts(), channel = new source.MessageChannel();
  let observed: unknown;
  const worker = { postMessage(value: unknown) {
    assert(value && typeof value === "object" && "sharedBuffer" in value && value.sharedBuffer instanceof SharedArrayBuffer);
    observed = { path: "$.data.sharedBuffer", brand: Object.prototype.toString.call(value.sharedBuffer), bytes: value.sharedBuffer.byteLength };
    channel.port1.postMessage(value);
  } };
  const call = runInNewContext(`${exact}; runCallSync;`, { nextID: 0, SharedArrayBuffer, Int32Array, Atomics, worker });
  try {
    assert.throws(() => call("transform", ["cached-sync-boundary"]), { name: "DataCloneError", message: "The object cannot be cloned" });
    assert.equal(source.receiveMessageOnPort(channel.port2), undefined);
    console.log(JSON.stringify({ inactiveLaunch: "DataCloneError before Atomics.wait", observed }));
  } finally { channel.port1.close(); channel.port2.close(); }
}
function start(role: "receiver" | "sender", launched: Launch) {
  const owner = launched.request.sharedObjects?.owner; assert(owner);
  const worker = new Worker(new URL("./fixtures/shared-objects/mailbox-idle-worker.ts", import.meta.url), { workerData: { role, owner, exact } });
  workers.push(worker);
  worker.on("error", failed.reject);
  worker.on("message", (value: Record<string, unknown>) => {
    if (value.type === "bun-shared-connect") { assert(value.port instanceof MessagePort); nativePorts.push(value.port); launched.onMessage(value); return; }
    const key = `${role}:${value.kind}`; seen.set(key, value); events.push({ role, ...value });
    waiters.get(key)?.(value);
  });
  return worker;
}
try {
  inactive(await launch());
  installation = installRuntimeSharedObjects(runtime);
  const receiverLaunch = await launch(), senderLaunch = await launch();
  const receiver = start("receiver", receiverLaunch), sender = start("sender", senderLaunch);
  const initial = await wait("sender:initial"); receiver.postMessage({ kind: "restore", graph: initial.graph });
  await wait("receiver:restored");
  receiver.postMessage({ kind: "arm" });
  const armed = await wait("receiver:armed");
  assert(armed.mailbox instanceof SharedArrayBuffer);
  assert.deepEqual(armed.routes, { outbound: 0, terminals: 0, enabled: true });
  const header = new Int32Array(armed.mailbox, 0, 4), observed = Atomics.load(header, 3);
  const changed = Atomics.waitAsync(header, 3, observed);
  sender.postMessage({ kind: "run" });
  if (changed.async) await Promise.race([changed.value, failed.promise]);
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    deadline = setTimeout(() => reject(new Error("Idle receiver did not wake for accepted mailbox request")), 1500);
  });
  try {
    const result = await Promise.race([wait("sender:result"), timeout]);
    expect(result.callbacksWhileBlocked).toBe(0);
    receiver.postMessage({ kind: "inspect" });
    const inspection = await wait("receiver:inspection");
    expect(inspection.deliveries).toBe(1);
    expect(inspection.queued).toBe(0);
    expect(inspection.wakes).toBeGreaterThan(Number(armed.wakes));
  } catch (error) {
    receiver.postMessage({ kind: "inspect" });
    console.info(JSON.stringify({ before: armed.wakes, idleReceiver: await wait("receiver:inspection") }));
    throw error;
  } finally { clearTimeout(deadline); }
  const exits = workers.map(worker => once(worker, "exit"));
  for (const worker of workers) worker.postMessage({ kind: "stop" });
  await Promise.all(exits);
} finally {
  await Promise.all(workers.map(worker => worker.terminate()));
  for (const port of nativePorts) port.close();
  for (const launched of launches) launched.cleanup();
  installation?.close(); await runtime.dispose();
  expect(installation?.inspect()).toEqual({ clients: 0, objects: 0, waiting: 0 });
}
}, 5000);
