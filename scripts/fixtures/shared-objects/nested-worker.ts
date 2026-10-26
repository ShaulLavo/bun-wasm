import assert from "node:assert/strict";
import { parentPort, workerData, MessagePort as NativeMessagePort } from "node:worker_threads";
import { attachPipeEndpoint, type PipeEndpointHandle } from "../../../node_modules/waffle/proc/pipes.ts";
import { exportSharedObjects } from "../../../web/src/shared-objects/service";
import { sourceChannel, sourcePorts, type SourcePort } from "./source-runtime";
import type { Graph } from "./runtime-types";

type Handles = { input: PipeEndpointHandle; output: PipeEndpointHandle };
interface Request { role: "root" | "middle" | "leaf" | "sibling"; owner: string; parent?: Handles; children: Handles[]; barrier: SharedArrayBuffer; }
const request: Request = workerData;
assert(parentPort);
const host = parentPort;
const endpoints: ReturnType<typeof attachPipeEndpoint>[] = [];
const channels: ReturnType<typeof sourceChannel>[] = [];
function channel(handles: Handles) {
  const input = attachPipeEndpoint(handles.input), output = attachPipeEndpoint(handles.output);
  endpoints.push(input, output);
  const value = sourceChannel({
    procRead() { const bytes = new Uint8Array(65536), count = input.tryRead([bytes]); return count > 0 ? bytes.subarray(0, count) : count; },
    procWrite(_fd: number, bytes: Uint8Array) { return output.tryWrite([bytes]); },
    procClose(fd: number) { (fd === 3 ? input : output).close(); }, procPoll() { return 0; },
  });
  channels.push(value); return value;
}
const parent = request.parent ? channel(request.parent) : undefined;
const children = request.children.map(channel);
const service = exportSharedObjects(request.owner, { postMessage(message, transfer) {
  const ports = transfer.map(port => { assert(port instanceof NativeMessagePort); return port; });
  host.postMessage(message, ports);
} });
let runtime: ReturnType<typeof sourcePorts>;
let interval: ReturnType<typeof setInterval> | undefined;
let target: SourcePort | undefined;
let callbacks = 0;
function startup(data: unknown, port: SourcePort, extra: SourcePort[] = []) {
  return runtime.codec.encode([data, [], port], extra.concat([port]));
}
function ready() { host.postMessage({ kind: "ready", role: request.role }); }
function initialize(graph?: Graph) {
  const route = request.role === "middle" ? [0] : request.role === "leaf" ? [0, 0] : [1];
  runtime = sourcePorts({ sharedObjects: service, channel: parent, graph, route });
  if (graph) runtime.initialize();
  if (request.role === "root") setupRoot();
  if (request.role === "middle") setupMiddle();
  if (request.role === "leaf" || request.role === "sibling") setupReceiver();
  interval = setInterval(() => runtime.pump(), 1);
  ready();
}
function child(index: number) { const value = children[index]; assert(value); return value; }
function setupRoot() {
  const first = new runtime.MessageChannel(), second = new runtime.MessageChannel(), cross = new runtime.MessageChannel();
  const middle = startup({ sibling: cross.port1 }, first.port2, [cross.port1]);
  const sibling = startup({ data: cross.port2 }, second.port2, [cross.port2]);
  runtime.__fixtureChild(child(0), middle, 0, [0]);
  runtime.__fixtureChild(child(1), sibling, 1, [1]);
  host.postMessage({ kind: "initial", role: "middle", graph: middle });
  host.postMessage({ kind: "initial", role: "sibling", graph: sibling });
}
function setupMiddle() {
  const control = new runtime.MessageChannel(), data = new runtime.MessageChannel();
  const graph = startup({ data: data.port2 }, control.port2, [data.port2]);
  runtime.__fixtureChild(child(0), graph, 0, [0, 0]);
  target = data.port1;
  host.postMessage({ kind: "initial", role: "leaf", graph });
}
function dataPort(key: string): SourcePort {
  const data: unknown = runtime.workerData;
  assert(data && typeof data === "object" && key in data);
  const port = Reflect.get(data, key);
  assert(port && typeof port.postMessage === "function");
  return port;
}
function setupReceiver() {
  dataPort("data").on("message", value => {
    assert(value && typeof value === "object" && "sab" in value && value.sab instanceof SharedArrayBuffer);
    assert("alias" in value && value.alias === value.sab);
    assert("view" in value && value.view instanceof Int32Array);
    assert.equal(value.view.buffer, value.sab); assert.equal(value.view.byteOffset, 4);
    const cells = new Int32Array(value.sab);
    Atomics.store(cells, 1, 42); Atomics.store(cells, 0, 1); Atomics.notify(cells, 0);
    host.postMessage({ kind: "decoded", role: request.role });
  });
}
function send(destination: string) {
  const port = destination === "leaf" ? target : dataPort("sibling");
  assert(port);
  const sab = new SharedArrayBuffer(16), cells = new Int32Array(sab);
  const before = callbacks;
  port.postMessage({ sab, alias: sab, view: new Int32Array(sab, 4, 2) });
  const started = performance.now();
  const status = Atomics.wait(cells, 0, 0, 250);
  host.postMessage({ kind: "result", destination, status, value: cells[1], elapsed: performance.now() - started, callbacks: callbacks - before });
}
function stop() {
  if (interval) clearInterval(interval);
  service.close();
  for (const value of channels) value.close();
  for (const endpoint of endpoints) endpoint.close();
  host.postMessage({ kind: "cleanup", role: request.role, state: service.inspect() });
  host.close();
}
host.on("message", (packet: { kind: string; graph?: Graph; destination?: string }) => {
  callbacks++;
  if (packet.kind === "init") { initialize(packet.graph); return; }
  if (packet.kind === "send") { send(packet.destination ?? "leaf"); return; }
  if (packet.kind === "block") {
    const cells = new Int32Array(request.barrier);
    Atomics.store(cells, 0, 1); host.postMessage({ kind: "blocked" });
    Atomics.wait(cells, 1, 0, 1500);
    host.postMessage({ kind: "unblocked" }); return;
  }
  if (packet.kind === "stop") { stop(); return; }
  throw new Error("Unknown nested fixture command");
});
