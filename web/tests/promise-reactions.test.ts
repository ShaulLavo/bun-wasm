import { test } from "bun:test";
import assert from "node:assert/strict";
import { observePromise } from "../src/promise-reactions.ts";

const nativeThen = Function.prototype.call.bind(Promise.prototype.then);

test("reaction attachment restores configurable constructor and species descriptors", async () => {
  for (const property of ["constructor", "species"]) {
    let reads = 0;
    const promise = Promise.resolve(1);
    const get = () => { reads++; throw new Error(`observed ${property}`); };
    const constructor = property === "species" ? { value: { get [Symbol.species]() { return get(); } }, configurable: true } : { get, configurable: true };
    // defineProperty returns the same fulfilled promise, which is observed below.
    void Object.defineProperty(promise, "constructor", constructor);
    const before = Object.getOwnPropertyDescriptor(promise, "constructor");
    const observed = observePromise(promise, value => assert.equal(value, 1));
    assert.deepEqual(Object.getOwnPropertyDescriptor(promise, "constructor"), before);
    await observed;
    assert.equal(reads, 0);
  }
});

test("reaction attachment avoids a patched intrinsic species getter", async () => {
  const promise = Promise.resolve(1);
  const descriptor = Object.getOwnPropertyDescriptor(Promise, Symbol.species);
  assert.ok(descriptor);
  let reads = 0;
  let observed: Promise<unknown>;
  try {
    Object.defineProperty(Promise, Symbol.species, { configurable: true, get() { reads++; throw new Error("global species"); } });
    observed = observePromise(promise, value => assert.equal(value, 1));
  } finally {
    Object.defineProperty(Promise, Symbol.species, descriptor);
  }
  await observed;
  assert.equal(reads, 0);
  assert.equal(Object.hasOwn(promise, "constructor"), false);
});

test("modifiable existing constructors work on locked or non-extensible promises", async () => {
  const writable = Promise.resolve(1);
  // defineProperty and preventExtensions return the same fulfilled promises, observed in the loop.
  void Object.defineProperty(writable, "constructor", { value: {}, writable: true });
  const sealed = Promise.resolve(2);
  void Object.defineProperty(sealed, "constructor", { configurable: true, get() { throw new Error("getter"); } });
  void Object.preventExtensions(sealed);
  for (const promise of [writable, sealed]) {
    const before = Object.getOwnPropertyDescriptor(promise, "constructor");
    await observePromise(promise, () => undefined);
    assert.deepEqual(Object.getOwnPropertyDescriptor(promise, "constructor"), before);
  }
});



test("deleted intrinsic species is safe on frozen and non-extensible promises", async () => {
  const before = Object.getOwnPropertyDescriptor(Promise, Symbol.species);
  assert.ok(before);
  try {
    Reflect.deleteProperty(Promise, Symbol.species);
    await observePromise(Object.freeze(Promise.resolve(1)), value => assert.equal(value, 1));
    await observePromise(Object.preventExtensions(Promise.resolve(2)), value => assert.equal(value, 2));
  } finally {
    Object.defineProperty(Promise, Symbol.species, before);
  }
});

test("frozen intrinsic constructor is safe without temporary mutation", async () => {
  const promise = Promise.resolve(1);
  // defineProperty returns the same fulfilled promise, which is observed below.
  void Object.defineProperty(promise, "constructor", { value: Promise, writable: false, configurable: false });
  const before = Object.getOwnPropertyDescriptor(promise, "constructor");
  await observePromise(promise, value => assert.equal(value, 1));
  assert.deepEqual(Object.getOwnPropertyDescriptor(promise, "constructor"), before);
});

test("ordinary frozen promises need no constructor mutation", async () => {
  const promise = Object.freeze(Promise.resolve(1));
  await observePromise(promise, value => assert.equal(value, 1));
  assert.equal(Object.hasOwn(promise, "constructor"), false);
});

test("locked accessors report the browser limitation without invoking getters", () => {
  const promise = Promise.resolve(1);
  let reads = 0;
  // defineProperty returns the same fulfilled promise; observePromise must refuse it.
  void Object.defineProperty(promise, "constructor", { get() { reads++; throw new Error("user getter"); } });
  assert.throws(() => observePromise(promise), /browser engine cannot observe.*non-configurable constructor accessor/i);
  assert.equal(reads, 0);
});

test("native reactions retain rejection identity without reading public then", async () => {
  const reason = new Error("original");
  const promise = Promise.reject(reason);
  const handled = nativeThen(promise, undefined, () => undefined);
  let reads = 0;
  // defineProperty returns the same promise; `handled` already owns its rejection.
  void Object.defineProperty(promise, "constructor", { configurable: true, get() { reads++; throw new Error("constructor"); } });
  void Object.defineProperty(promise, "then", { get() { reads++; throw new Error("then"); } });
  await observePromise(promise, undefined, error => assert.equal(error, reason));
  await handled;
  assert.equal(reads, 0);
});

test("reaction attachment preserves native job ordering and accessor identity", async () => {
  const order: string[] = [];
  let reads = 0;
  const value = { get then() { reads++; return undefined; } };
  const promise = Promise.resolve(value);
  const observed = observePromise(promise, received => { order.push("observed"); assert.equal(received, value); });
  const control = nativeThen(promise, () => order.push("native"));
  queueMicrotask(() => order.push("microtask"));
  await observed;
  await control;
  assert.deepEqual(order, ["observed", "native", "microtask"]);
  assert.equal(reads, 1);
  assert.equal(Object.hasOwn(promise, "constructor"), false);
});

test("constructor restoration also runs when native attachment rejects a receiver", () => {
  const fake = Object.create(Promise.prototype);
  assert.throws(() => observePromise(fake), TypeError);
  assert.equal(Object.hasOwn(fake, "constructor"), false);
});


test("frozen intrinsic Promise.prototype is safe", async () => {
  Object.freeze(Promise.prototype);
  const promise = Object.freeze(Promise.resolve(1));
  await observePromise(promise, value => assert.equal(value, 1));
});

test("immutable unsafe species and frozen inherited constructors report zero getter reads", () => {
  let reads = 0;
  const readOnly = Promise.resolve(1);
  const constructor = Object.freeze({ get [Symbol.species]() { reads++; throw new Error("species"); } });
  // defineProperty returns the same fulfilled promise; observePromise must refuse it.
  void Object.defineProperty(readOnly, "constructor", { value: constructor });
  assert.throws(() => observePromise(readOnly), /read-only constructor with unsafe species/);
  const prototype = Object.freeze(Object.create(Promise.prototype, { constructor: { get() { reads++; throw new Error("inherited"); } } }));
  const locked = Object.preventExtensions(Object.setPrototypeOf(Promise.resolve(1), prototype));
  assert.throws(() => observePromise(locked), /non-extensible promise with unsafe constructor or species/);
  assert.equal(reads, 0);
});

test("a constructor proxy whose traps throw cannot escape reaction attachment", async () => {
  const promise = Promise.resolve(1);
  const hostile = new Proxy(function () {}, {
    getOwnPropertyDescriptor() { throw new Error("descriptor trap"); },
    getPrototypeOf() { throw new Error("prototype trap"); },
    get() { throw new Error("get trap"); },
  });
  // defineProperty returns the same fulfilled promise, which is observed below.
  void Object.defineProperty(promise, "constructor", { value: hostile, configurable: true, writable: true });
  const observed = observePromise(promise, value => assert.equal(value, 1));
  await observed;
  assert.equal(Object.getOwnPropertyDescriptor(promise, "constructor")?.value, hostile);
});
