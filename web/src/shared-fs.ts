import { SharedFilesystem as RuntimeFilesystem, type SharedFilesystemOptions } from "waffle/adapter/host";
export { getVfsDescriptor, WORKSPACE_TAKEN_OVER, UNSAVED_CHANGES_LOST } from "waffle";
export type { SharedFilesystemOptions } from "waffle/adapter/host";

/** Bun owns its existing persistence namespace; the runtime supplies the filesystem service. */
export class SharedFilesystem extends RuntimeFilesystem {
  constructor(options: SharedFilesystemOptions = {}) {
    super({ ...options, name: options.name ?? "bun-wasm-workspace" });
  }
}
