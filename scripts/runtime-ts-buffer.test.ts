import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runInNewContext } from "node:vm";
import ts from "typescript-api";

const root = resolve(import.meta.dir, "..");
const scratch = mkdtempSync(join(tmpdir(), "bun-wasm-ts-buffer-"));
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

test("Buffer erasure retains TypeScript token positions and error constructors", () => {
  const text = readFileSync(path, "utf8");
  expect(emitted.split("\n")).toHaveLength(text.split("\n").length);
  for (const token of ["\"use strict\"", "new Ctor(message)", "throw invalidArgType(", "throw outOfRange(", "class FastBuffer", "return Buffer.from("]) {
    let cursor = text.indexOf(token);
    expect(cursor).toBeGreaterThanOrEqual(0);
    while (cursor !== -1) {
      expect(emitted.slice(cursor, cursor + token.length)).toBe(token);
      cursor = text.indexOf(token, cursor + token.length);
    }
  }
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
