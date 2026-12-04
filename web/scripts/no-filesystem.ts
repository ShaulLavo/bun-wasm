import type { FileSystem } from "waffle/adapter/worker";

/**
 * The filesystem for a WASI or process ABI that holds no Waffle file: no preopens, and any files
 * go through the host (Node WASI). Optional capabilities read as absent; any call is a bug.
 */
export const noFilesystem = new Proxy({} as FileSystem, {
  get(_target, property) {
    if (property === "locks" || property === "watches" || property === "machineId" || property === "signal" || property === "then") return undefined;
    return () => { throw new Error(`No Waffle filesystem is attached (${String(property)})`); };
  },
});
