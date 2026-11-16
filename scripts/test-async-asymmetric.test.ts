import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { types } from "node:util";
import { runInThisContext } from "node:vm";

const runtime = new URL("../crates/bunwasm-runtime/src/js/", import.meta.url);
const fixture = new URL("../tests/fixtures/test-async-asymmetric/", import.meta.url);
const transpiler = new Bun.Transpiler({ loader: "ts" });

function expression(source: string) {
  return runInThisContext(`(function () {${transpiler.transformSync(`return (\n${source}\n)`)}\n})()`);
}

function factory(name: string) {
  return expression(readFileSync(new URL(name, runtime), "utf8").replace(/;\s*$/, ""));
}

test("async asymmetric comparisons through the actual util and expect factories", async () => {
  const support = factory("test_matchers.ts")({
    isPromise: types.isPromise,
    promiseThen: (promise: Promise<unknown>, fulfilled: (value: unknown) => unknown, rejected?: (value: unknown) => unknown) =>
      Promise.prototype.then.call(promise, fulfilled, rejected),
  });
  const modules = { inspect: { bunInspect: Bun.inspect }, test_matchers: support };
  const util = factory("util.ts")({ isPromise: types.isPromise, require: (name: keyof typeof modules) => modules[name] });
  const extensions = factory("test_extensions.ts")({ require: (name: keyof typeof modules) => modules[name] });
  const available = { ...modules, util, test_extensions: extensions };
  const { exports } = factory("bun_test.js")({
    native: {}, fakeTimers: { api: {} }, require: (name: keyof typeof available) => available[name],
  });
  const source = readFileSync(new URL("index.ts", fixture), "utf8").replace(/^import[^\n]+\n/, "");
  const run = expression(`(async (expect, Bun, console) => {${source}\n})`);
  const lines: string[] = [];
  try {
    await run(exports.expect, { deepEquals: util.bunDeepEquals }, { log: (line: string) => lines.push(line) });
  } catch (cause) {
    throw new Error(lines.join("\n"), { cause });
  }
  expect(lines.join("\n") + "\n").toBe(readFileSync(new URL("expected.txt", fixture), "utf8"));
});
