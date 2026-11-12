// Source-only checks for the QuickJS stack guard trace diagnostic (docs/bun-patches/quickjs-stack-guard-trace.md).
// The native host controls are scripts/check-quickjs-stack-guard-trace.ts, run by the engine crate's
// native contract test; the Wasm comparison is scripts/compare-quickjs-guard-trace-wasm.ts.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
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

test("the opt-in is the exact value 1 and the glue never takes write's address in a guest", () => {
  expect(glue).toContain('#define TRACE_VARIABLE "BUN_WASM_QUICKJS_STACK_GUARD_TRACE"');
  expect(glue).toContain('if (rt && value && !strcmp(value, "1"))');
  expect(glue).toMatch(/#else\n.*\n#define SINK_WRITE write\n#endif/);
});
