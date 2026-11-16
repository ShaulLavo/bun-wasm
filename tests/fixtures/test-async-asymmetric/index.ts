import { expect } from "bun:test";

function asymmetric(name: string, ...args: unknown[]): unknown {
  const matcher: unknown = Reflect.get(expect, name);
  if (typeof matcher !== "function") throw new Error(`missing ${name}`);
  return Reflect.apply(matcher, expect, args);
}

function inverted(name: string, ...args: unknown[]): unknown {
  const matcher: unknown = Reflect.get(expect.not, name);
  if (typeof matcher !== "function") throw new Error(`missing inverted ${name}`);
  return Reflect.apply(matcher, expect.not, args);
}

const events: string[] = [];
const original = new Error("asymmetric rejection");
expect.extend({
  asyncValue(value, expected) {
    events.push(`start ${String(value)}`);
    return Promise.resolve().then(() => {
      events.push(`end ${String(value)}`);
      return { pass: Object.is(value, expected) };
    });
  },
  syncValue(value, expected) { return { pass: Object.is(value, expected) }; },
  rejectedValue() { return Promise.reject(original); },
  thrownValue() { throw original; },
  timerValue() {
    events.push("matcher");
    return new Promise(resolve => setTimeout(() => { events.push("timer"); resolve({ pass: true }); }, 0));
  },
  thenableValue() {
    return { pass: true, get then() { throw new Error("plain thenable adopted"); } };
  },
});

const cases: [string, () => unknown][] = [
  ["synchronous returns", () => {
    expect(expect(1).toEqual(asymmetric("syncValue", 1))).toBeUndefined();
    expect(expect({ value: 1 }).toEqual({ value: asymmetric("syncValue", 1) })).toBeUndefined();
    expect(Bun.deepEquals({ value: 1 }, { value: 1 })).toBe(true);
    expect(Bun.deepEquals(1, asymmetric("asyncValue", 1))).toBe(false);
  }],
  ["direct and negated settlement", async () => {
    await expect(1).toEqual(asymmetric("asyncValue", 1));
    await expect(0).not.toEqual(asymmetric("asyncValue", 1));
    await expect(0).toEqual(inverted("asyncValue", 1));
    await expect(1).not.toEqual(inverted("asyncValue", 1));
  }],
  ["async after-call order", () => {
    events.length = 0;
    events.push("before");
    const result = expect(1).toEqual(asymmetric("asyncValue", 1));
    events.push("after");
    expect(result).toBeUndefined();
    expect(events).toEqual(["before", "start 1", "end 1", "after"]);
  }],
  ["timer after-call order", () => {
    events.length = 0;
    events.push("before");
    const result = expect(1).toEqual(asymmetric("timerValue"));
    events.push("after");
    expect(result).toBeUndefined();
    expect(events).toEqual(["before", "matcher", "timer", "after"]);
  }],
  ["nested order and single getter reads", async () => {
    events.length = 0;
    await expect({
      get a() { events.push("get a"); return 1; },
      get b() { events.push("get b"); return 2; },
    }).toEqual({ a: asymmetric("asyncValue", 1), b: asymmetric("asyncValue", 2) });
    expect(events).toEqual(["get a", "start 1", "end 1", "get b", "start 2", "end 2"]);
  }],
  ["short circuit", async () => {
    events.length = 0;
    await expect({
      get a() { events.push("get a"); return 0; },
      get b() { throw new Error("short circuit read"); },
    }).not.toEqual({ a: asymmetric("asyncValue", 1), b: asymmetric("asyncValue", 2) });
    expect(events).toEqual(["get a", "start 0", "end 0"]);
  }],
  ["missing keys and sparse arrays", async () => {
    events.length = 0;
    await expect({}).not.toEqual({ missing: asymmetric("asyncValue", undefined) });
    expect(events).toEqual([]);
    await expect(Array(1)).toEqual([asymmetric("asyncValue", undefined)]);
    events.length = 0;
    await expect(Array(1)).not.toStrictEqual([asymmetric("asyncValue", undefined)]);
    expect(events).toEqual([]);
  }],
  ["maps sets and cycles", async () => {
    await expect(new Map([["value", 1]])).toEqual(new Map([["value", asymmetric("asyncValue", 1)]]));
    await expect(new Set([1, 2])).toEqual(new Set([asymmetric("asyncValue", 2), asymmetric("asyncValue", 1)]));
    const received: { value: number; self?: unknown } = { value: 1 }; received.self = received;
    const expected: { value: unknown; self?: unknown } = { value: asymmetric("asyncValue", 1) }; expected.self = expected;
    await expect(received).toEqual(expected);
  }],
  ["containing and property callers", async () => {
    await expect({ value: 1, extra: true }).toEqual(expect.objectContaining({ value: asymmetric("asyncValue", 1) }));
    await expect([0, 1]).toEqual(expect.arrayContaining([asymmetric("asyncValue", 1)]));
    await expect({ value: 1, extra: true }).toMatchObject({ value: asymmetric("asyncValue", 1) });
    await expect([{ value: 1 }]).toContainEqual({ value: asymmetric("asyncValue", 1) });
    await expect({ value: 1 }).toHaveProperty("value", asymmetric("asyncValue", 1));
    await expect(Promise.resolve({ value: 1 })).resolves.toEqual({ value: asymmetric("asyncValue", 1) });
  }],
  ["rejection wrapping and cleanup", async () => {
    let caught: unknown;
    try { await expect({ value: 1 }).toEqual({ value: asymmetric("rejectedValue") }); } catch (error) { caught = error; }
    if (!(caught instanceof Error)) throw new Error("missing matcher rejection wrapper");
    expect(caught).not.toBe(original);
    expect(caught.message).toBe("Matcher `rejectedValue` returned a promise that rejected");
    expect("cause" in caught).toBe(false);
    try { expect(1).toEqual(asymmetric("thrownValue")); } catch (error) { caught = error; }
    expect(caught).toBe(original);
    await expect({ value: 1 }).toEqual({ value: asymmetric("asyncValue", 1) });
  }],
  ["plain thenables and intrinsic reactions", async () => {
    expect(expect(1).toEqual(asymmetric("thenableValue"))).toBeUndefined();
    const promise = Promise.resolve({ pass: true });
    Object.defineProperty(promise, "then", { get() { throw new Error("promise then read"); } });
    expect.extend({ intrinsicValue: () => promise });
    await expect(1).toEqual(asymmetric("intrinsicValue"));
    await expect(1).toEqual(asymmetric("intrinsicValue"));
  }],
  ["reentrant comparisons", async () => {
    expect.extend({ reentrantValue(value) {
      return Promise.resolve().then(async () => {
        await expect({ inner: value }).toEqual({ inner: asymmetric("asyncValue", value) });
        return { pass: true };
      });
    } });
    await expect({ value: 1 }).toEqual({ value: asymmetric("reentrantValue") });
  }],
];

let failures = 0;
for (const [name, run] of cases) {
  try { await run(); console.log(`PASS ${name}`); }
  catch (error) { failures++; console.log(`FAIL ${name}: ${String(error)}`); }
}
if (failures) throw new Error(`${failures} async asymmetric regressions`);
