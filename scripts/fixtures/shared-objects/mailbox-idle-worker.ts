import assert from "node:assert/strict";
import { parentPort, workerData, MessagePort } from "node:worker_threads";
import { runInNewContext } from "node:vm";
import { exportSharedObjects } from "../../../web/src/shared-objects/service";
import { bindSharedObjectHost } from "../../../web/src/shared-objects/host";
import { sourcePorts, type SourcePort } from "./source-runtime";

const request: { role: "sender" | "receiver"; owner: string; exact: string } = workerData;
assert(parentPort);
const host = parentPort;
const service = exportSharedObjects(request.owner, { postMessage(message, transfer) {
  host.postMessage(message, transfer.map(port => { assert(port instanceof MessagePort); return port; }));
} });
let runtime: ReturnType<typeof sourcePorts> | undefined;
let scheduled = false, active = true, wakes = 0, deliveries = 0, callbacks = 0;
const owned = new Set<SourcePort>();
function wake() {
  wakes++;
  if (scheduled) return;
  scheduled = true;
  setImmediate(() => { scheduled = false; if (active) runtime?.pump(); });
}
const sharedObjects = bindSharedObjectHost(service, { active: () => active, pending() {}, wake });
runtime = sourcePorts({ sharedObjects });
function port(value: unknown) { assert(runtime && value instanceof runtime.MessagePort); owned.add(value); return value; }
let source: SourcePort | undefined, mainPort: SourcePort | undefined;
function receiver(value: unknown) {
  assert(value && typeof value === "object" && "sharedBuffer" in value && value.sharedBuffer instanceof SharedArrayBuffer);
  assert("id" in value && "args" in value && Array.isArray(value.args) && source);
  source.postMessage({ id: value.id, resolve: value.args[0] });
  const cells = new Int32Array(value.sharedBuffer);
  Atomics.store(cells, 1, 42); Atomics.add(cells, 0, 1); Atomics.notify(cells, 0, Infinity);
  deliveries++;
}
function runSender() {
  assert(runtime && source && mainPort);
  let backing: SharedArrayBuffer | undefined;
  const worker = { postMessage(value: unknown) {
    assert(source && value && typeof value === "object" && "sharedBuffer" in value && value.sharedBuffer instanceof SharedArrayBuffer);
    backing = value.sharedBuffer; source.postMessage(value);
  } };
  const call = runInNewContext(`${request.exact}; runCallSync;`, {
    nextID: 0, SharedArrayBuffer, Int32Array, Atomics, worker, worker_threads2: runtime, mainPort,
    applyProperties(error: object, properties: object) { Object.assign(error, properties); },
  });
  const before = callbacks;
  assert.equal(call("transform", ["cached-sync-boundary"]), "cached-sync-boundary");
  assert(backing); assert.equal(Atomics.load(new Int32Array(backing), 1), 42);
  assert.equal(callbacks, before);
  host.postMessage({ kind: "result", value: "cached-sync-boundary", callbacksWhileBlocked: callbacks - before });
}
host.on("message", (message: { kind: string; graph?: unknown }) => {
  callbacks++;
  if (message.kind === "restore") {
    assert(runtime);
    const ports: unknown = runtime.codec.decode(message.graph);
    assert(Array.isArray(ports) && ports.length === 2);
    source = port(ports[0]);
    port(ports[1]).on("message", receiver);
    host.postMessage({ kind: "restored" }); return;
  }
  if (message.kind === "arm") {
    setImmediate(() => setImmediate(() => host.postMessage({ kind: "armed", wakes, deliveries, routes: service.inspectRoutes(), mailbox: service.mailbox?.buffer })));
    return;
  }
  if (message.kind === "inspect") {
    host.postMessage({ kind: "inspection", wakes, deliveries, queued: service.mailbox?.inspect().queued }); return;
  }
  if (message.kind === "run") { runSender(); return; }
  assert.equal(message.kind, "stop");
  for (const value of owned) value.close();
  active = false; service.close();
  host.postMessage({ kind: "cleanup", state: service.inspect() }); host.close();
});
if (request.role === "sender") {
  const control = new runtime.MessageChannel(), reply = new runtime.MessageChannel();
  owned.add(control.port1); owned.add(reply.port1);
  source = control.port1; mainPort = reply.port1;
  host.postMessage({ kind: "initial", graph: runtime.codec.encode([reply.port2, control.port2], [reply.port2, control.port2]) });
}
