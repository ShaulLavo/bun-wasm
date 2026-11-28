import { join } from "node:path";
import { parentPort } from "node:worker_threads";

const spawned = Bun.spawnSync([process.execPath, join(import.meta.dir, "dashdash/test")], {
  stdout: "pipe",
  stderr: "pipe",
});
parentPort?.postMessage({
  ok: spawned.exitCode === 0 && spawned.stdout.toString().trim() === "dashdash-test-ok",
  bunOptions: process.env.BUN_OPTIONS ?? null,
});
