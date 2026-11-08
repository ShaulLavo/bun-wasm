import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

interface StackFrame {
  name: string;
  file: string;
  line: number;
  column: number;
}

const source = readFileSync(new URL("../crates/bunwasm-runtime/src/js/inspect.js", import.meta.url), "utf8");

function inspector(engine: string, hooks: object = {}) {
  const factory: (internal: object) => {
    parseStack(stack: unknown): StackFrame[];
    formatError(error: unknown): string;
  } = runInNewContext(source, {}, { filename: "bun-wasm:inspect" });
  return factory({ native: { engine, preparedSourceName: () => undefined }, ...hooks });
}

// Retained dev failure stack from the 3cd/c276 JSC attempt, not the lost triggering stack.
const retainedStack = `parseJscFrameLine@bun-wasm:inspect:1412:29
parseStack@bun-wasm:inspect:1390:35
formatStack@bun-wasm:stack_trace:1:2215
getStack@/home/user/node_modules/next/dist/compiled/send/index.js:7:3587
depd@/home/user/node_modules/next/dist/compiled/send/index.js:7:878
809@/home/user/node_modules/next/dist/compiled/send/index.js:41:16
__nccwpck_require__@/home/user/node_modules/next/dist/compiled/send/index.js:70:34022
744@/home/user/node_modules/next/dist/compiled/send/index.js:59:11
__nccwpck_require__@/home/user/node_modules/next/dist/compiled/send/index.js:70:34022
@/home/user/node_modules/next/dist/compiled/send/index.js:70:34212
__bunwasm_cjs__@/home/user/node_modules/next/dist/compiled/send/index.js:70:34236
evaluateModule@bun-wasm:bootstrap:604:22
loadModule@bun-wasm:bootstrap:570:21
requireFrom@bun-wasm:bootstrap:632:22
__bunwasm_cjs__@/home/user/node_modules/next/dist/server/serve-static.js:27:61
evaluateModule@bun-wasm:bootstrap:604:22
loadModule@bun-wasm:bootstrap:570:21
requireFrom@bun-wasm:bootstrap:632:22
__bunwasm_cjs__@/home/user/node_modules/next/dist/server/lib/router-server.js:18:29
evaluateModule@bun-wasm:bootstrap:604:22
loadModule@bun-wasm:bootstrap:570:21
requireFrom@bun-wasm:bootstrap:632:22
__bunwasm_cjs__@/home/user/node_modules/next/dist/server/lib/start-server.js:39:30
evaluateModule@bun-wasm:bootstrap:604:22
runMain@bun-wasm:bootstrap:712:21`;

for (const engine of ["jsc", "host", "quickjs"]) {
  test(`${engine} parses retained JSC frames without an ambient native binding`, () => {
    const frames = inspector(engine).parseStack(retainedStack);
    expect(frames).toHaveLength(11);
    expect(frames[0]).toEqual({
      name: "getStack", file: "/home/user/node_modules/next/dist/compiled/send/index.js", line: 7, column: 3587,
    });
    expect(frames.map(frame => frame.name)).toEqual([
      "getStack", "depd", "809", "__nccwpck_require__", "744", "__nccwpck_require__", "<anonymous>", "", "", "", "",
    ]);
  });
}

for (const generated of [false, true]) {
  test(`JSC-style source mapping preserves the ${generated ? "prepared" : "ordinary"} frame contract`, () => {
    const rawFile = "/prepared/module.js";
    const file = "/home/user/source.ts";
    const mappings: unknown[][] = [];
    const lookups: unknown[][] = [];
    const parsed = inspector("host", {
      native: { engine: "host", preparedSourceName: (name: string) => generated && name === rawFile ? file : undefined },
      displayName: () => file,
      mapPosition: (...args: unknown[]) => { mappings.push(args); return [17, 9]; },
      getSourceLine: (...args: unknown[]) => { lookups.push(args); return "  invoke("; },
    }).parseStack(`run@${rawFile}:2:3`);
    expect(parsed).toEqual([{ name: "run", file, line: 17, column: generated ? 9 : 3 }]);
    expect(mappings).toEqual([[generated ? rawFile : file, 2, 3]]);
    expect(lookups).toEqual(generated ? [] : [[file, 17]]);
  });
}

test("formatting retains the original application exception and parsed frames", () => {
  const error = new Error("original application failure");
  error.name = "TypeError";
  error.stack = retainedStack;
  const formatted = inspector("jsc").formatError(error);
  expect(formatted).toContain("TypeError: original application failure");
  expect(formatted).toContain("at getStack (/home/user/node_modules/next/dist/compiled/send/index.js:7:3587)");
  expect(formatted).not.toContain("native is not defined");
  expect(formatted).not.toContain("bun-wasm:inspect");
  expect(error.message).toBe("original application failure");
  expect(error.stack).toBe(retainedStack);
});

const spiderMonkeyStack = `fail@/index.js:5:9
async*__bunwasm_cjs__@/index.js:7:1
callModuleWrapper@bun-wasm:bootstrap:615:22
`;

test("SpiderMonkey maps constructor locations and stops at async allocation ancestry", () => {
  const mappings: unknown[][] = [];
  const lookups: unknown[][] = [];
  const stack = inspector("spidermonkey", {
    mapPosition: (...position: unknown[]) => { mappings.push(position); return [5, 9]; },
    getSourceLine: (...position: unknown[]) => { lookups.push(position); return '  throw new Error("async failure");'; },
  });
  expect(stack.parseStack("fail@/index.js:2:3\nasync*__bunwasm_cjs__@/index.js:7:1")).toEqual([{ name: "fail", file: "/index.js", line: 5, column: 13 }]);
  expect(mappings).toEqual([["/index.js", 2, 3]]);
  expect(lookups).toEqual([["/index.js", 5]]);
  const error = new Error("original rejection");
  error.stack = spiderMonkeyStack;
  expect(stack.formatError(error)).toContain("at fail (/index.js:5:13)");
  expect(stack.formatError(error)).not.toContain("__bunwasm_cjs__");
  expect(error.message).toBe("original rejection");
  expect(error.stack).toBe(spiderMonkeyStack);
});

test("SpiderMonkey retains synchronous CommonJS callers and does not reinterpret ordinary call columns", () => {
  const stack = inspector("spidermonkey", { getSourceLine: () => "function fail() { invoke(); }" });
  expect(stack.parseStack("fail@/index.js:1:24\n__bunwasm_cjs__@/index.js:2:1")).toEqual([
    { name: "fail", file: "/index.js", line: 1, column: 24 },
    { name: "", file: "/index.js", line: 2, column: 1 },
  ]);
});

for (const text of ["  throw newer();", "  throw value;", "", undefined]) {
  test(`SpiderMonkey leaves non-constructor locations unchanged for ${JSON.stringify(text)}`, () => {
    const stack = inspector("spidermonkey", { getSourceLine: () => text });
    expect(stack.parseStack("fail@/index.js:1:9")[0]?.column).toBe(9);
  });
}

for (const engine of ["quickjs", "jsc", "host"]) {
  test(`${engine} does not apply SpiderMonkey constructor or async-ancestry rules`, () => {
    const stack = inspector(engine, { getSourceLine: () => '  throw new Error("async failure");' });
    expect(stack.parseStack(spiderMonkeyStack)).toEqual([
      { name: "fail", file: "/index.js", line: 5, column: 9 },
      { name: "async*__bunwasm_cjs__", file: "/index.js", line: 7, column: 1 },
    ]);
    expect(stack.parseStack("    at fail (/index.js:5:9)")).toEqual([{ name: "fail", file: "/index.js", line: 5, column: 9 }]);
  });
}

test("SpiderMonkey maps anonymous module bodies without inventing a function name", () => {
  expect(inspector("spidermonkey").parseStack("@/entry.mjs:3:1")).toEqual([
    { name: "", file: "/entry.mjs", line: 3, column: 1 },
  ]);
});
