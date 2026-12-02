import { SharedFilesystem as RuntimeFilesystem, type SharedFilesystemOptions } from "waffle/adapter/host";
export { getVfsDescriptor, WORKSPACE_TAKEN_OVER, UNSAVED_CHANGES_LOST } from "waffle";
export type { SharedFilesystemOptions } from "waffle/adapter/host";

const defaultBrowserWorker = () =>
  new Worker(new URL("./fs-worker.js", location.href), { type: "module", name: "waffle-fs" });

/** Bun owns its existing persistence namespace; the runtime supplies the filesystem service. */
export class SharedFilesystem extends RuntimeFilesystem {
  constructor(options: SharedFilesystemOptions = {}) {
    const worker = options.worker ?? (typeof location !== "undefined" ? defaultBrowserWorker : undefined);
    super({ ...options, ...(worker ? { worker } : {}), name: options.name ?? "bun-wasm-workspace" });
  }
}
