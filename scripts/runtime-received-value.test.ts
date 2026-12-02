import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { inspect } from "node:util";
import { runInNewContext } from "node:vm";

// Characterizes the "Received ..." suffix of ERR_INVALID_ARG_TYPE in the
// assert, util and events polyfills. They share one formatter; each module
// keeps its own object inspector and negative-zero policy.

type Factory = (internal: unknown) => unknown;
type Inspector = (value: unknown, options?: object) => string;
type Outcome = { kind: "received"; text: string } | { kind: "thrown"; value: unknown };

const directory = new URL("../crates/bunwasm-runtime/src/js/", import.meta.url);
const transpiler = new Bun.Transpiler({ loader: "ts" });

function evaluate(name: string): Factory {
  const source = readFileSync(new URL(`${name}.ts`, directory), "utf8");
  const context: { factory?: unknown; process: NodeJS.Process } = { process };
  runInNewContext(transpiler.transformSync(`globalThis.factory = ${source}`), context);
  if (typeof context.factory !== "function") throw new Error(`Missing factory in ${name}.ts`);
  return context.factory as Factory;
}

// Polyfills not named in `modules` load from source, so the shared formatter is the real one.
function load(name: string, nodeInspect: Inspector, modules: Record<string, unknown> = {}): unknown {
  const loaded = new Map<string, unknown>();
  const internal = {
    eventTargets: { isTarget: () => false },
    require(dependency: string): unknown {
      if (dependency === "inspect") return { nodeInspect };
      if (Object.hasOwn(modules, dependency)) return modules[dependency];
      if (!loaded.has(dependency)) loaded.set(dependency, evaluate(dependency)(internal));
      return loaded.get(dependency);
    },
  };
  return evaluate(name)(internal);
}

// Returns the text after "Received ", or the non-ERR_INVALID_ARG_TYPE value thrown.
function received(subject: string, fn: () => unknown): Outcome {
  try {
    fn();
  } catch (error) {
    // The polyfills run in another realm, so their TypeError fails `instanceof Error`.
    const { code, message } = Object(error) as { code?: unknown; message?: unknown };
    if (code !== "ERR_INVALID_ARG_TYPE") return { kind: "thrown", value: error };
    const text = String(message);
    if (!text.startsWith(subject)) throw new Error(`Unexpected message: ${text}`);
    return { kind: "received", text: text.slice(subject.length) };
  }
  throw new Error("Expected an invalid argument error");
}

type Describe = (value: unknown) => Outcome;

function assertModule(nodeInspect: Inspector): Describe {
  const util = load("util", nodeInspect);
  const assert = load("assert", nodeInspect, { util, partial_assert: { create: () => () => {} } }) as { match(text: string, pattern: unknown): void };
  return value => received('The "regexp" argument must be an instance of RegExp. Received ', () => assert.match("", value));
}

function utilModule(nodeInspect: Inspector): Describe {
  const util = load("util", nodeInspect) as { callbackify(value: unknown): unknown; stripVTControlCharacters(value: unknown): string };
  return value => {
    if (typeof value === "function") return received('The "str" argument must be of type string. Received ', () => util.stripVTControlCharacters(value));
    return received('The "original" argument must be of type function. Received ', () => util.callbackify(value));
  };
}

function eventsModule(nodeInspect: Inspector): Describe {
  const EventEmitter = load("events", nodeInspect) as { listenerCount(emitter: unknown, name: string): number };
  return value => received('The "emitter" argument must be an instance of EventEmitter or EventTarget. Received ', () => EventEmitter.listenerCount(value, "event"));
}

const modules: Record<string, (nodeInspect: Inspector) => Describe> = { assert: assertModule, util: utilModule, events: eventsModule };

function named() {}
class Widget {}
const nested = Object.assign(Object.create(null), { child: { value: 1 } });

const shared: [string, unknown, string][] = [
  ["null", null, "null"],
  ["undefined", undefined, "undefined"],
  ["named function", named, "function named"],
  ["anonymous function", (() => () => {})(), "function "],
  ["zero", 0, "type number (0)"],
  ["fraction", 1.5, "type number (1.5)"],
  ["NaN", NaN, "type number (NaN)"],
  ["short string", "abc", "type string ('abc')"],
  ["quoted string", "it's", 'type string ("it\'s")'],
  ["28-character string", "a".repeat(28), `type string ('${"a".repeat(28)}')`],
  ["long string", "b".repeat(29), `type string ('${"b".repeat(25)}...')`],
  ["long quoted string", `'${"c".repeat(30)}`, `type string ("'${"c".repeat(24)}...")`],
  ["bigint", 10n, "type bigint (10n)"],
  ["symbol", Symbol("s"), "type symbol (Symbol(s))"],
  ["boolean", true, "type boolean (true)"],
  ["plain object", {}, "an instance of Object"],
  ["array", [1], "an instance of Array"],
  ["class instance", new Widget(), "an instance of Widget"],
  ["constructor getter", { get constructor() { return Widget; } }, "an instance of Widget"],
];

for (const [name, create] of Object.entries(modules)) {
  const describe = create(inspect);
  for (const [label, value, text] of shared) {
    test(`${name} describes ${label}`, () => {
      expect(describe(value)).toEqual({ kind: "received", text });
    });
  }

  test(`${name} preserves a thrown constructor getter's identity`, () => {
    const failure = new Error("constructor getter");
    expect(describe({ get constructor() { throw failure; } })).toEqual({ kind: "thrown", value: failure });
  });
}

test("negative zero keeps each module's policy", () => {
  expect(assertModule(inspect)(-0)).toEqual({ kind: "received", text: "type number (0)" });
  expect(utilModule(inspect)(-0)).toEqual({ kind: "received", text: "type number (-0)" });
  expect(eventsModule(inspect)(-0)).toEqual({ kind: "received", text: "type number (-0)" });
});

test("objects without a named constructor use each module's inspector options", () => {
  const calls: [string, unknown, unknown][] = [];
  for (const [name, create] of Object.entries(modules)) {
    const describe = create((value, options) => {
      calls.push([name, value, options]);
      return `<${name}>`;
    });
    expect(describe(nested)).toEqual({ kind: "received", text: `<${name}>` });
  }
  expect(calls.map(([name, value]) => [name, value === nested])).toEqual([["assert", true], ["util", true], ["events", true]]);
  expect(calls[0]![2]).toEqual({ depth: -1 });
  expect(calls[1]![2]).toMatchObject({ depth: -1 });
  expect(calls[2]![2]).toBeUndefined();
  expect(assertModule(inspect)(nested)).toEqual({ kind: "received", text: inspect(nested, { depth: -1 }) });
  expect(utilModule(inspect)(nested)).toEqual({ kind: "received", text: inspect(nested, { depth: -1 }) });
  expect(eventsModule(inspect)(nested)).toEqual({ kind: "received", text: inspect(nested) });
});

test("inspector failure propagates in assert and util and falls back to String in events", () => {
  const failure = new Error("inspector");
  const failing: Inspector = () => { throw failure; };
  const shown = Object.assign(Object.create(null), { toString: () => "shown" });
  expect(assertModule(failing)(shown)).toEqual({ kind: "thrown", value: failure });
  expect(utilModule(failing)(shown)).toEqual({ kind: "thrown", value: failure });
  expect(eventsModule(failing)(shown)).toEqual({ kind: "received", text: "shown" });
});
