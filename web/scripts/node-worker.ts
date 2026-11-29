import { Worker, type WorkerOptions } from "node:worker_threads";
import { writeSync } from "node:fs";

export function createNodeWorker(url: string | URL, options: WorkerOptions, stackMb: number): Worker {
  const limits = options.resourceLimits;
  // Shared regular-file FDs cross worker boundaries and are owned by NodeProcessBroker's
  // atomic refcount + exit/termination sweeper. Leaving trackUnmanagedFds enabled makes a
  // worker blindly close(fd) on exit even after another thread closed it and the OS reused it.
  const worker = new Worker(url, {
    trackUnmanagedFds: false,
    ...options,
    resourceLimits: { maxOldGenerationSizeMb: 512, ...limits, stackSizeMb: Math.max(stackMb, limits?.stackSizeMb ?? 0) },
  });
  worker.on("error", error => {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ERR_WORKER_OUT_OF_MEMORY") return;
    try {
      writeSync(2, `node-host: ${error.stack ?? error}\n`);
    } catch {}
  });
  return worker;
}
