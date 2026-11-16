import { addAbortListener, EventEmitter, getEventListeners, listenerCount, once } from "node:events";

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

function same(actual: unknown, expected: unknown, message: string) {
  check(actual === expected, message);
}

function throwsTypeError(run: () => unknown) {
  try { run(); } catch (error) { check(error instanceof TypeError, "TypeError identity"); return; }
  throw new Error("Expected TypeError");
}

const target = new EventTarget();
function listener(this: EventTarget, event: Event) { same(this, target, "function receiver"); same(event.target, target, "event target"); }
const object = { handleEvent(this: unknown) { same(this, object, "object receiver"); } };
target.addEventListener("value", listener);
target.addEventListener("value", listener);
target.addEventListener("value", listener, true);
target.addEventListener("value", object);
const initial = getEventListeners(target, "value");
same(initial.length, 3, "duplicate/capture identity");
same(initial[0], listener, "original function");
same(initial[1], listener, "original capture function");
same(initial[2], object, "original object");
initial.length = 0;
same(getEventListeners(target, "value").length, 3, "fresh snapshot");
same(listenerCount(target, "value"), 3, "static target count");
target.dispatchEvent(new Event("value"));
target.removeEventListener("value", listener);
same(listenerCount(target, "value"), 2, "remove capture false");
target.removeEventListener("value", listener, true);
same(getEventListeners(target, "value")[0], object, "remove capture true");
target.removeEventListener("value", object);
same(listenerCount(target, "value"), 0, "empty count");
console.log("identity, capture, duplicates, receiver and fresh snapshots");

let handleReads = 0;
const dynamic = { get handleEvent() { handleReads++; return function (this: unknown) { same(this, dynamic, "dynamic object receiver"); }; } };
target.addEventListener("object", dynamic);
same(handleReads, 0, "handleEvent is not read during registration");
target.dispatchEvent(new Event("object"));
same(handleReads, 1, "handleEvent is read once per delivery");
target.removeEventListener("object", dynamic);
console.log("listener object getter is resolved once at delivery");

const reentrant = new EventTarget();
const calls: string[] = [];
const removed = () => calls.push("removed");
const late = () => calls.push("late");
reentrant.addEventListener("value", () => { calls.push("first"); reentrant.removeEventListener("value", removed); reentrant.addEventListener("value", late); }, { once: true });
reentrant.addEventListener("value", removed);
reentrant.addEventListener("value", () => { calls.push("once"); reentrant.dispatchEvent(new Event("value")); }, { once: true });
reentrant.dispatchEvent(new Event("value"));
same(calls.join(","), "first,once,late", "live removal and reentrant once");
same(getEventListeners(reentrant, "value")[0], late, "once removed before callback");
console.log("live removal, late registration and reentrant once");

const controller = new AbortController();
const order: string[] = [];
controller.signal.addEventListener("abort", event => { order.push("stopper"); event.stopImmediatePropagation(); });
const protectedListener = function (this: unknown, event: Event) { same(this, controller.signal, "protected receiver"); same(event.target, controller.signal, "protected event"); order.push("protected"); };
addAbortListener(controller.signal, protectedListener);
controller.signal.addEventListener("abort", () => order.push("ordinary"), { once: true });
const disposed = addAbortListener(controller.signal, () => order.push("disposed"));
disposed[Symbol.dispose]();
disposed[Symbol.dispose]();
controller.abort();
same(order.join(","), "stopper,protected", "protected propagation");
check(!getEventListeners(controller.signal, "abort").includes(protectedListener), "fired hook removed");
console.log("protected abort order, public stop and idempotent disposal");

const suppressed = new AbortController();
suppressed.signal.addEventListener("abort", event => event.stopImmediatePropagation());
const emitter = new EventEmitter();
const reason = new Error("abort reason");
const pending = once(emitter, "never", { signal: suppressed.signal });
suppressed.abort(reason);
same(emitter.listenerCount("never"), 0, "synchronous event cleanup");
same(emitter.listenerCount("error"), 0, "synchronous error cleanup");
try { await pending; throw new Error("Expected abort rejection"); }
catch (error) { check(error instanceof Error && error.name === "AbortError", "abort rejection"); same(error.cause, reason, "abort reason identity"); }
same(getEventListeners(suppressed.signal, "abort").length, 1, "once hook cleanup");
console.log("suppressed signal rejects once and cleans both emitter listeners");

const completed = new AbortController();
const delivered = once(emitter, "ready", { signal: completed.signal });
emitter.emit("ready", 42);
same((await delivered)[0], 42, "once delivery");
same(getEventListeners(completed.signal, "abort").length, 0, "completed wait removes abort hook");
const aborted = AbortSignal.abort();
let queued = false;
addAbortListener(aborted, () => { queued = true; });
same(queued, false, "already aborted hook is queued");
await Promise.resolve();
same(queued, true, "already aborted hook runs");
console.log("successful waits release abort hooks and pre-aborted hooks are queued");

const cancellation = new AbortController();
cancellation.signal.addEventListener("abort", event => event.stopImmediatePropagation());
const cancellable = new EventTarget();
cancellable.addEventListener("value", listener, { signal: cancellation.signal });
cancellation.abort();
same(getEventListeners(cancellable, "value").length, 0, "listener signal survives stopped abort");
const preAborted = new AbortController();
preAborted.abort();
cancellable.addEventListener("value", listener, { signal: preAborted.signal });
same(listenerCount(cancellable, "value"), 0, "pre-aborted registration absent");
console.log("registration signals cancel despite stopped abort and reject pre-aborted adds");

const released = new AbortController();
cancellable.addEventListener("value", listener, { signal: released.signal });
cancellable.removeEventListener("value", listener);
same(getEventListeners(released.signal, "abort").length, 0, "removed listener releases signal hook");
cancellable.addEventListener("value", () => {}, { once: true, signal: released.signal });
cancellable.dispatchEvent(new Event("value"));
same(getEventListeners(released.signal, "abort").length, 0, "once listener releases signal hook");
console.log("removed and fired registrations release signal hooks");

class GenuineTarget extends EventTarget {}
same(listenerCount(new GenuineTarget(), "value"), 0, "genuine subclass");
for (const value of [Object.create(EventTarget.prototype), new Proxy(target, {}), {}, null, 1]) {
  throwsTypeError(() => Reflect.apply(getEventListeners, undefined, [value, "value"]));
  throwsTypeError(() => Reflect.apply(listenerCount, undefined, [value, "value"]));
  throwsTypeError(() => Reflect.apply(addAbortListener, undefined, [value, () => {}]));
}
for (const value of [Object.create(AbortSignal.prototype), new Proxy(new AbortController().signal, {})]) {
  throwsTypeError(() => Reflect.apply(addAbortListener, undefined, [value, () => {}]));
}
console.log("genuine subclasses and forged or proxied brands");

let duckListener: (() => void) | undefined;
let duckRemoved = 0;
const duck = {
  aborted: false,
  addEventListener(_type: string, callback: () => void) { duckListener = callback; },
  removeEventListener(_type: string, callback: () => void) { same(callback, duckListener, "duck listener identity"); duckRemoved++; },
};
const duckHandle = Reflect.apply(addAbortListener, undefined, [duck, () => {}]);
check(typeof duckListener === "function", "duck registration");
duckHandle[Symbol.dispose]();
same(duckRemoved, 1, "duck disposal");
console.log("public duck signals retain ordinary registration and disposal");

const conversion: string[] = [];
const name = { toString() { conversion.push("type"); return "value"; } };
const options = { get capture() { conversion.push("capture"); return false; }, get once() { conversion.push("once"); return false; }, get passive() { conversion.push("passive"); return false; }, get signal() { conversion.push("signal"); return undefined; } };
Reflect.apply(cancellable.addEventListener, cancellable, [name, listener, options]);
same(conversion.join(","), "type,capture,once,passive,signal", "add conversion order");
conversion.length = 0;
Reflect.apply(cancellable.removeEventListener, cancellable, [name, listener, options]);
same(conversion.join(","), "type,capture", "remove conversion order");
conversion.length = 0;
Reflect.apply(getEventListeners, undefined, [cancellable, name]);
same(conversion.join(","), "type", "snapshot conversion order");
throwsTypeError(() => getEventListeners(cancellable, Symbol("value")));
console.log("Bun event-name conversion and option getter order");
