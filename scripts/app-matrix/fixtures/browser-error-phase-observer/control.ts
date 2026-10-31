import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { runInNewContext } from "node:vm";
import { observeCall, replaceMethod, type CallEvent } from "./server-observer-call";

const events: CallEvent[] = [];
const receiver = {};
const argument = {};
const returned = {};
function original(this: unknown, value: unknown) { assert.equal(this, receiver); assert.equal(value, argument); return returned; }
const wrapped = observeCall(original, event => events.push(event));
assert.equal(wrapped.call(receiver, argument), returned);
assert.equal(wrapped.name, original.name);
assert.equal(wrapped.length, original.length);
assert.deepEqual(events.map(event => event.stage), ["entry", "return"]);
for (const value of [undefined, null, false, 0, "", returned]) checkThrow(value);

function checkThrow(value: unknown) {
  let caught = false;
  const call = observeCall(function (this: unknown, arg: unknown) { assert.equal(this, receiver); assert.equal(arg, argument); throw value; }, () => {});
  try { call.call(receiver, argument); }
  catch (error) { caught = true; assert.equal(error, value); }
  assert.equal(caught, true);
}

for (const value of [undefined, null, false, 0, "", returned]) await checkRejected(value);
async function checkRejected(value: unknown) {
  const original = Promise.reject(value);
  const call = observeCall(() => original, event => events.push(event));
  assert.equal(call(), original);
  let caught = false;
  try { await original; }
  catch (error) { caught = true; assert.equal(error, value); }
  assert.equal(caught, true);
  assert.equal(events.at(-1)?.stage, "reject");
  assert.equal(events.at(-1)?.value, value);
}

let reads = 0;
const accessor = { get then() { if (++reads > 1) throw returned; return undefined; } };
const promise = Promise.resolve(accessor);
const call = observeCall(() => promise, event => events.push(event));
assert.equal(call(), promise);
assert.equal(await promise, accessor);
await Promise.resolve();
assert.equal(reads, 1);
assert.equal(events.at(-1)?.value, accessor);
let thenableReads = 0;
const thenable = { get then() { thenableReads++; throw returned; } };
assert.equal(observeCall(() => thenable, () => {})(), thenable);
assert.equal(thenableReads, 0);

const prototype = { original };
const before = Object.getOwnPropertyDescriptor(prototype, "original");
assert.ok(replaceMethod(prototype, "original", original => observeCall(original, () => {})));
assert.equal(prototype.original.call(receiver, argument), returned);
const after = Object.getOwnPropertyDescriptor(prototype, "original");
assert.deepEqual({ ...after, value: before?.value }, before);

const sourcePath = process.argv[2];
assert.ok(sourcePath, "Pass the exact borrowed Next load-components.js source");
const source = readFileSync(sourcePath, "utf8");
const sha256 = createHash("sha256").update(source).digest("hex");
assert.equal(sha256, "47e1446da77172ba77d6f3e6f68ae00ca7bebda206b26c0ba8625d41915dcaed");
const exports = {};
runInNewContext(source.slice(0, source.indexOf("const _constants = require")), { exports, module: { exports } });
const descriptor = Object.getOwnPropertyDescriptor(exports, "loadComponents");
assert.equal(descriptor?.configurable, false);
assert.equal(typeof descriptor?.get, "function");
assert.equal(replaceMethod(exports, "loadComponents", original => observeCall(original, () => {})), false);
assert.deepEqual(Object.getOwnPropertyDescriptor(exports, "loadComponents"), descriptor);
console.log(JSON.stringify({ pass: true, sourceSha256: sha256, descriptorUnchanged: true, receiverAndArguments: true, synchronousIdentity: true, promiseIdentity: true, falsyRejections: 6, fulfilledThenGetterReads: reads, thenableGetterReads: thenableReads,
  perturbation: "adds promise reactions and marks observed promises handled; allocates/logs; no observed fulfillment is returned from the side reaction" }));

// Exercise the installed class wrappers, without executing Next or starting an app.
const nodeModule = await import("module");
const { IncomingMessage, Server, ServerResponse } = await import("node:http");
const { Socket } = await import("node:net");
const servingRequire = nodeModule.createRequire(process.cwd() + "/__serving_observer__.cjs");
class BaseServer {
  async handleRequest(req: unknown, _res: unknown) { await Promise.resolve(); return req; }
  async renderErrorToResponseImpl() { return null; }
  async renderToResponseWithComponents() { return null; }
}
class NextNodeServer extends BaseServer {
  sendRenderResult() { return promise; }
  async findPageComponents() { return null; }
  async renderErrorToResponseImpl() { return null; }
}
class DevServer extends NextNodeServer {
  handleRequest(req: unknown, res: unknown) { return super.handleRequest(req, res); }
  ensurePage(value: { result?: unknown; fail?: boolean; error?: unknown }) { if (value.fail) throw value.error; return value.result; }
  async findPageComponents() { return null; }
}
const cacheRows = [
  ["/next/dist/server/base-server.js", BaseServer],
  ["/next/dist/server/next-server.js", NextNodeServer],
  ["/next/dist/server/dev/next-dev-server.js", DevServer],
] as const;
for (const [path, value] of cacheRows) Reflect.set(servingRequire.cache, process.cwd() + path, { exports: { default: value } });
const { register } = await import("./server-observer-runtime");
const { getObserverState } = await import("./server-observer-state");
await register();
assert.ok(!getObserverState().records.some(item => item.stage === "hook-install-error"));
const dev = new DevServer();
assert.equal(dev.ensurePage({ result: returned }), returned);
for (const value of [undefined, null, false, 0, "", returned]) checkInstalledThrow(value);
function checkInstalledThrow(value: unknown) {
  let caught = false;
  try { dev.ensurePage({ fail: true, error: value }); }
  catch (actual) { caught = true; assert.equal(actual, value); }
  assert.equal(caught, true);
}
for (const value of [undefined, null, false, 0, "", returned]) {
  const rejection = Promise.reject(value);
  assert.equal(dev.ensurePage({ result: rejection }), rejection);
  try { await rejection; } catch (actual) { assert.equal(actual, value); }
}
assert.equal(dev.ensurePage({ result: promise }), promise);
assert.equal(await promise, accessor);
await Promise.resolve();
assert.equal(reads, 1);
assert.equal(dev.ensurePage({ result: thenable }), thenable);
assert.equal(thenableReads, 0);
const sockets: InstanceType<typeof Socket>[] = [];
async function tagged(tag: string) {
  const socket = new Socket();
  sockets.push(socket);
  const req = new IncomingMessage(socket);
  req.url = "/same";
  req.headers["x-bun-writer-probe"] = tag;
  const res = new ServerResponse(req);
  const server = new Server();
  let result: unknown;
  server.on("request", (request, response) => { result = dev.handleRequest(request, response); });
  assert.equal(server.emit("request", req, res), true);
  assert.equal(await result, req);
}
try { await Promise.all([tagged("native-overlap-a"), tagged("native-overlap-b")]); }
finally { for (const socket of sockets) socket.destroy(); }
for (const tag of ["native-overlap-a", "native-overlap-b"]) {
  const rows = getObserverState().records.filter(item => item.probe === tag);
  assert.ok(rows.some(item => item.stage === "handle-request-base:resolve"));
  assert.equal(new Set(rows.map(item => item.details.requestId)).size, 1);
}
console.log(JSON.stringify({ installedClassWrappers: "pass", originalPromisesRetained: true, falsyThrowsAndRejections: true, noExtraThenReads: true, sameUrlOverlapNativeControl: true }));
