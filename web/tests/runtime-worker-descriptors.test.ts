import { afterEach, expect, test } from "bun:test";
import { createProcessFilesystemIdentity, type SharedFilesystem } from "waffle/adapter/host";
import { createTestKernelFilesystem } from "../../tests/helpers/kernel-filesystem.ts";
import { inheritedFilesystemControl, partialBindingRollbackControl, webIdlBoundaryControl } from "./worker-bootstrap-control.js";

const kernels: SharedFilesystem[] = [];
afterEach(async () => { await Promise.all(kernels.splice(0).map(kernel => kernel.dispose())); });
function kernel(): SharedFilesystem {
  const filesystem = createTestKernelFilesystem();
  kernels.push(filesystem);
  return filesystem;
}

test("WASI copies Wasm path and stdio bytes before browser decoders", () => {
  expect(webIdlBoundaryControl(kernel().fork())).toMatchObject({ pathDecoded: true, stdioDecoded: true });
});

test("worker bootstrap preserves real filesystem rights, shared offsets and unlink-open lifetime", async () => {
  const filesystem = kernel();
  const parent = filesystem.fork();
  const child = filesystem.connect(createProcessFilesystemIdentity(parent));
  expect(await inheritedFilesystemControl({ parent, child })).toEqual({
    reads: "bcdef", finalOffset: 6, sharedDescription: true, preservedRights: true,
    unlinkedOpenRead: true, released: true, startupStatus: 0,
  });
});

test("partial inherited binding import is typed and rolls back all descriptors", () => {
  expect(partialBindingRollbackControl()).toEqual({ typed: true, rolledBack: true, released: true });
});
