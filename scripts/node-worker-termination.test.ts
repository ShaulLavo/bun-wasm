import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The Node host terminates guest workers whenever a guest process is signaled, for example
// when `bun run --parallel` aborts its other scripts after one fails. Termination can land
// while V8 runs a synchronous module whose top-level-await dependency just settled
// (SourceTextModule::AsyncModuleExecutionFulfilled). V8 before the cherry-pick of be84cdeee94e
// (Node 26.13.1 and older 26.x) aborts the whole process there with `Check failed: !is_null()`.
// This pins the CI Node to a release that ends only the terminated worker.
const files = {
  "dep.mjs": "await new Promise(resolve => setTimeout(resolve, 10));\n",
  "entry.mjs": [
    'import { parentPort } from "node:worker_threads";',
    'import "./dep.mjs";',
    'parentPort.postMessage("running");',
    "for (;;) {}",
  ].join("\n"),
  "main.mjs": [
    'import { Worker } from "node:worker_threads";',
    'const worker = new Worker(new URL("./entry.mjs", import.meta.url));',
    'worker.once("message", () => void worker.terminate());',
    'worker.once("exit", code => console.log(`worker exit ${code}`));',
  ].join("\n"),
};

test("Node survives terminating a worker inside a module evaluated after its async dependency", () => {
  const directory = mkdtempSync(join(tmpdir(), "bun-wasm-worker-termination-"));
  try {
    for (const [name, source] of Object.entries(files)) writeFileSync(join(directory, name), source);
    const result = Bun.spawnSync(["bash", "-euc", 'ulimit -c 0; exec "$@"', "node-worker-termination", "node", "--no-warnings", join(directory, "main.mjs")], { stdout: "pipe", stderr: "pipe", timeout: 30_000 });
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe("worker exit 1\n");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 35_000);
