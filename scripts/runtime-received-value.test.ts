import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { inspect } from "node:util";
import { createContext, runInContext } from "node:vm";
import { bootstrapFixture } from "./fixtures/whole-bootstrap";

// Characterizes the "Received ..." suffix of ERR_INVALID_ARG_TYPE in the
// assert, util and events polyfills. They share one formatter; each module
// keeps its own object inspector and negative-zero policy.

type Factory = (internal: unknown) => unknown;
type Inspector = (value: unknown, options?: object) => string;
type Outcome = { kind: "received"; text: string } | { kind: "thrown"; value: unknown };

const directory = new URL("../crates/bunwasm-runtime/src/js/", import.meta.url);
const transpiler = new Bun.Transpiler({ loader: "ts" });

type Realm = { factory?: unknown; process: NodeJS.Process };

function evaluate(realm: Realm, name: string): Factory {
  const source = readFileSync(new URL(`${name}.ts`, directory), "utf8");
  runInContext(transpiler.transformSync(`globalThis.factory = ${source}`), realm);
  if (typeof realm.factory !== "function") throw new Error(`Missing factory in ${name}.ts`);
  return realm.factory as Factory;
}

// All polyfills share one guest realm, as in the runtime; `setup` runs there first.
// Polyfills not named in `modules` load from source, so the shared formatter is the real one.
function load(name: string, nodeInspect: Inspector, modules: Record<string, unknown> = {}, setup = ""): unknown {
  const realm = createContext({ process }) as Realm;
  // The originals bootstrap.js captures before user code runs.
  const stringIntrinsics = runInContext("({ slice: Function.prototype.call.bind(String.prototype.slice), indexOf: Function.prototype.call.bind(String.prototype.indexOf) })", realm) as unknown;
  runInContext(setup, realm);
  const loaded = new Map<string, unknown>();
  const internal: Record<string, unknown> = {
    primordials: { Boolean },
    eventTargets: { isTarget: () => false },
    stringIntrinsics,
    require(dependency: string): unknown {
      if (dependency === "inspect") return { nodeInspect };
      if (Object.hasOwn(modules, dependency)) return modules[dependency];
      if (!loaded.has(dependency)) loaded.set(dependency, evaluate(realm, dependency)(internal));
      return loaded.get(dependency);
    },
  };
  // As bootstrap.js does, before any consumer loads.
  internal.describeReceived = (evaluate(realm, "received_value")(internal) as { describeReceived: unknown }).describeReceived;
  return evaluate(realm, name)(internal);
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

function assertModule(nodeInspect: Inspector, setup = ""): Describe {
  const util = load("util", nodeInspect, {}, setup);
  const assert = load("assert", nodeInspect, { util, partial_assert: { create: () => () => {} } }, setup) as { match(text: string, pattern: unknown): void };
  return value => received('The "regexp" argument must be an instance of RegExp. Received ', () => assert.match("", value));
}

function utilModule(nodeInspect: Inspector, setup = ""): Describe {
  const util = load("util", nodeInspect, {}, setup) as { callbackify(value: unknown): unknown; stripVTControlCharacters(value: unknown): string };
  return value => {
    if (typeof value === "function") return received('The "str" argument must be of type string. Received ', () => util.stripVTControlCharacters(value));
    return received('The "original" argument must be of type function. Received ', () => util.callbackify(value));
  };
}

function eventsModule(nodeInspect: Inspector, setup = ""): Describe {
  const EventEmitter = load("events", nodeInspect, {}, setup) as { listenerCount(emitter: unknown, name: string): number };
  return value => received('The "emitter" argument must be an instance of EventEmitter or EventTarget. Received ', () => EventEmitter.listenerCount(value, "event"));
}

// A thrown value must reach the test as the same object, not an equal copy.
function expectThrown(outcome: Outcome, failure: unknown): void {
  expect(outcome.kind).toBe("thrown");
  if (outcome.kind === "thrown") expect(outcome.value).toBe(failure);
}

const modules: Record<string, (nodeInspect: Inspector, setup?: string) => Describe> = { assert: assertModule, util: utilModule, events: eventsModule };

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
    expectThrown(describe({ get constructor() { throw failure; } }), failure);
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
  expectThrown(assertModule(failing)(shown), failure);
  expectThrown(utilModule(failing)(shown), failure);
  expect(eventsModule(failing)(shown)).toEqual({ kind: "received", text: "shown" });
});

// The guest can replace Object.is; the negative-zero check must only consult it for numbers.
const numbersOnlyObjectIs = `{
  const is = Object.is;
  Object.is = (left, right) => {
    if (typeof left !== "number") throw new Error("Object.is saw a non-number");
    return is(left, right);
  };
}`;

for (const [name, create] of Object.entries(modules)) {
  test(`${name} consults a replaced Object.is only for numbers`, () => {
    const describe = create(inspect, numbersOnlyObjectIs);
    for (const [, value, text] of shared) expect(describe(value)).toEqual({ kind: "received", text });
  });
}

// Through the real bootstrap: the formatter is resolved before user code runs, so replacing the
// Map methods behind lazy polyfill loading, or the String methods it uses, cannot change the error.
// assert.throws, not assert.match: match's RegExp check loads util before any error exists.
test("replaced Map and String prototype methods cannot replace ERR_INVALID_ARG_TYPE", () => {
  const state = bootstrapFixture();
  const quoted = `'${"q".repeat(30)}`;
  const outcomes = state.evaluate(`(() => {
    const util = runtime.builtin("node:util");
    const EventEmitter = runtime.builtin("node:events");
    const assert = runtime.builtin("node:assert");
    const originals = [Map.prototype.has, Map.prototype.get, Map.prototype.set, String.prototype.slice, String.prototype.indexOf];
    const sentinel = name => function () { throw new Error("replaced " + name); };
    Map.prototype.has = sentinel("Map.prototype.has");
    Map.prototype.get = sentinel("Map.prototype.get");
    Map.prototype.set = sentinel("Map.prototype.set");
    String.prototype.slice = sentinel("String.prototype.slice");
    String.prototype.indexOf = sentinel("String.prototype.indexOf");
    const outcome = fn => { try { fn(); return "no error"; } catch (error) { return [error.code, error.message]; } };
    try {
      return [
        outcome(() => util.callbackify(${JSON.stringify(quoted)})),
        outcome(() => EventEmitter.listenerCount(${JSON.stringify(quoted)}, "event")),
        outcome(() => assert.throws(${JSON.stringify(quoted)})),
      ];
    } finally {
      [Map.prototype.has, Map.prototype.get, Map.prototype.set, String.prototype.slice, String.prototype.indexOf] = originals;
    }
  })()`);
  const shown = `type string ("'${"q".repeat(24)}...")`;
  expect(outcomes).toEqual([
    ["ERR_INVALID_ARG_TYPE", `The "original" argument must be of type function. Received ${shown}`],
    ["ERR_INVALID_ARG_TYPE", `The "emitter" argument must be an instance of EventEmitter or EventTarget. Received ${shown}`],
    ["ERR_INVALID_ARG_TYPE", `The "fn" argument must be of type function. Received ${shown}`],
  ]);
});
