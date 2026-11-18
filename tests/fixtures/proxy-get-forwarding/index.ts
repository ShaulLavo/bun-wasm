function equal(actual: unknown, expected: unknown, name: string): void {
  if (!Object.is(actual, expected)) throw new Error(`${name}: ${String(actual)} !== ${String(expected)}`);
}

function throws(action: () => unknown, type: ErrorConstructor, name: string): Error {
  try { action(); } catch (error) {
    if (error instanceof type) return error;
    throw error;
  }
  throw new Error(`${name} did not throw ${type.name}`);
}

function chain<T extends object>(target: T, depth: number): T {
  for (let i = 0; i < depth; i++) target = new Proxy(target, {});
  return target;
}

function receivers(): void {
  const target = { get value(): unknown { return this; } };
  const receiver = { explicit: true };
  for (const depth of [1, 2, 50]) {
    const proxy = chain(target, depth);
    equal(proxy.value, proxy, `receiver ${depth}`);
    equal(Reflect.get(proxy, "value", receiver), receiver, `explicit receiver ${depth}`);
    equal(Reflect.get(proxy, "value", 7), 7, `primitive receiver ${depth}`);
  }
  const inner = chain(target, 3);
  let outer: typeof target;
  const trapped = new Proxy(inner, { get(actualTarget, key, actualReceiver) {
    equal(actualTarget, inner, "trap target");
    equal(actualReceiver, outer, "trap receiver");
    return Reflect.get(actualTarget, key, actualReceiver);
  } });
  outer = chain(trapped, 4);
  equal(outer.value, outer, "middle trap result");
  console.log("receivers and middle trap");
}

function handlerOrder(): void {
  const log: string[] = [];
  let target = { value: 9 };
  for (let i = 0; i < 4; i++) {
    const id = i;
    target = new Proxy(target, { get get() { log.push(String(id)); return undefined; } });
  }
  equal(target.value, 9, "ordered value");
  equal(log.join(","), "3,2,1,0", "handler lookup order");
  const handler = new Proxy({}, { get(_target, key) { log.push(String(key)); return undefined; } });
  equal(chain(new Proxy({ value: 10 }, handler), 3).value, 10, "proxy handler value");
  equal(log.at(-1), "get", "proxy handler key");
  const marker = new Error("lookup marker");
  const throwing = chain(new Proxy({ value: 1 }, { get get(): undefined { throw marker; } }), 5);
  equal(throws(() => throwing.value, Error, "handler exception"), marker, "handler exception identity");
  console.log("handler lookup order and exceptions");
}

function mutation(): void {
  const handler: ProxyHandler<{ value: number }> = {};
  const inner = new Proxy({ value: 1 }, handler);
  const outer = chain(inner, 3);
  const read = () => outer.value;
  equal(read(), 1, "cached missing trap");
  handler.get = () => 2;
  equal(read(), 2, "added trap");
  handler.get = () => 3;
  equal(read(), 3, "replaced trap");
  delete handler.get;
  equal(read(), 1, "removed trap");
  let lookups = 0;
  const mutating = new Proxy(inner, { get get() {
    lookups++;
    handler.get = () => lookups + 10;
    return undefined;
  } });
  equal(mutating.value, 11, "mutated future handler");
  equal(mutating.value, 12, "mutated future handler again");
  delete handler.get;
  console.log("repeated reads invalidate handler caches");
}

function revoked(): void {
  const inner = Proxy.revocable({ value: 1 }, {});
  const outer = chain(inner.proxy, 3);
  inner.revoke();
  const directError = throws(() => inner.proxy.value, TypeError, "direct revoked");
  equal(throws(() => outer.value, TypeError, "middle revoked").message, directError.message, "revoked text");
  const deeper = Proxy.revocable({ value: 2 }, {});
  const revoker = new Proxy(deeper.proxy, { get get() { deeper.revoke(); Bun.gc(true); return undefined; } });
  throws(() => chain(revoker, 3).value, TypeError, "deeper revoked during lookup");
  let revokeOuter = () => {};
  const past = new Proxy({ value: 3 }, { get get() { revokeOuter(); Bun.gc(true); return undefined; } });
  const passed = Proxy.revocable(past, {});
  revokeOuter = passed.revoke;
  equal(passed.proxy.value, 3, "already passed proxy revoked");
  throws(() => passed.proxy.value, TypeError, "next read sees revocation");
  console.log("per-target revocation");
}

function selfRevokingHandler(target: object): ProxyHandler<object> {
  return { get get() {
    const receiverProbe = chain({ value: 13 }, 40);
    equal(receiverProbe.value, 13, "nested handler read");
    selfRevoke();
    Bun.gc(true);
    return function (this: unknown, actualTarget: object, key: PropertyKey, receiver: unknown) {
      equal(this, savedHandler, "revoked handler remains trap this");
      equal(actualTarget, target, "self-revoked target");
      equal(key, "value", "self-revoked key");
      equal(receiver, savedReceiver, "self-revoked receiver");
      Bun.gc(true);
      equal(chain({ value: 14 }, 40).value, 14, "nested trap read");
      return 15;
    };
  } };
}

let selfRevoke = () => {};
let savedHandler: ProxyHandler<object> | undefined;
let savedReceiver: object;

function revocationRoots(): void {
  const target = Object.defineProperty({}, "value", { configurable: false, writable: false, value: 15 });
  savedHandler = selfRevokingHandler(target);
  const revocable = Proxy.revocable(target, savedHandler);
  selfRevoke = revocable.revoke;
  savedReceiver = chain(revocable.proxy, 40);
  equal(Reflect.get(savedReceiver, "value"), 15, "self-revoked fresh trap");
  savedHandler = undefined;
  throws(() => Reflect.get(savedReceiver, "value"), TypeError, "self revoked afterward");
  console.log("revocation, fresh traps and nested GC");
}

function invariants(): void {
  const frozen = Object.defineProperty({}, "value", { value: 17, writable: false, configurable: false });
  equal(Reflect.get(chain(frozen, 3), "value"), 17, "forwarded invariant");
  const wrong = chain(new Proxy(frozen, { get: () => 18 }), 3);
  throws(() => Reflect.get(wrong, "value"), TypeError, "data invariant");
  const absent = Object.defineProperty({}, "value", { get: undefined, configurable: false });
  const wrongAccessor = chain(new Proxy(absent, { get: () => 18 }), 3);
  throws(() => Reflect.get(wrongAccessor, "value"), TypeError, "accessor invariant");
  equal(Reflect.get(chain(new Proxy(absent, { get: () => undefined }), 3), "value"), undefined, "getter-less invariant");
  equal(Reflect.get(chain(new Proxy(frozen, { get: () => 17 }), 3), "value"), 17, "matching invariant");
  const nan = Object.defineProperty({}, "value", { value: NaN, writable: false, configurable: false });
  equal(Reflect.get(chain(new Proxy(nan, { get: () => NaN }), 3), "value"), NaN, "SameValue NaN");
  const zero = Object.defineProperty({}, "value", { value: -0, writable: false, configurable: false });
  throws(() => Reflect.get(chain(new Proxy(zero, { get: () => 0 }), 3), "value"), TypeError, "SameValue signed zero");
  console.log("trap-level target invariants");
}

function keysAndCallables(): void {
  const symbol = Symbol("key");
  const target = { [symbol]: 20, 0: 21 };
  const forwarded = chain(target, 5);
  equal(forwarded[symbol], 20, "symbol forwarding");
  equal(forwarded[0], 21, "index forwarding");
  const seen: PropertyKey[] = [];
  const trapped = chain(new Proxy(target, { get(actualTarget, key, receiver) {
    seen.push(key);
    return Reflect.get(actualTarget, key, receiver);
  } }), 5);
  equal(trapped[symbol], 20, "symbol trap");
  equal(trapped[0], 21, "index trap");
  equal(seen[0], symbol, "symbol identity");
  equal(seen[1], "0", "index trap string");
  function callable() { return 22; }
  Object.defineProperty(callable, "value", { get() { return this; } });
  const proxy = chain(callable, 50);
  equal(Reflect.get(proxy, "value"), proxy, "callable receiver");
  equal(proxy(), 22, "callable invocation");
  equal(Reflect.get(forwarded, "missing"), undefined, "missing property");
  throws(() => Reflect.get(new Proxy({}, { get: 1 as never }), "value"), TypeError, "noncallable trap");
  console.log("symbols, indices and callable targets");
}

function nativeReentry(): void {
  let calls = 0;
  const target = { get value() {
    calls++;
    Bun.gc(true);
    return chain({ value: 23 }, 50).value;
  } };
  const outer = chain(target, 50);
  equal(outer.value, 23, "nested native getter");
  equal(outer.value, 23, "repeated nested native getter");
  equal(calls, 2, "getter called once per read");
  const marker = new Error("getter marker");
  const failing = chain({ get value(): number { throw marker; } }, 50);
  equal(throws(() => failing.value, Error, "getter exception"), marker, "getter exception identity");
  equal(outer.value, 23, "getter exception recovery");
  console.log("nested native getter and trap reentry");
}

function stackRecovery(): void {
  const deep = chain({ value: 24 }, 200000);
  for (let i = 0; i < 2; i++) {
    throws(() => deep.value, RangeError, "200000-deep forwarding");
    equal(chain({ value: 25 }, 50).value, 25, "post-overflow recovery");
  }
  console.log("200000-deep caught RangeError and recovery");
}

receivers();
handlerOrder();
mutation();
revoked();
revocationRoots();
invariants();
keysAndCallables();
nativeReentry();
stackRecovery();
console.log("continued");
