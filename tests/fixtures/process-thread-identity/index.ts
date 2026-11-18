import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";

const worker = new Worker(`
  const { parentPort, Worker } = require("node:worker_threads");
  const nested = new Worker('require("node:worker_threads").parentPort.postMessage([process.pid, process.ppid])', { eval: true });
  nested.once("message", pair => parentPort.postMessage({ pair: [process.pid, process.ppid], nested: pair }));
  nested.once("error", error => { throw error; });
`, { eval: true });
const deadline = setTimeout(() => {
  worker.terminate();
  throw new Error("shared process identity timed out");
}, 5000);
try {
  const observed = await new Promise((resolve, reject) => {
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", code => reject(new Error(`worker exited before identity: ${code}`)));
  });
  assert.deepEqual(observed, {
    pair: [process.pid, process.ppid],
    nested: [process.pid, process.ppid],
  });
  console.log("PASS threads retain admitted process identity and creation ancestry");
} finally {
  clearTimeout(deadline);
  await worker.terminate();
}
