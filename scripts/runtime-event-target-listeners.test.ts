import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { inspect } from "node:util";
import { createContext, runInContext } from "node:vm";

const directory = new URL("../crates/bunwasm-runtime/src/js/", import.meta.url);
const fixture = readFileSync(new URL("../tests/fixtures/event-target-listeners/index.ts", import.meta.url), "utf8");
const transpiler = new Bun.Transpiler({ loader: "ts" });

function runtime() {
  const lines: string[] = [];
  const ticks: (() => void)[] = [];
  const internal = {
    native: { timeOrigin: () => 0, now: () => 0, platformInfo: { version: "test", arch: "test" } },
    nextTick: (callback: () => void) => ticks.push(callback),
    web: { Event, EventTarget, AbortController, AbortSignal },
    require(name: string): unknown {
      if (name === "text_decoder") return TextDecoder;
      if (name === "web_brand") return () => {};
      if (name === "inspect") return { nodeInspect: inspect };
      return {};
    },
  };
  const context = createContext({ internal, Error, TypeError, RangeError, queueMicrotask,
    console: { log: (...values: unknown[]) => lines.push(values.map(String).join(" ")) } });
  runInContext(readFileSync(new URL("web.js", directory), "utf8"), context)(internal);
  Object.assign(context, internal.web);
  runInContext(transpiler.transformSync(`globalThis.events = (${readFileSync(new URL("events.ts", directory), "utf8").trim().replace(/;$/, "")})(internal);`), context);
  const events = runInContext("events", context);
  return { context, lines, ticks, events, internal };
}

test("actual EventTarget and events factories satisfy the native Bun fixture", async () => {
  const { context, lines } = runtime();
  const source = fixture.replace(/^import .* from "node:events";/m, "const { addAbortListener, EventEmitter, getEventListeners, listenerCount, once } = events;");
  await runInContext(transpiler.transformSync(`(async () => { ${source}\n })()`), context);
  expect(lines.join("\n") + "\n").toBe(readFileSync(new URL("../tests/fixtures/event-target-listeners/expected.txt", import.meta.url), "utf8"));
});

test("listener errors retain identity and do not prevent protected abort cleanup", () => {
  const { context, ticks } = runtime();
  const sentinel = new Error("listener error");
  Object.assign(context, { sentinel });
  runInContext(`
    const controller = new AbortController();
    const calls = [];
    controller.signal.addEventListener('abort', event => { event.stopImmediatePropagation(); throw sentinel; });
    events.addAbortListener(controller.signal, () => calls.push('protected'));
    controller.abort();
    if (calls.join(',') !== 'protected') throw new Error('protected cleanup did not run');
  `, context);
  expect(ticks.length).toBe(1);
  let thrown: unknown;
  try { ticks[0](); } catch (error) { thrown = error; }
  expect(thrown).toBe(sentinel);
});

test("public options cannot grant protected dispatch and removal can cancel a pending hook", () => {
  const { context } = runtime();
  const result = runInContext(`
    const controller = new AbortController();
    const calls = [];
    let remove;
    controller.signal.addEventListener('abort', event => { event.stopImmediatePropagation(); remove[Symbol.dispose](); });
    controller.signal.addEventListener('abort', () => calls.push('forged'), {
      protected: true, resistStopPropagation: true, [Symbol.for('nodejs.resistStopPropagation')]: true,
    });
    remove = events.addAbortListener(controller.signal, () => calls.push('removed'));
    events.addAbortListener(controller.signal, () => calls.push('protected'));
    controller.abort();
    calls;
  `, context);
  expect(Array.from(result)).toEqual(["protected"]);
});
