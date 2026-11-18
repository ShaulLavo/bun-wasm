import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runInNewContext } from "node:vm";
import ts from "typescript-api";

const root = resolve(import.meta.dir, "..");
const scratch = mkdtempSync(join(process.env.RUNNER_TEMP ?? process.env.TMPDIR ?? tmpdir(), "bun-wasm-ts-buffer-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const path = join(root, "crates/bunwasm-runtime/src/js/buffer.ts");
const output = join(scratch, "buffer.js");
const result = Bun.spawnSync(["node", join(root, "scripts/transpile-runtime.ts"), path, output]);
if (result.exitCode !== 0) throw new Error(result.stderr.toString());
const emitted = readFileSync(output, "utf8");

const originalFingerprint = "2c19a7ac2d175944dbd0ff3806537b61633184f96050ac51d8ea103497369f0c";
const bindingNames: Record<string, Record<string, string>> = {
  adjustOffset: { normalizedOffset: "offset" },
  fillImpl: { validatedStart: "start", validatedStop: "stop" },
  bidirectionalIndexOf: { numericOffset: "offset" },
};

function runtimeFingerprint(text: string) {
  const source = ts.createSourceFile("buffer.js", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const bindings: string[] = [];
  function visit(node: ts.Node, file: ts.SourceFile, scope = ""): unknown {
    if (ts.isFunctionDeclaration(node)) scope = node.name?.text ?? "";
    if (ts.isParenthesizedExpression(node)) return visit(node.expression, file, scope);
    const declaration = ts.isVariableStatement(node) && node.declarationList.declarations.length === 1
      ? node.declarationList.declarations[0] : undefined;
    const renamed = bindingNames[scope];
    const target = declaration && ts.isIdentifier(declaration.name) && renamed?.[declaration.name.text];
    if (target && declaration?.initializer) {
      bindings.push(`${scope}.${declaration.name.getText(file)}`);
      const assignment = ts.createSourceFile("binding.js", `${target} = ${declaration.initializer.getText(file)};`, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
      return visit(assignment.statements[0], assignment, scope);
    }
    const children = node.getChildren(file);
    const text = ts.isIdentifier(node) ? renamed?.[node.text] ?? node.text : node.getText(file);
    return children.length ? [node.kind, children.map(child => visit(child, file, scope))] : [node.kind, text];
  }
  return { hash: createHash("sha256").update(JSON.stringify(visit(source, source))).digest("hex"), bindings, source };
}

test("Buffer retains its original factory AST except four approved pure numeric bindings", () => {
  const { hash, bindings, source } = runtimeFingerprint(emitted);
  // ac43127c's original fingerprint stays fixed. Only these local declaration/assignment forms differ.
  expect(hash).toBe(originalFingerprint);
  expect(bindings).toEqual([
    "adjustOffset.normalizedOffset", "fillImpl.validatedStart", "fillImpl.validatedStop", "bidirectionalIndexOf.numericOffset",
  ]);
  expect(source.statements).toHaveLength(1);
});

test("Buffer AST controls reject unapproved operation and native-lookup changes", () => {
  expect(runtimeFingerprint(emitted.replace("ab.byteLength - offset", "ab.byteLength + offset")).hash).not.toBe(originalFingerprint);
  expect(runtimeFingerprint(emitted.replace("Math.trunc", "Math.floor")).hash).not.toBe(originalFingerprint);
  expect(runtimeFingerprint(emitted.replace("codes.subarray(i, i + CHUNK)", "codes.subarray(0, i + CHUNK)")).hash).not.toBe(originalFingerprint);
});

function tokenPositions(source: ts.SourceFile) {
  const positions = new Set<string>();
  function visit(node: ts.Node) {
    const children = node.getChildren(source);
    if (children.length > 0) { children.forEach(visit); return; }
    if (node.kind > ts.SyntaxKind.LastToken) return;
    const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
    positions.add(JSON.stringify([line, character, node.kind, node.getText(source)]));
  }
  visit(source);
  return positions;
}

test("Buffer erasure retains TypeScript token positions and error constructors", () => {
  const text = readFileSync(path, "utf8");
  expect(emitted.split("\n")).toHaveLength(text.split("\n").length);
  const typed = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const runtime = ts.createSourceFile(output, emitted, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const sourceTokens = tokenPositions(typed);
  const runtimeTokens = tokenPositions(runtime);
  expect(runtimeTokens.size).toBeGreaterThan(8000);
  for (const token of runtimeTokens) expect(sourceTokens.has(token)).toBe(true);
  class ReplacementTypeError extends TypeError {}
  const factory: (internal: { require(name: string): unknown }) => { Buffer: typeof Buffer } = runInNewContext(emitted, {
    TextEncoder, TextDecoder, Uint8Array, TypeError: ReplacementTypeError,
  }, { filename: "bun-wasm:buffer" });
  const module = factory({ require: () => ({ nodeInspect: String }) });
  let caught: unknown;
  try { Reflect.apply(module.Buffer.from, module.Buffer, [1]); } catch (error) { caught = error; }
  expect(caught).toBeInstanceOf(ReplacementTypeError);
  if (!(caught instanceof Error)) throw new Error("Expected the replacement error");
  expect(caught.stack).toContain("bun-wasm:buffer");
  expect("code" in caught && caught.code).toBe("ERR_INVALID_ARG_TYPE");
});

function loadModule(globals: Record<string, unknown> = {}) {
  const factory: unknown = runInNewContext(emitted, {
    TextEncoder, TextDecoder, ArrayBuffer, SharedArrayBuffer, Uint8Array, DataView, ...globals,
  });
  if (typeof factory !== "function") throw new Error("Buffer factory missing");
  const module: unknown = Reflect.apply(factory, undefined, [{ require: () => ({ nodeInspect: String }) }]);
  if (typeof module !== "object" || module === null) throw new Error("Buffer exports missing");
  return module;
}

function loadBuffer(globals?: Record<string, unknown>) {
  const module = loadModule(globals);
  if (!("Buffer" in module)) throw new Error("Buffer export missing");
  if (typeof module.Buffer !== "function") throw new Error("Buffer is not callable");
  return module.Buffer;
}

const testedBuffer = loadBuffer();
function invoke(receiver: object, name: string, args: unknown[]) {
  const method: unknown = Reflect.get(receiver, name);
  if (typeof method !== "function") throw new Error(`${name} is not callable`);
  const result: unknown = Reflect.apply(method, receiver, args);
  return result;
}

function bytesFrom(input: unknown, offset?: unknown, length?: unknown) {
  const bytes = invoke(testedBuffer, "from", [input, offset, length]);
  if (!(bytes instanceof Uint8Array)) throw new Error("Buffer.from did not return bytes");
  return bytes;
}

function allocate(length: number) {
  const bytes = invoke(testedBuffer, "alloc", [length]);
  if (!(bytes instanceof Uint8Array)) throw new Error("Buffer.alloc did not return bytes");
  return bytes;
}

function caughtBy(run: () => unknown) {
  try { run(); } catch (error) { return error; }
  throw new Error("Expected an exception");
}

test("Buffer unary coercions retain valueOf receiver and offset-before-length order", () => {
  const reads: string[] = [];
  const offset = { valueOf() { expect(this).toBe(offset); reads.push("offset"); return 2; } };
  const length = { valueOf() { expect(this).toBe(length); reads.push("length"); return 3; } };
  const bytes = bytesFrom(new ArrayBuffer(8), offset, length);
  expect([bytes.byteOffset, bytes.length]).toEqual([2, 3]);
  expect(reads).toEqual(["offset", "length"]);
  const integers = allocate(8);
  expect(invoke(integers, "writeUInt8", ["255", 0])).toBe(1);
  expect(invoke(integers, "writeUInt8", [{ valueOf() { return 12; } }, 1])).toBe(2);
  expect(Array.from(integers.subarray(0, 2))).toEqual([255, 12]);
  expect(invoke(integers, "writeFloatLE", [{ valueOf() { return 1.5; } }, 2])).toBe(6);
  expect(invoke(integers, "readFloatLE", [2])).toBe(1.5);
  expect(bytesFrom(new ArrayBuffer(8), "2", "3").length).toBe(3);
});

test("Buffer unary coercions retain Symbol.toPrimitive hint, getter count and receiver", () => {
  const reads: string[] = [];
  const input = {
    get [Symbol.toPrimitive]() {
      reads.push("get");
      return function (this: unknown, hint: string) { expect(this).toBe(input); reads.push(hint); return 2; };
    },
  };
  expect(bytesFrom(new ArrayBuffer(8), input, input).length).toBe(2);
  expect(reads).toEqual(["get", "number", "get", "number"]);
  const bytes = allocate(8);
  expect(invoke(bytes, "writeUInt8", [input, 0])).toBe(1);
  expect(invoke(bytes, "writeFloatLE", [input, 1])).toBe(5);
  expect(reads).toEqual(["get", "number", "get", "number", "get", "number", "get", "number"]);
  expect(bytes[0]).toBe(2);
  expect(invoke(bytes, "readFloatLE", [1])).toBe(2);
});

for (const value of [1n, Symbol("byte")]) {
  test(`Buffer unary coercions reject ${typeof value} without Number substitution`, () => {
    const bytes = allocate(8);
    const calls = [
      () => bytesFrom(new ArrayBuffer(8), value),
      () => bytesFrom(new ArrayBuffer(8), 0, value),
      () => invoke(bytes, "writeUInt8", [value, 0]),
      () => invoke(bytes, "writeFloatLE", [value, 0]),
    ];
    for (const run of calls) expect(String(caughtBy(run))).toStartWith("TypeError:");
  });
}

test("Buffer preserves thrown coercion getter identity", () => {
  const sentinel = new Error("coercion getter");
  const input = { get [Symbol.toPrimitive]() { throw sentinel; } };
  const bytes = allocate(8);
  expect(caughtBy(() => bytesFrom(new ArrayBuffer(8), input))).toBe(sentinel);
  expect(caughtBy(() => bytesFrom(new ArrayBuffer(8), 0, input))).toBe(sentinel);
  expect(caughtBy(() => invoke(bytes, "writeUInt8", [input, 0]))).toBe(sentinel);
  expect(caughtBy(() => invoke(bytes, "writeFloatLE", [input, 0]))).toBe(sentinel);
});

test("Buffer.from repeats Symbol.toPrimitive reads and keeps the method receiver", () => {
  let reads = 0;
  const input = {
    get [Symbol.toPrimitive]() {
      reads++;
      return function (this: unknown, hint: string) { expect(this).toBe(input); expect(hint).toBe("string"); return "ok"; };
    },
  };
  expect(Array.from(bytesFrom(input))).toEqual([111, 107]);
  expect(reads).toBe(2);
  const sentinel = new Error("second getter");
  const changing = {
    get [Symbol.toPrimitive]() { if (++reads === 4) throw sentinel; return () => "not called"; },
  };
  expect(caughtBy(() => bytesFrom(changing))).toBe(sentinel);
  expect(reads).toBe(4);
});

test("Buffer.from preserves changing array-like lengths and native element coercion", () => {
  let reads = 0;
  const element = { valueOf() { expect(this).toBe(element); return 257; } };
  const input = { get length() { return ++reads === 4 ? "3" : 2; }, 0: element, 1: "258" };
  expect(Array.from(bytesFrom(input))).toEqual([1, 2, 0]);
  expect(reads).toBe(5);
  const sentinel = new Error("second length getter");
  reads = 0;
  expect(caughtBy(() => bytesFrom({ get length() { if (++reads === 2) throw sentinel; return 2; } }))).toBe(sentinel);
  expect(reads).toBe(2);
});

test("Buffer.fill retains its approved native bitwise coercion", () => {
  const bytes = allocate(2);
  let calls = 0;
  const input = { [Symbol.toPrimitive](hint: string) { expect(this).toBe(input); expect(hint).toBe("number"); calls++; return 258; } };
  expect(invoke(bytes, "fill", [input])).toBe(bytes);
  expect(Array.from(bytes)).toEqual([2, 2]);
  expect(calls).toBe(1);
  for (const value of [1n, Symbol("fill")]) expect(String(caughtBy(() => invoke(bytes, "fill", [value])))).toStartWith("TypeError:");
  const sentinel = new Error("fill getter");
  expect(caughtBy(() => invoke(bytes, "fill", [{ get [Symbol.toPrimitive]() { throw sentinel; } }]))).toBe(sentinel);
});

test("Buffer native constructor bridge covers numeric and shared-buffer overloads", () => {
  expect(allocate(0).length).toBe(0);
  expect(allocate(3.75).length).toBe(3);
  const ordinary = new ArrayBuffer(8);
  const shared = new SharedArrayBuffer(8);
  for (const memory of [ordinary, shared]) {
    const bytes = bytesFrom(memory, 2, 3);
    expect(bytes.buffer).toBe(memory);
    expect([bytes.byteOffset, bytes.length]).toEqual([2, 3]);
    bytes[0] = 42;
    expect(new Uint8Array(memory)[2]).toBe(42);
    expect(bytesFrom(memory).length).toBe(8);
    expect(bytesFrom(memory, NaN).byteOffset).toBe(0);
    expect(bytesFrom(memory, 1.75, 2.75).byteOffset).toBe(1);
    expect(bytesFrom(memory, 1.75, 2.75).length).toBe(2);
    expect(String(caughtBy(() => bytesFrom(memory, -1)))).toStartWith("RangeError:");
    expect(String(caughtBy(() => bytesFrom(memory, Infinity)))).toStartWith("RangeError:");
  }
  const prototype: unknown = Reflect.get(testedBuffer, "prototype");
  if (typeof prototype !== "object" || prototype === null) throw new Error("Buffer prototype missing");
  expect(String(caughtBy(() => Reflect.get(prototype, "length")))).toStartWith("TypeError:");
});


test("Buffer.from preserves five length reads, index reads and native element coercion order", () => {
  const events: string[] = [];
  let reads = 0;
  const element = { get valueOf() { events.push("get:valueOf"); return function (this: unknown) { expect(this).toBe(element); events.push("call:valueOf"); return 257; }; } };
  const input = new Proxy({ get length() { return ++reads === 4 ? "3" : 2; }, 0: element, 1: "258" }, {
    get(target, key, receiver) { events.push(`input:${String(key)}`); return Reflect.get(target, key, receiver); },
  });
  expect(Array.from(bytesFrom(input))).toEqual([1, 2, 0]);
  expect(events).toEqual([
    "input:valueOf", "input:valueOf", "input:length", "input:length", "input:length", "input:length", "input:length",
    "input:0", "get:valueOf", "call:valueOf", "input:1",
  ]);
});

test("Buffer.from forwards the fourth length observation into the native constructor unchanged", () => {
  const memory = new ArrayBuffer(3);
  const cases: [unknown, number[]][] = [[undefined, []], [null, []], [false, []], [true, [7]], ["3", [7, 0, 0]], [["8", "9"], [7, 9]], [memory, [7, 0, 0]]];
  for (const [fourth, expected] of cases) {
    let reads = 0;
    const bytes = bytesFrom({ get length() { ++reads; return reads === 4 ? fourth : reads === 5 && expected.length === 0 ? 0 : 1; }, 0: 7 });
    expect(Array.from(bytes)).toEqual(expected);
    expect(reads).toBe(5);
    if (fourth === memory) expect(bytes.buffer).toBe(memory);
  }
  for (const fourth of [1n, Symbol("length")]) {
    let reads = 0;
    expect(String(caughtBy(() => bytesFrom({ get length() { return ++reads === 4 ? fourth : 1; } })))).toStartWith("TypeError:");
    expect(reads).toBe(4);
  }
});

test("Buffer.from attempts the second Symbol.toPrimitive read without validating or caching it", () => {
  let reads = 0;
  const changing = { get [Symbol.toPrimitive]() { return ++reads === 1 ? () => "unused" : 0; } };
  const error = caughtBy(() => bytesFrom(changing));
  expect(String(error)).toStartWith("TypeError:");
  expect(String(error)).toContain("value[Symbol.toPrimitive]");
  expect(reads).toBe(2);
});

function throwingPrimitive(sentinel: unknown) {
  return { get [Symbol.toPrimitive]() { throw sentinel; } };
}

function expectIdenticalThrow(input: unknown, sentinel: unknown) {
  const bytes = allocate(8);
  const operations = [
    () => bytesFrom(new ArrayBuffer(8), input), () => bytesFrom(new ArrayBuffer(8), 0, input),
    () => invoke(bytes, "writeUInt8", [input, 0]), () => invoke(bytes, "writeFloatLE", [input, 0]),
    () => invoke(bytes, "fill", [input]), () => invoke(bytes, "slice", [input]), () => invoke(bytes, "indexOf", [0, input]),
  ];
  for (const run of operations) expect(caughtBy(run)).toBe(sentinel);
}

test("Buffer propagates falsy coercion, repeated getter and native element exceptions by identity", () => {
  for (const sentinel of [undefined, null, false, 0, ""]) {
    expectIdenticalThrow({ get [Symbol.toPrimitive]() { throw sentinel; } }, sentinel);
    let reads = 0;
    const primitive = { get [Symbol.toPrimitive]() { if (++reads === 2) throw sentinel; return () => "unused"; } };
    expect(caughtBy(() => bytesFrom(primitive))).toBe(sentinel);
    expect(reads).toBe(2);
    expect(caughtBy(() => bytesFrom({ length: 1, 0: { valueOf() { throw sentinel; } } }))).toBe(sentinel);
  }
});

test("Buffer.from propagates every one of its five length getter failures unchanged", () => {
  for (const failAt of [1, 2, 3, 4, 5]) {
    let reads = 0;
    const sentinel = { failAt };
    const input = { get length() { if (++reads === failAt) throw sentinel; return 1; }, 0: 1 };
    expect(caughtBy(() => bytesFrom(input))).toBe(sentinel);
    expect(reads).toBe(failAt);
  }
  for (const value of [1n, Symbol("element")]) expect(String(caughtBy(() => bytesFrom({ length: 1, 0: value })))).toStartWith("TypeError:");
});

test("Buffer.fill derives numeric ranges at the original uses without coercing invalid inputs", () => {
  const bytes = allocate(4);
  const untouched = { get valueOf() { throw new Error("range must not coerce"); } };
  const error = caughtBy(() => invoke(bytes, "fill", [1, untouched]));
  expect(String(error)).toStartWith("TypeError:");
  expect(String(error)).not.toContain("range must not coerce");
  for (const value of [1n, Symbol("range"), null, false]) {
    expect(String(caughtBy(() => invoke(bytes, "fill", [1, value])))).toStartWith("TypeError:");
    expect(String(caughtBy(() => invoke(bytes, "fill", [1, 0, value])))).toStartWith("TypeError:");
  }
  expect(invoke(bytes, "fill", [true, 1, 3])).toBe(bytes);
  expect(Array.from(bytes)).toEqual([0, 1, 1, 0]);
  expect(invoke(bytes, "fill", ["a", "utf8"])).toBe(bytes);
  expect(Array.from(bytes)).toEqual([97, 97, 97, 97]);
});

test("Buffer search keeps its three native coercions and optional offset semantics", () => {
  const bytes = bytesFrom([97, 98, 99, 100, 97]);
  const hints: string[] = [];
  const input = { [Symbol.toPrimitive](hint: string) { expect(this).toBe(input); hints.push(hint); return hints.length === 3 ? 3 : 0; } };
  expect(invoke(bytes, "indexOf", [97, input])).toBe(4);
  expect(hints).toEqual(["number", "number", "number"]);
  expect(invoke(bytes, "indexOf", [97])).toBe(0);
  expect(invoke(bytes, "lastIndexOf", [97])).toBe(4);
  expect(invoke(bytes, "indexOf", ["a", "utf8"])).toBe(0);
  expect(invoke(bytes, "indexOf", [97, null])).toBe(0);
  for (const value of [1n, Symbol("offset")]) expect(String(caughtBy(() => invoke(bytes, "indexOf", [97, value])))).toStartWith("TypeError:");
});

test("Buffer slice performs Math.trunc lookup and coercion at each original call", () => {
  const events: string[] = [];
  const math = new Proxy(Math, {
    get(target, key, receiver) {
      if (key !== "trunc") return Reflect.get(target, key, receiver);
      events.push("get:trunc");
      return function (this: unknown, value: unknown) { expect(this).toBe(math); events.push("call:trunc"); return Reflect.apply(Math.trunc, Math, [value]); };
    },
  });
  const buffer = loadBuffer({ Math: math });
  const bytes = invoke(buffer, "from", [[1, 2, 3, 4]]);
  if (!(bytes instanceof Uint8Array)) throw new Error("Expected bytes");
  const start = { valueOf() { expect(this).toBe(start); events.push("start"); return 1.75; } };
  const end = { [Symbol.toPrimitive](hint: string) { expect(this).toBe(end); expect(hint).toBe("number"); events.push("end"); return 3.5; } };
  const sliced = invoke(bytes, "slice", [start, end]);
  if (!(sliced instanceof Uint8Array)) throw new Error("Expected slice bytes");
  expect(Array.from(sliced)).toEqual([2, 3]);
  expect(events).toEqual(["get:trunc", "call:trunc", "start", "get:trunc", "call:trunc", "end"]);
  expect(sliced.buffer).toBe(bytes.buffer);
  for (const value of [1n, Symbol("slice")]) expect(String(caughtBy(() => invoke(bytes, "slice", [value])))).toStartWith("TypeError:");
  const empty = invoke(bytes, "slice", ["1.5", "3.5"]);
  if (!(empty instanceof Uint8Array)) throw new Error("Expected string-coerced slice");
  expect(Array.from(empty)).toEqual([2, 3]);
});

function charCodeFunction(events: string[], index: number) {
  function code(...values: number[]) { return Reflect.apply(String.fromCharCode, undefined, values); }
  Object.defineProperty(code, "apply", {
    configurable: true,
    get() {
      events.push(`get:apply:${index}`);
      return function (this: unknown, receiver: unknown, values: Uint8Array | Uint16Array) {
        expect(this).toBe(code); expect(receiver).toBe(null); events.push(`call:apply:${index}:${values.length}`);
        return Reflect.apply(Function.prototype.apply, code, [receiver, values]);
      };
    },
  });
  return code;
}

test("Buffer char-code chunks repeat String.fromCharCode and apply lookups in order", () => {
  const events: string[] = [];
  let index = 0;
  const string = new Proxy(String, {
    get(target, key, receiver) {
      if (key !== "fromCharCode") return Reflect.get(target, key, receiver);
      events.push(`get:fromCharCode:${++index}`);
      return charCodeFunction(events, index);
    },
  });
  const buffer = loadBuffer({ String: string });
  expect(events).toEqual([]);
  const bytes = invoke(buffer, "alloc", [4097, 65]);
  if (!(bytes instanceof Uint8Array)) throw new Error("Expected bytes");
  expect(invoke(bytes, "toString", ["latin1"])).toBe("A".repeat(4097));
  expect(events).toEqual(["get:fromCharCode:1", "get:apply:1", "call:apply:1:4096", "get:fromCharCode:2", "get:apply:2", "call:apply:2:1"]);
});

test("Buffer native base64 functions receive unknown inputs and propagate native errors", () => {
  const module = loadModule({ atob, btoa });
  for (const [name, encoded, expected] of [["atob", "YQ==", "a"], ["btoa", "a", "YQ=="]]) {
    const hints: string[] = [];
    const input = { [Symbol.toPrimitive](hint: string) { expect(this).toBe(input); hints.push(hint); return encoded; } };
    expect(invoke(module, name, [input])).toBe(expected);
    expect(hints).toEqual(["string"]);
    for (const sentinel of [undefined, null, false, 0, ""]) {
      expect(caughtBy(() => invoke(module, name, [throwingPrimitive(sentinel)]))).toBe(sentinel);
    }
  }
  expect(invoke(module, "btoa", [1n])).toBe("MQ==");
  expect(String(caughtBy(() => invoke(module, "btoa", [Symbol("base64")])))).toStartWith("TypeError:");
  expect(String(caughtBy(() => invoke(module, "atob", [Symbol("base64")])))).toStartWith("TypeError:");
});

test("Buffer copyBytesFrom preserves actual view lookup order, receivers and species", () => {
  const events: string[] = [];
  const view = new Uint8Array([1, 2, 3, 4]);
  Object.defineProperty(view, "length", { get() { events.push("get:length"); return "2"; } });
  Object.defineProperty(view, "subarray", {
    get() {
      events.push("get:subarray");
      return function (this: unknown, start: number, end: number) { expect(this).toBe(view); events.push(`call:subarray:${start}:${end}`); return Reflect.apply(Uint8Array.prototype.subarray, view, [start, end]); };
    },
  });
  const constructor = Object.defineProperty({}, Symbol.species, { get() { events.push("get:species"); return Uint16Array; } });
  Object.defineProperty(view, "constructor", { get() { events.push("get:constructor"); return constructor; } });
  const copied = invoke(testedBuffer, "copyBytesFrom", [view]);
  if (!(copied instanceof Uint8Array)) throw new Error("Expected copy bytes");
  expect(Array.from(copied)).toEqual([1, 2, 3, 4]);
  expect(events).toEqual(["get:length", "get:subarray", "get:length", "get:length", "call:subarray:0:2", "get:constructor", "get:species"]);
});

test("Buffer copyBytesFrom's original guard does not prove typed-array methods exist", () => {
  const foreign: unknown = runInNewContext("new DataView(new ArrayBuffer(4))");
  expect(ArrayBuffer.isView(foreign)).toBe(true);
  expect(foreign instanceof DataView).toBe(false);
  expect(String(caughtBy(() => invoke(testedBuffer, "copyBytesFrom", [foreign])))).toStartWith("TypeError:");
  const view = new Uint8Array(2);
  Object.defineProperty(view, "subarray", { value: false });
  expect(ArrayBuffer.isView(view)).toBe(true);
  expect(String(caughtBy(() => invoke(testedBuffer, "copyBytesFrom", [view])))).toStartWith("TypeError:");
  for (const sentinel of [undefined, null, false, 0, ""]) {
    const throwing = new Uint8Array(2);
    Object.defineProperty(throwing, "subarray", { get() { throw sentinel; } });
    expect(caughtBy(() => invoke(testedBuffer, "copyBytesFrom", [throwing]))).toBe(sentinel);
  }
});

function checkBufferContract(source: string) {
  const probe = join(scratch, "contract.ts");
  const config = join(scratch, "contract.json");
  writeFileSync(probe, source);
  writeFileSync(config, JSON.stringify({
    extends: join(root, "crates/bunwasm-runtime/tsconfig.json"), include: [],
    files: [join(root, "crates/bunwasm-runtime/src/js/buffer_types.d.ts"), probe],
  }));
  return Bun.spawnSync([join(root, "web/node_modules/.bin/tsc"), "-p", config]);
}

test("Buffer contracts accept unknown numeric inputs without claiming they are numbers", () => {
  const result = checkBufferContract('declare const buffer: BunWasm.BufferMethods; declare const value: unknown; buffer.writeUIntLE(value, 0, 1); buffer.writeFloatLE(value); buffer.fill(value, value, value); buffer.indexOf(value, value); buffer.lastIndexOf(value, value); buffer.includes(value, value); buffer.slice(value, value); declare const shape: object; const input: BunWasm.BufferObject = shape; declare const Ctor: BunWasm.BufferArrayConstructor; new Ctor(3); new Ctor(new SharedArrayBuffer(8), 2, 3);');
  expect(result.stdout.toString()).toBe("");
  expect(result.exitCode).toBe(0);
});

const rejectedContracts: [string, string, string][] = [
  ["unknown length as a number", 'declare const input: BunWasm.BufferObject; const length: number = input.length;', "TS2322"],
  ["unknown Symbol.toPrimitive as callable", 'declare const input: BunWasm.BufferObject; input[Symbol.toPrimitive]("string");', "TS2571"],
  ["object constructor input", 'declare const Ctor: BunWasm.BufferArrayConstructor; new Ctor({ valueOf() { return 2; } });', "TS2353"],
  ["string constructor offset", 'declare const Ctor: BunWasm.BufferArrayConstructor; new Ctor(new ArrayBuffer(4), "2");', "TS2345"],
  ["prototype as an instance", 'declare const prototype: BunWasm.BufferPropertyTable; const bytes: Uint8Array = prototype;', "TS2322"],
  ["unknown property as a method", 'declare const prototype: BunWasm.BufferPropertyTable; prototype.readUInt8();', "TS18046"],
];
for (const [name, source, diagnostic] of rejectedContracts) {
  test(`Buffer contracts reject ${name}`, () => {
    const result = checkBufferContract(source);
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout.toString()).toContain(diagnostic);
  });
}
