// Publish authoritative handled state without the process wake or interrupt hint. A preview1
// wait must observe it even when another consumer already consumed those wake hints.
import { parentPort, workerData } from "node:worker_threads";
import { SIGNAL_PENDING, SignalDisposition } from "waffle/adapter/host";
import { workerProcessState, type WorkerProcessTransport } from "waffle/adapter/host";
import { controlStore } from "waffle/adapter/host";
const state = workerProcessState(workerData as WorkerProcessTransport).signals.signalState;
parentPort!.postMessage("ready");
setTimeout(() => controlStore(state, 15, SignalDisposition.HANDLE | SIGNAL_PENDING), 20);
