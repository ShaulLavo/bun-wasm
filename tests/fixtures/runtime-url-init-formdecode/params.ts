function params(init: unknown): URLSearchParams {
  const result: unknown = Reflect.construct(URLSearchParams, [init]);
  if (!(result instanceof URLSearchParams)) throw new TypeError("Expected URLSearchParams");
  return result;
}

function show(label: string, init: unknown) {
  const value = params(init);
  console.log(label + " " + JSON.stringify([Array.from(value), value.toString()]));
}

show("callable empty", function () {});
show("callable record", Object.assign(function () {}, { a: "1", b: "two words" }));
show("callable iterable", Object.assign(function () {}, {
  ignored: "record",
  *[Symbol.iterator]() { yield ["a", "1"]; yield ["a", "2"]; },
}));
const trace: string[] = [];
const target = Object.assign(() => {}, { a: { toString() { trace.push("convert a"); return "1"; } }, b: "2" });
const callable = new Proxy(target, {
  get(target, key, receiver) { trace.push(`get ${String(key)}`); return Reflect.get(target, key, receiver); },
  ownKeys() { trace.push("keys"); return ["a", "b"]; },
  getOwnPropertyDescriptor(_target, key) { trace.push(`descriptor ${String(key)}`); return { configurable: true, enumerable: true }; },
});
trace.length = 0;
show("callable proxy", callable);
console.log("callable trace", JSON.stringify(trace));
const sentinel = { marker: "same object" };
const throwing = Object.defineProperty(function () {}, Symbol.iterator, { get() { throw sentinel; } });
try { params(throwing); } catch (error) { console.log("callable thrown identity", error === sentinel); }
const badValue = { toString() { throw sentinel; } };
const closing = Object.assign(function () {}, {
  [Symbol.iterator]() {
    return { next() { return { done: false, value: ["key", badValue] }; },
      return() { trace.push("close"); throw new Error("masked"); } };
  },
});
trace.length = 0;
try { params(closing); } catch (error) { console.log("callable close identity", error === sentinel, JSON.stringify(trace)); }

const inputs = [
  "?a=%ED%A0%80", "?%ED%A0%80=value", "?a=%E2%82", "?a=%F0%9F%92", "?a=%C0%AF",
  "?a=%F4%90%80%80", "?a=%80%BF%FF", "?a=%E2%28%A1", "?a=%E2%82%41", "?a=%EF%BF%BD",
  "?a=%E2%82%AC%FF%C3%A9", "?a=€%FFé", "?a=%E2€%82%AC", "?a=%E2%82€%AC",
  "?a=%EF%BB%BF", "?a=%00", "?a=%", "?a=%2", "?a=%GG", "?a=%E2%82%",
  "?a=%25E2%2582%25AC", "?a=a+b%2Bc%20d", "?a=%26%3D%3F%23&x=y=z", "?a=%7e%2f%f0%9f%98%80",
  "?a=é😀&b=ASCII", "?a=%C3é%A9", "?a=%ED%A0%80&a=next&&=empty&empty",
];
for (const input of inputs) show(`form ${input}`, input);
