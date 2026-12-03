import type { FileSystem } from "waffle/adapter/worker";

/** For guests with no preopens that import no path call: any filesystem use is a test bug. */
export const noFilesystem = new Proxy({} as FileSystem, {
  get(_target, property) {
    if (property === "locks" || property === "watches" || property === "machineId" || property === "then") return undefined;
    return () => { throw new Error(`test guest touched the filesystem (${String(property)})`); };
  },
});
