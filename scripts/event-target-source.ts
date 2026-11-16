import { readFileSync } from "node:fs";
import { inspect } from "node:util";
import { createContext, runInContext } from "node:vm";

const directory = new URL("../crates/bunwasm-runtime/src/js/", import.meta.url);
const transpiler = new Bun.Transpiler({ loader: "ts" });

export function eventTargetSource(globals: Record<string, unknown> = {}) {
  const lines: string[] = [];
  const ticks: (() => void)[] = [];
  const internal = {
    native: { timeOrigin: () => performance.timeOrigin, now: () => performance.now(), platformInfo: { version: Bun.version, arch: process.arch } },
    nextTick: (callback: () => void) => ticks.push(callback),
    web: { Event, EventTarget, AbortController, AbortSignal },
    require(name: string): unknown {
      if (name === "text_decoder") return TextDecoder;
      if (name === "web_brand") return () => {};
      if (name === "inspect") return { nodeInspect: inspect };
      return {};
    },
  };
  const context = createContext({ internal, queueMicrotask,
    console: { log: (...values: unknown[]) => lines.push(values.map(String).join(" ")) }, ...globals });
  runInContext(readFileSync(new URL("web.js", directory), "utf8"), context)(internal);
  Object.assign(context, internal.web);
  runInContext(transpiler.transformSync(`globalThis.events = (${readFileSync(new URL("events.ts", directory), "utf8").trim().replace(/;$/, "")})(internal);`), context);
  const events = runInContext("events", context);
  return { context, lines, ticks, events, web: internal.web };
}
