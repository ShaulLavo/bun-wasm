// Narrow lazy boundary for worker process transport helpers so dynamic import does not capture the whole waffle/adapter/host barrel.
export { createWorkerProcessTransport, workerProcessState } from "waffle/adapter/host";
