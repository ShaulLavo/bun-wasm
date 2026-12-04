import { expect, test } from "bun:test";
import type { SharedFilesystem } from "waffle/adapter/host";
import { createTestKernelFilesystem } from "../../tests/helpers/kernel-filesystem.ts";
import { clearEarlyStaging } from "../src/install-staging";

async function withKernel(run: (fs: SharedFilesystem) => Promise<void>): Promise<void> {
  const fs = createTestKernelFilesystem();
  try { await run(fs); }
  finally { await fs.dispose(); }
}

test("boot clears every early-install staging directory in /tmp and nothing else", () => withKernel(async fs => {
  await fs.mkdirp("/tmp/bun-wasm-early-0123/1/lib");
  await fs.writeFile("/tmp/bun-wasm-early-0123/1/lib/index.js", "staged");
  await fs.mkdirp("/tmp/bun-wasm-early-4567");
  await fs.writeFile("/tmp/kept.txt", "kept");
  await fs.mkdirp("/tmp/other-bun-wasm-early-89");
  await fs.mkdirp("/home/user/bun-wasm-early-project");

  expect(await clearEarlyStaging(fs)).toBe(2);
  const tmp = await fs.lookup("/tmp");
  expect(tmp?.kind === "dir" ? Array.from(tmp.children.keys()).toSorted() : []).toEqual(["kept.txt", "other-bun-wasm-early-89"]);
  expect((await fs.lookup("/home/user/bun-wasm-early-project"))?.kind).toBe("dir");
}));

test("boot cleanup tolerates a missing temporary directory", () => withKernel(async fs => {
  // The kernel always mounts /tmp, so a fresh path stands in for a missing temporary directory.
  expect(await clearEarlyStaging(fs, "/home/user/tmp")).toBe(0);
}));
