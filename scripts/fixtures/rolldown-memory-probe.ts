import assert from "node:assert/strict";
import { readFileSync, writeSync } from "node:fs";
import Module, { createRequire } from "node:module";
import { dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import * as workerThreads from "node:worker_threads";

const [tree, mode, packageRoot, adapted] = process.argv.slice(2);
assert(tree && packageRoot && isAbsolute(packageRoot) && (mode === "stock" || mode === "small" || mode === "iphone"));
const manifestPath = join(packageRoot, "package.json");
const manifest: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
assert(manifest && typeof manifest === "object" && "name" in manifest && typeof manifest.name === "string");
assert.equal(manifest.name, "rolldown");
const packageEntry = createRequire(manifestPath).resolve(manifest.name);
const filename = join(tree, "node_modules/@rolldown/binding-wasm32-wasi/rolldown-binding.wasi.cjs");
const require = createRequire(filename);
const source = readFileSync(mode !== "stock" && adapted ? adapted : filename, "utf8");
const descriptors: WebAssembly.MemoryDescriptor[] = [];
const memories: WebAssembly.Memory[] = [];
const phases: string[] = [];
// Each phase also goes to stderr, so a run killed at the hang cap shows where it stopped.
function phase(name: string) {
  phases.push(name);
  process.stderr.write(`rolldown-probe phase ${name}\n`);
}
class ObservedMemory extends WebAssembly.Memory {
  constructor(descriptor: WebAssembly.MemoryDescriptor) {
    phase("memory:enter");
    super(descriptor);
    phase("memory:return");
    descriptors.push(descriptor);
    memories.push(this);
  }
}
const scopedWasm = { ...WebAssembly, Memory: ObservedMemory };

// The loader's dispose terminates its pool workers, then still runs one emnapi deferred call
// (`_emnapi_set_immediate`) into wasm on this thread. A worker killed while it held the wasm
// allocator lock leaves that call spinning forever. The loader closes its own gate for these
// calls only on its crash path, so the probe closes it once termination starts.
const deferred = { terminations: 0, beforeTerminate: 0, ranAfterTerminate: 0, droppedAfterTerminate: 0 };
let terminating = false;
class TrackedWorker extends workerThreads.Worker {
  terminate() {
    terminating = true;
    deferred.terminations++;
    return super.terminate();
  }
}
const trackedWorkerThreads = { ...workerThreads, Worker: TrackedWorker };
type ContextOptions = { features?: { setImmediate?: (callback: () => void) => unknown } };
function countDeferred(callback: () => void) {
  return () => {
    if (terminating) deferred.ranAfterTerminate++;
    else deferred.beforeTerminate++;
    callback();
  };
}
function dropAfterTerminate(callback: () => void) {
  return () => {
    if (!terminating) return callback();
    deferred.droppedAfterTerminate++;
  };
}
function guardedRequire(id: string) {
  if (id === "node:worker_threads" || id === "worker_threads") return trackedWorkerThreads;
  const real = require(id);
  if (id !== "@emnapi/runtime") return real;
  return { ...real, createContext(options: ContextOptions) {
    const schedule = options.features?.setImmediate;
    assert(schedule, "The loader must route emnapi deferred calls through features.setImmediate");
    return real.createContext({ ...options, features: { ...options.features,
      setImmediate: (callback: () => void) => schedule(dropAfterTerminate(countDeferred(callback))) } });
  } };
}
const loaded = new Module(filename);
loaded.filename = filename;
try {
  new Function("require", "module", "exports", "__filename", "__dirname", "WebAssembly", source)(
    guardedRequire, loaded, loaded.exports, filename, dirname(filename), scopedWasm,
  );
} catch (error) {
  assert(error instanceof Error);
  console.log(JSON.stringify({ mode, phases, descriptors, loadError: { name: error.name, message: error.message, stack: error.stack } }));
  process.exit(0);
}
require.cache[filename] = loaded;
const binding = loaded.exports;
phase("binding:return");
const startedBytes = memories.map(memory => memory.buffer.byteLength);
const input = "export const answer: number = 40 + 2;";
const parsed = binding.parseSync("entry.ts", input);
assert.equal(parsed.errors.length, 0);
const transformed = binding.transformSync("entry.ts", input);
assert.equal(transformed.errors.length, 0);
assert(!transformed.code.includes(": number"));
const minified = binding.minifySync("entry.js", "globalThis.answer = 40 + 2;");
assert.equal(minified.errors.length, 0);
const scope = {};
new Function("globalThis", minified.code)(scope);
assert("answer" in scope && scope.answer === 42);
const large = Array.from({ length: 8000 }, (_, index) => `globalThis.value${index} = ${index};`).join("\n");
assert.equal(binding.transformSync("large.js", large).errors.length, 0);
const errors = binding.parseSync("bad.ts", "const = ;").errors;
assert(errors.length > 0);
let badArgument: unknown;
try {
  binding.transformSync(null, null);
  assert.fail("Expected argument error");
} catch (error) {
  assert(error instanceof Error);
  badArgument = { name: error.name, message: error.message, code: Reflect.get(error, "code") };
  assert.equal(Reflect.get(error, "code"), "StringExpected");
}
binding.startAsyncRuntime();
const asyncParsed = await binding.parse("entry.ts", input);
assert.deepEqual(asyncParsed.program, parsed.program);
assert.deepEqual(await binding.transform("entry.ts", input), transformed);
assert.deepEqual(await binding.minify("entry.js", "globalThis.answer = 40 + 2;"), minified);
phase("async:return");
process.env.NAPI_RS_FORCE_WASI = "true";
const { rolldown } = await import(pathToFileURL(packageEntry).href);
const bundle = await rolldown({ input: "entry.js", plugins: [{
  name: "memory-control",
  resolveId: (id: string) => id === "entry.js" ? id : null,
  load: (id: string) => id === "entry.js" ? "export const answer = 40 + 2;" : null,
}] });
const generated = await bundle.generate({ format: "es" });
assert.equal(generated.output.length, 1);
const chunk = generated.output[0];
assert.equal(chunk.type, "chunk");
assert(chunk.code.includes("42"));
await bundle.close();
phase("bundle:return");
const grownBytes = memories.map(memory => memory.buffer.byteLength);
await binding[Symbol.for("napi.rs.wasi.dispose")]();
phase("dispose:return");
assert.deepEqual(descriptors, [{ initial: mode === "stock" ? 16384 : 1001, maximum: mode === "stock" ? 65536 : mode === "iphone" ? 4096 : 32768, shared: true }]);
writeSync(1, JSON.stringify({ mode, phases, descriptors, startedBytes, grownBytes,
  output: { transformed, minified, errors, bundle: chunk.code }, badArgument, deferred }) + "\n");
// Exit now: no further event-loop turn may give a deferred call emnapi has no hook for
// (FinalizationRegistry frees, `_emnapi_next_tick`) a chance to enter wasm after the workers stopped.
process.exit(0);
