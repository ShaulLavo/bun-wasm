import { beforeEach, afterEach } from "bun:test";
import { appendFileSync } from "node:fs";
import type { Browser, Page } from "playwright";

const destination = process.env.RELOAD_EVENTS!;
let phase = "setup";
let started = performance.now();
const disposers: { name: string; close(): unknown }[] = [];

export function record(event: string, value: unknown = null): void {
  appendFileSync(destination, JSON.stringify({ event, phase, ms: performance.now() - started, value }, (_key, item) => {
    if (item instanceof Error) return { name: item.name, message: item.message, stack: item.stack };
    if (item instanceof Map) return Array.from(item);
    if (item instanceof Set) return Array.from(item);
    return item;
  }) + "\n");
}

export function mark(value: string): void { phase = value; record("phase"); }
export function own(name: string, close: () => unknown): void { disposers.push({ name, close }); }

export function instrumentBus<T extends object>(bus: T): T {
  own("bus", () => Reflect.apply(Reflect.get(bus, "close"), bus, []));
  for (const name of ["configure", "poll", "reply", "execute", "script", "cancel", "close"]) wrap(bus, name);
  return bus;
}

function wrap(bus: object, name: string): void {
  const original = Reflect.get(bus, name);
  Object.defineProperty(bus, name, { configurable: true, writable: true, value: (...args: unknown[]) => invoke(bus, name, original, args) });
}

function invoke(bus: object, name: string, original: Function, args: unknown[]): unknown {
  record("bus:" + name + ":begin", { args, pages: Reflect.get(bus, "pages"), pending: Reflect.get(bus, "pending") });
  if (withhold(bus, name, args)) { record("fault:withhold-observation-delivery"); return null; }
  try {
    const result: unknown = Reflect.apply(original, bus, args);
    record("bus:" + name + ":return", { result: result instanceof Promise ? "Promise" : result, pages: Reflect.get(bus, "pages"), pending: Reflect.get(bus, "pending") });
    if (result instanceof Promise) void result.then(value => record("bus:" + name + ":settled", value), error => record("bus:" + name + ":rejected", error));
    return result;
  } catch (error) { record("bus:" + name + ":throw", error); throw error; }
}

function withhold(bus: object, name: string, args: unknown[]): boolean {
  if (process.env.RELOAD_WITHHOLD !== "1" || name !== "poll" || args[0] !== "preview") return false;
  const pending: unknown = Reflect.get(bus, "pending");
  if (!(pending instanceof Map)) return false;
  const task: unknown = pending.get("preview");
  return task !== null && typeof task === "object" && "observation" in task && task.observation === true;
}

export function trackBrowser(browser: Browser): Browser {
  own("browser", async () => { await browser.close(); record("browser:connected", browser.isConnected()); });
  browser.on("disconnected", () => record("browser:disconnected"));
  record("browser:version", browser.version());
  return browser;
}

export function trackPage(page: Page): Page {
  page.on("pageerror", error => record("page:error", error));
  page.on("console", message => record("page:console", { type: message.type(), text: message.text() }));
  page.on("requestfailed", request => record("page:requestfailed", { url: request.url(), failure: request.failure() }));
  page.on("framenavigated", frame => record("page:navigation", frame.url()));
  return page;
}

beforeEach(() => { started = performance.now(); mark("setup"); });
afterEach(async () => {
  mark("unconditional-cleanup");
  const owned = disposers.splice(0);
  for (const resource of owned) await dispose(resource);
  record("cleanup:complete", { resources: owned.map(value => value.name) });
});

async function dispose(resource: { name: string; close(): unknown }): Promise<void> {
  record("cleanup:begin", resource.name);
  try { await resource.close(); record("cleanup:ok", resource.name); }
  catch (error) { record("cleanup:error", { name: resource.name, error }); }
}
