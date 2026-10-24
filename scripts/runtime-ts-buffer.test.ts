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

test("Buffer retains its original classic-script factory AST and strict directive", () => {
  const source = ts.createSourceFile("buffer.js", emitted, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  function visit(node: ts.Node): unknown {
    if (ts.isParenthesizedExpression(node)) return visit(node.expression);
    const children = node.getChildren(source);
    return children.length ? [node.kind, children.map(visit)] : [node.kind, node.getText(source)];
  }
  const hash = createHash("sha256").update(JSON.stringify(visit(source))).digest("hex");
  // Original buffer.js at approved PR140 ac43127c. Only redundant expression parentheses are ignored.
  expect(hash).toBe("2c19a7ac2d175944dbd0ff3806537b61633184f96050ac51d8ea103497369f0c");
  expect(source.statements).toHaveLength(1);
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

function loadBuffer() {
  const factory: unknown = runInNewContext(emitted, {
    TextEncoder, TextDecoder, ArrayBuffer, SharedArrayBuffer, Uint8Array, DataView,
  });
  if (typeof factory !== "function") throw new Error("Buffer factory missing");
  const module: unknown = Reflect.apply(factory, undefined, [{ require: () => ({ nodeInspect: String }) }]);
  if (typeof module !== "object" || module === null || !("Buffer" in module)) throw new Error("Buffer export missing");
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

test("Buffer.fill keeps the unapproved native bitwise coercion boundary observable", () => {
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
  const result = checkBufferContract('declare const buffer: BunWasm.BufferMethods; declare const value: unknown; buffer.writeUIntLE(value, 0, 1); buffer.writeFloatLE(value); buffer.fill(value); declare const Ctor: BunWasm.BufferArrayConstructor; new Ctor(3); new Ctor(new SharedArrayBuffer(8), 2, 3);');
  expect(result.stdout.toString()).toBe("");
  expect(result.exitCode).toBe(0);
});

const rejectedContracts: [string, string, string][] = [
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
