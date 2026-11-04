import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import inventory from "./c1-producer-inputs.json";

const builder = readFileSync(new URL("./build-wasi-sysroot.ts", import.meta.url), "utf8");
const overlays = ["include/c++", "include/wasm32-wasip1/noeh", "lib/wasm32-wasip1/noeh"];

test("the C1 sysroot inventory follows the exact approved product's builder", () => {
  expect(inventory.source.head).toBe("ffbccf9a4bdf9628a75d751b0160ce79ba842ce0");
  expect(createHash("sha256").update(builder).digest("hex")).toBe("f6d0ac07456bc1f715efa892e39f3a6ba5b13b0f4203e142a4e1f7aed8728f5c");
  const declarations = Array.from(builder.matchAll(/const overlays = (\[[^\]]+\]);/g), match => JSON.parse(match[1] ?? "null"));
  expect(declarations).toEqual([overlays, overlays]);
});

test("C1 requires the maintained SDK 34 noeh C++ overlays and both archives", () => {
  expect(inventory.sysrootPaths.toSorted()).toEqual([
    "bun-wasm-sysroot.json", "include", "lib/wasm32-wasip1/libc.a",
  ].concat(overlays.filter(path => path.startsWith("include/")), [
    "lib/wasm32-wasip1/noeh/libc++.a", "lib/wasm32-wasip1/noeh/libc++abi.a",
  ]).sort());
  expect(inventory.sysrootPaths).not.toContain("lib/wasm32-wasip1/libc++.a");
  expect(inventory.sysrootPaths).not.toContain("lib/wasm32-wasip1/libc++abi.a");
});
