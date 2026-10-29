import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { isMainThread, parentPort, resourceLimits, Worker } from "node:worker_threads";

type MemoryUsage = {
  rss: number | null;
  heapTotal: number;
  heapUsed: number;
  external: number;
  arrayBuffers: number;
};
type Observation = { constrained: number; available: number; usage: MemoryUsage };

function reference() {
  return { node: process.version, resourceLimits, constrained: process.constrainedMemory(),
    available: process.availableMemory(), usage: process.memoryUsage() };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new TypeError("Expected a record");
  return value;
}

function call(object: Record<string, unknown>, name: string): unknown {
  const method = object[name];
  if (typeof method !== "function") throw new TypeError(`Missing method ${name}`);
  return method.call(object);
}

function number(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new TypeError("Expected finite bytes");
  return value;
}

function usage(value: unknown): MemoryUsage {
  const fields = record(value);
  return { rss: fields.rss === null ? null : number(fields.rss), heapTotal: number(fields.heapTotal),
    heapUsed: number(fields.heapUsed), external: number(fields.external), arrayBuffers: number(fields.arrayBuffers) };
}

function observe(source: string, memory: MemoryUsage, env: Record<string, string> = {}): Observation {
  const factory: unknown = runInNewContext(stripTypeScriptTypes(source));
  if (typeof factory !== "function") throw new TypeError("Missing actual process factory");
  const native = { platformInfo: { version: "proof", revision: "proof", arch: "wasm32" },
    env: () => env, argv: () => ["bun", "proof.ts"], execArgv: () => [], execPath: () => "/bin/bun",
    memoryUsage: () => memory, hostSignal: () => 0, now: () => 0 };
  const guest = record(factory({ native, nextTick: queueMicrotask, require(name: string) {
    if (name === "events") return EventEmitter;
    if (name === "process_signals") return () => () => false;
    throw new Error(`Unexpected dependency ${name}`);
  } }));
  return { constrained: number(call(guest, "constrainedMemory")), available: number(call(guest, "availableMemory")),
    usage: usage(call(guest, "memoryUsage")) };
}

function browserMemory(root: string, memory: unknown): MemoryUsage {
  const source = readFileSync(resolve(root, "web/src/engine-host.js"), "utf8");
  const method = source.match(/      memoryUsage\(\) \{\n[\s\S]*?\n      \},/u)?.[0];
  if (!method) throw new Error("Actual Browser memoryUsage method not found");
  const value: unknown = runInNewContext(`({${method}}).memoryUsage()`, { performance: { memory } });
  return usage(value);
}

async function workerReference(): Promise<unknown> {
  const worker = new Worker(new URL(import.meta.url), { resourceLimits: {
    maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 4 } });
  const timer = setTimeout(() => void worker.terminate(), 5000);
  try {
    return await new Promise((resolve, reject) => {
      let snapshot: unknown;
      worker.once("message", (value: unknown) => { snapshot = value; });
      worker.once("error", reject);
      worker.once("exit", code => code === 0 ? resolve(snapshot) : reject(new Error(`Worker exited ${code}`)));
    });
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}

async function main() {
  const root = resolve(process.argv[2] ?? process.cwd());
  const source = readFileSync(resolve(root, "crates/bunwasm-runtime/src/js/process.ts"), "utf8");
  const max = Number(readFileSync(resolve(root, "crates/bunwasm-cli/max-memory.txt"), "utf8"));
  assert.equal(max, 2 ** 30);
  const jsc = { rss: null, heapTotal: 16 * 2 ** 20, heapUsed: 8 * 2 ** 20, external: 0, arrayBuffers: 0 };
  const unknown = observe(source, jsc);
  assert.equal(unknown.usage.rss, null);
  assert.equal(unknown.available, 2 ** 32);
  assert.equal(unknown.constrained, 0);
  const boundaries = [0, 65536, max - 65536, max].map(rss => ({ rss,
    observed: observe(source, { rss, heapTotal: 2 ** 20, heapUsed: 65536, external: 0, arrayBuffers: 0 }) }));
  assert.ok(boundaries.every(row => row.observed.available > max));
  const lowerWorker = observe(source, jsc, { BUNWASM_WORKER_INIT: JSON.stringify({
    route: [1], envGroup: "[1]", argv: ["/bin/bun", "proof.ts"], execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 4 } }) });
  assert.deepEqual(lowerWorker, unknown);
  const browserUnknown = browserMemory(root, undefined);
  const browserKnownHeap = browserMemory(root, { usedJSHeapSize: 8 * 2 ** 20, totalJSHeapSize: 16 * 2 ** 20 });
  const browser = [browserUnknown, browserKnownHeap].map(memory => observe(source, memory));
  const native = reference();
  const nativeThroughFactory = observe(source, native.usage);
  assert.notEqual(nativeThroughFactory.available, native.available);
  const worker = record(await workerReference());
  const limits = record(worker.resourceLimits);
  assert.equal(limits.maxOldGenerationSizeMb, 32);
  assert.equal(limits.maxYoungGenerationSizeMb, 4);
  assert.notEqual(number(worker.available), 36 * 2 ** 20);
  const output = { source: root, max, unknown, boundaries, lowerWorker, browser, native, nativeThroughFactory, worker,
    result: "Metadata gap reproduced; no product fix or guest acceptance claimed" };
  console.log(JSON.stringify(output, null, 2));
  if (process.argv.includes("--contract")) assert.ok(unknown.available <= max,
    "Valid JSC rss:null must not fabricate available bytes above the guest maximum");
}

if (isMainThread) await main();
else parentPort?.postMessage(reference());
