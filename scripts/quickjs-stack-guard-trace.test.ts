// Source-only checks for the QuickJS stack guard trace diagnostic (docs/bun-patches/quickjs-stack-guard-trace.md).
// The native host controls are scripts/check-quickjs-stack-guard-trace.ts, run by the engine crate's
// native contract test; the Wasm comparison is scripts/compare-quickjs-guard-trace-wasm.ts.
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QUICKJS_GUARD_TRACE_WRAPS, quickjsGuardTraceLink } from "./src/program-profile.ts";

const root = join(import.meta.dir, "..");
const glue = readFileSync(join(root, "crates/bunwasm-engine-quickjs/stack-guard-trace.c"), "utf8");

test("the guard sites are bound to both exact blobs and the real macro shift", () => {
  const checked = Bun.spawnSync([process.execPath, join(root, "scripts/check-quickjs-stack-guard-sites.ts")], { cwd: root });
  expect(checked.stderr.toString()).toBe("");
  expect(checked.exitCode).toBe(0);
  expect(JSON.parse(checked.stdout.toString())).toMatchObject({ count: 23, shift: 11 });
});

test("the producer wraps exactly the calls the glue defines wrappers for", () => {
  const defined = Array.from(glue.matchAll(/^(?:__attribute__\(\(noreturn\)\) )?[A-Za-z_][^\n(]*\b__wrap_(\w+)\(/gm), match => match[1]).toSorted();
  const declared = Array.from(glue.matchAll(/\b__real_(\w+)\(/g), match => match[1]);
  expect(defined).toEqual(QUICKJS_GUARD_TRACE_WRAPS.toSorted());
  expect(new Set(declared)).toEqual(new Set(QUICKJS_GUARD_TRACE_WRAPS));
  expect(quickjsGuardTraceLink()).toEqual(QUICKJS_GUARD_TRACE_WRAPS.map(name => `--wrap=${name}`));
});

test("the side build links the glue with those wraps", () => {
  const script = readFileSync(join(root, "scripts/build-engine-quickjs.sh"), "utf8");
  expect(script).toContain("crates/bunwasm-engine-quickjs/stack-guard-trace.c");
  expect(script).toContain('"${guard_trace_link[@]}"');
  expect(script).toContain('"$out/stack-guard-trace.o"');
});

// Static gate controls on small validated shared-style modules: every mandatory critical function,
// passive placements, and the full comparator. The first three are the independent review's
// reproducers (source-review/comparator-repro.ts), which the first gate accepted.
const critical = ["JS_CallBytecode", "JS_CallInternal", "JS_Call", "JS_CallFree", "js_call_c_function", "js_call_c_function_data",
  "js_call_c_closure", "js_call_bound_function", "JS_GetPropertyInternal", "js_array_reduce", "<bunwasm_engine_quickjs::client::CoreClient>::call"];
type Shape = { body: string; data?: string; prefix?: string; wrapper?: string; extra?: string };
function moduleText({ body, data = "A".repeat(64), prefix = "", wrapper = "", extra = "" }: Shape): string {
  const funcs = critical.map((name, i) => `(func $"${name}" (result i32) ${i === 0 ? body : "i32.const 0"})`).join("\n");
  const placed = prefix + data;
  return `(module
    (@dylink.0 (mem-info (memory 4096 4) (table 0 0)))
    (import "env" "memory" (memory 1))
    (import "env" "__memory_base" (global $__memory_base i32))
    (import "env" "__stack_pointer" (global $__stack_pointer (mut i32)))
    (import "env" "bun_core_dispatch" (func $bun_core_dispatch (result i32)))
    (data $.rodata "${"r".repeat(64)}")
    (data $.data "${placed.replaceAll("\0", "\\00")}")
    (func $__wasm_init_memory
      global.get $__memory_base i32.const 512 i32.add drop
      i32.const 0 global.get $__memory_base i32.add i32.const 0 i32.const 64 memory.init $.rodata
      i32.const 256 global.get $__memory_base i32.add i32.const 0 i32.const ${placed.length} memory.init $.data
      i32.const ${256 + placed.length} global.get $__memory_base i32.add i32.const 0 i32.const 64 memory.fill)
    ${funcs}
    ${wrapper}
    ${extra})`;
}

function compare(before: Shape, after: Shape): { passed: boolean; findings: { kind: string }[] } {
  const scratch = mkdtempSync(join(tmpdir(), "bun-wasm-guard-gate-"));
  try {
    const tool = process.env.WASM_TOOLS ? `${process.env.WASM_TOOLS}/wasm-tools-bin/wasm-tools` : "wasm-tools";
    const paths = [before, after].map((shape, n) => {
      const text = join(scratch, `${n}.wat`);
      writeFileSync(text, moduleText(shape));
      const parsed = Bun.spawnSync([tool, "parse", text, "-o", `${text}.wasm`]);
      if (parsed.exitCode !== 0) throw new Error(parsed.stderr.toString());
      expect(Bun.spawnSync([tool, "validate", `${text}.wasm`]).exitCode).toBe(0);
      return `${text}.wasm`;
    });
    const report = join(scratch, "report.json");
    Bun.spawnSync([process.execPath, join(root, "scripts/compare-quickjs-guard-trace-wasm.ts"), ...paths, report], { cwd: root });
    return JSON.parse(readFileSync(report, "utf8"));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const reads = "global.get $__memory_base i32.const 256 i32.add i32.load";
const runtime = (size: string) => `(func $JS_NewRuntime2 (result i32) i32.const 1 i32.const 968 i32.add i32.const ${size} i32.add)`;
const retained = `(func $__wrap_bun_core_dispatch (result i32) (local i32 i32)
  global.get $__stack_pointer i32.const 16 i32.sub local.tee 0 global.set $__stack_pointer
  call $bun_core_dispatch local.set 1
  local.get 0 i32.const 16 i32.add global.set $__stack_pointer local.get 1)`;

test("the gate keeps unmodified modules and proven relocations as positive controls", () => {
  expect(compare({ body: reads }, { body: reads }).passed).toBe(true);
  // The referenced object moves 16 bytes behind new data, with the same bytes: a proven relocation.
  const moved = compare({ body: reads }, { body: "global.get $__memory_base i32.const 272 i32.add i32.load", prefix: "N".repeat(16) });
  expect(moved.findings).toEqual([]);
});

test("the gate rejects the review's changed literal, data-only and retained wrapper stack cases", () => {
  expect(compare({ body: "i32.const 256" }, { body: "i32.const 257", data: "B".repeat(64) }).passed).toBe(false);
  expect(compare({ body: "i32.const 256" }, { body: "i32.const 256", data: "B".repeat(64) }).passed).toBe(false);
  const wrapped = compare({ body: "call $bun_core_dispatch" }, { body: "call $__wrap_bun_core_dispatch", wrapper: retained });
  expect(wrapped.passed).toBe(false);
  expect(wrapped.findings.map(finding => finding.kind)).toContain("wrapper");
});

test("the gate rejects changed referenced data, an unproven address and an off-operand runtime size", () => {
  expect(compare({ body: reads }, { body: reads, data: `${"A".repeat(63)}B` }).passed).toBe(false);
  // The same move, but the base is a local nothing proves holds it.
  expect(compare({ body: "i32.const 0 i32.const 256 i32.add i32.load" }, { body: "i32.const 0 i32.const 272 i32.add i32.load", prefix: "N".repeat(16) }).passed).toBe(false);
  expect(compare({ body: "i32.const 0", extra: runtime("968") }, { body: "i32.const 0", extra: runtime("976") }).passed).toBe(false);
});

test("unanchored initialized bytes cannot be replaced by equal bytes at another address", () => {
  const body = "global.get $__memory_base i32.const 256 i32.or i32.load8_u";
  const duplicate = "A".repeat(64) + "\0";
  const changed = "B".repeat(64) + "\0";
  expect(compare({ body, data: duplicate + duplicate }, { body, data: changed + duplicate }).passed).toBe(false);
});

test("the opt-in is the exact value 1 and the glue never takes write's address in a guest", () => {
  expect(glue).toContain('#define TRACE_VARIABLE "BUN_WASM_QUICKJS_STACK_GUARD_TRACE"');
  expect(glue).toContain('if (rt && value && !strcmp(value, "1"))');
  expect(glue).toMatch(/#else\n.*\n#define SINK_WRITE write\n#endif/);
});
