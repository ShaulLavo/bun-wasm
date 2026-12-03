import { processRuntimeFixture } from "./process-runtime-fixture";
import { createTestFilesystemIdentity } from "../../tests/helpers/filesystem-identity.ts";

export function networkPathScopeFixture(_context: unknown, directory: number) {
  return { filesystem: createTestFilesystemIdentity(), directory };
}

export async function socketDirectoryFixture() {
  return { handle: 1, release() {} };
}

export function socketRuntimeFixture(...[overrides, options]: Parameters<typeof processRuntimeFixture>) {
  return processRuntimeFixture({ directoryHandle: socketDirectoryFixture, ...overrides }, options);
}
