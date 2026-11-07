import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { readAllocationGrowth } from "../web/src/allocation-growth.local.ts";

const root = join(import.meta.dirname, "..");
const wraps = ["malloc", "calloc", "realloc", "free", "aligned_alloc", "posix_memalign", "__libc_malloc", "__libc_calloc", "__libc_free", "sbrk"];
const scratch = mkdtempSync("/work/tmp/bun-wasm-growth-test-");
function cleanup() { rmSync(scratch, { recursive: true, force: true }); }
process.once("exit", cleanup);
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => { cleanup(); process.exit(130); });

test("correlated allocation attempts, fallback, nesting, overflow and exact errno/ownership", () => {
  const binary = join(scratch, "fixture");
  execFileSync("cc", ["-std=c11", "-Wall", "-Wextra", "-Werror", "-fno-builtin", join(root, "scripts/fixtures/allocation-growth.c"), "-o", binary]);
  for (const scenario of ["none", "success", "failed", "mixed", "fallback-success", "success-fail", "nested", "query", "uncorrelated", "unknown", "overflow", "pending", "id-overflow", "count-overflow", "invalid", "calloc-overflow", "preserve", "zero", "aligned"]) {
    assert.equal(execFileSync(binary, [scenario], { encoding: "utf8" }).trim(), scenario);
  }
});

export function compileLinkFixture(output: string): void {
  const sdk = process.env.WASI_SDK_PATH;
  const sysroot = process.env.BUN_WASM_SYSROOT;
  assert.ok(sdk && sysroot, "source env.sh");
  execFileSync(join(sdk, "bin/clang"), ["--target=wasm32-wasip1", `--sysroot=${sysroot}`, "-O2", "-fno-builtin", "-DBUN_WASM_ALLOCATION_GROWTH=1",
    join(root, "crates/bunwasm-cli/memory-telemetry.c"), join(root, "scripts/fixtures/allocation-growth-link.c"), "-nostartfiles",
    "-Wl,--no-entry", "-Wl,-z,stack-size=65536", "-Wl,--initial-memory=131072", "-Wl,--max-memory=524288", "-Wl,--export-memory"]
    .concat(wraps.map(name => `-Wl,--wrap=${name}`), ["-o", output]));
}
function fixture(path: string): WebAssembly.Exports {
  const module = new WebAssembly.Module(readFileSync(path));
  const imports = Object.fromEntries(WebAssembly.Module.imports(module).map(entry => [entry.module, {}]));
  // These controls do not invoke WASI. Abort would fail rather than silently succeed.
  for (const entry of WebAssembly.Module.imports(module)) Reflect.set(imports[entry.module], entry.name, () => { throw new Error(`Unexpected import ${entry.name}`); });
  return new WebAssembly.Instance(module, imports).exports;
}
function invoke(exports: WebAssembly.Exports, name: string): unknown {
  const fn = exports[name]; assert.equal(typeof fn, "function");
  if (typeof fn !== "function") throw new Error(name);
  return fn();
}
test("exact linked libc grows successfully, refuses a bounded test request, and queries without growth", () => {
  const output = join(scratch, "fixture.wasm");
  compileLinkFixture(output);
  const success = fixture(output);
  assert.equal(invoke(success, "control_success"), 1);
  assert.equal(readAllocationGrowth(success), null, "successful outer allocation never latches");
  const memory = success.memory; assert.ok(memory instanceof WebAssembly.Memory);
  assert.ok(memory.buffer.byteLength > 131072 && memory.buffer.byteLength <= 524288);
  assert.equal(invoke(success, "control_query"), memory.buffer.byteLength);
  const failed = fixture(output);
  assert.equal(invoke(failed, "control_failure"), 1);
  const record = readAllocationGrowth(failed); assert.ok(record);
  assert.equal(record.state, 3); assert.ok(record.failures! > 0);
  assert.equal(record.firstFailedOutcome, 2); assert.equal(record.pending, 0);
  assert.deepEqual(readAllocationGrowth(failed), record);
  const noGrowth = fixture(output);
  assert.equal(invoke(noGrowth, "control_no_growth"), 1);
  assert.equal(readAllocationGrowth(noGrowth)?.state, 1);
  assert.equal(readAllocationGrowth(noGrowth)?.attempts, 0);
});
