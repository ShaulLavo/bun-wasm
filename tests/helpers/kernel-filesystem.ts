import { SharedFilesystem } from "waffle/adapter/host";

/** A memory-root filesystem served by Waffle's real kernel worker, for Bun tests that run guests. */
export function createTestKernelFilesystem(): SharedFilesystem {
  return new SharedFilesystem({ storage: "memory", worker: new URL(import.meta.resolve("waffle/workers/fs")) });
}
