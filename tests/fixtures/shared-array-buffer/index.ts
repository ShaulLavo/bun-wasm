// SharedArrayBuffer within one guest. Guests cannot share memory, so sending one is refused.
import { Worker } from "node:worker_threads";

const shared = new SharedArrayBuffer(16);
const view = new Int32Array(shared);
console.log("constructor", typeof SharedArrayBuffer, Object.prototype.toString.call(shared), shared.byteLength);
console.log("add", Atomics.add(view, 0, 5), Atomics.load(view, 0));
console.log("exchange", Atomics.exchange(view, 1, 9), view[1]);
console.log("compareExchange", Atomics.compareExchange(view, 0, 5, 6), view[0]);
console.log("growable", new SharedArrayBuffer(4, { maxByteLength: 8 }).growable);

const worker = new Worker("require('node:worker_threads').parentPort.once('message', m => require('node:worker_threads').parentPort.postMessage(typeof m))", { eval: true });
try {
  worker.postMessage(shared);
  console.log("sent", await new Promise(resolve => worker.once("message", resolve)));
} catch (error) {
  console.log("send", (error as Error).name);
}
await worker.terminate();
