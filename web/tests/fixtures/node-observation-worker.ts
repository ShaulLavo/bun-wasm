import { parentPort } from "node:worker_threads";
import { captureProcessObserver } from "waffle/adapter/worker";
import type { WorkerProcessTransport } from "waffle/adapter/worker";

parentPort!.once("message", (request: { transport: WorkerProcessTransport; gate: SharedArrayBuffer }) => {
  const observer = captureProcessObserver(request.transport);
  const gate = new Int32Array(request.gate);
  parentPort!.postMessage({ type: "ready" });
  Atomics.wait(gate, 0, 0);
  parentPort!.postMessage({ type: "observed", observation: observer.read() });
});
