import { expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, errors, webkit, type Browser, type BrowserType, type Page, type Route } from "playwright";
import { openQuickjsStackPage } from "../web/tests/quickjs-stack-navigation";
import { openPlaygroundPage } from "../web/tests/playground-navigation";

// Tests here start real processes or browsers. The limit only catches a hang.
setDefaultTimeout(120_000);

const consumers = [
  { name: "quickjs", prefix: "quickjs-stack-navigation", open: openQuickjsStackPage },
  { name: "browser", prefix: "playground-navigation", open: (page: Page, url: string, options: { reportDirectory?: string } = {}) => openPlaygroundPage(page, `${url}?engine=browser&prompt=off`, options) },
];

test("tools navigation retains its explicit load condition", async () => {
  const browser = await chromium.launch();
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  try {
    const page = await browser.newPage();
    await page.route("http://stack.test/**", route => serveFixture(route, held));
    let loaded = false;
    page.once("load", () => { loaded = true; });
    const requested = page.waitForRequest("http://stack.test/held.png");
    const opening = openPlaygroundPage(page, "http://stack.test/?engine=browser&prompt=off", { waitUntil: "load" })
      .then(status => { expect(loaded).toBe(true); return status; });
    const result = opening.then(value => ({ value }), error => ({ error }));
    await requested;
    await page.waitForFunction(() => document.readyState === "interactive");
    release();
    expect(await result).toEqual({ value: "ready" });
    expect(await page.evaluate(() => document.readyState)).toBe("complete");
  } finally { release(); await browser.close(); }
}, 30_000);
type Consumer = typeof consumers[number];

async function serveFixture(route: Route, held: Promise<void>, published = true, readyAfterMs = 50): Promise<void> {
  if (route.request().url().endsWith("/held.png")) {
    await held;
    await route.abort();
    return;
  }
  await route.fulfill({ contentType: "text/html", body: `<span id="status">loading</span><img src="/held.png">
    <script>setTimeout(() => { globalThis.playground = ${published ? "{}" : "undefined"}; document.querySelector('#status').textContent = 'ready'; }, ${readyAfterMs});</script>` });
}

/** Test seams: see the browser and page a held-resource case opened. */
type HeldProbe = { launched?: (browser: Browser) => void; page?: (page: Page) => void };

async function heldResource(engine: BrowserType, consumer: Consumer, readyAfterMs = 50, probe: HeldProbe = {}): Promise<void> {
  const browser = await engine.launch();
  probe.launched?.(browser);
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const run = async () => {
    const page = await browser.newPage();
    probe.page?.(page);
    await page.route("http://stack.test/**", route => serveFixture(route, held, true, readyAfterMs));
    // The image stays held through every assertion and is released only in teardown, so a slow but
    // correct browser still sees an interactive document. A readiness that waits for load fails here.
    await Promise.all([consumer.open(page, "http://stack.test/"), page.waitForRequest("http://stack.test/held.png")]);
    expect(page.url()).toBe(`http://stack.test/?engine=${consumer.name}&prompt=off`);
    expect(await page.textContent("#status")).toBe("ready");
    expect(await page.evaluate(() => document.readyState)).toBe("interactive");
    expect(await page.evaluate(() => Boolean(Reflect.get(globalThis, "playground")))).toBe(true);
  };
  try {
    // One cap covers setup, readiness and every assertion, inside the test's limit, so a browser call that
    // never settles fails the case here and the browser is still closed below.
    await within(run(), readyAfterMs + 8_000, "the held-resource case");
  } finally {
    release();
    await browser.close();
  }
}

/** Test seams: replace the fixture route's removal, and see the browser and page the case opened. */
type FailureProbe = {
  removeFixture?: (page: Page, handler: RouteHandler) => Promise<void>;
  launched?: (browser: Browser) => void;
  page?: (page: Page) => void;
  directory?: (path: string) => void;
};

/** Every browser call of a failure case shares this cap. */
const FAILURE_CASE_MS = 22_000;
/** After its browser closes, a case's own work gets this long to settle before its directory is removed. */
const UNWIND_MS = 5_000;
/**
 * Test limits only catch a hang. Each leaves room past its case's own caps for the browser to launch
 * and close on a loaded runner, so a case that fails inside its caps still reports its own error.
 */
const HELD_LIMIT_MS = 20_000;
const FAILURE_LIMIT_MS = FAILURE_CASE_MS + UNWIND_MS + 15_000;

async function navigationFailure(engine: BrowserType, consumer: Consumer, mode: "timeout" | "connection" | "sink" | "publication", probe: FailureProbe = {}): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "bun-wasm-stack-navigation-"));
  probe.directory?.(directory);
  const occupied = join(directory, "occupied");
  writeFileSync(occupied, "occupied");
  // Each case owns its report destination, so a case still unwinding cannot write into or remove another's.
  const reportDirectory = mode === "sink" ? occupied : join(directory, "reports");
  let documents = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch() { documents++; return new Response("probe body"); },
  });
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  let browser: Browser | undefined;
  let navigations = 0;
  const run = async (launched: Browser) => {
    const page = await launched.newPage();
    probe.page?.(page);
    const target = `${server.url}?engine=${consumer.name}&prompt=off`;
    const timeout = new errors.TimeoutError("fixture navigation timeout");
    const realGoto = page.goto.bind(page);
    if (mode === "timeout") page.goto = async () => { navigations++; throw timeout; };
    const handling = new Set<Promise<void>>();
    const fixture = fixtureRoute(mode, held, handling);
    if (fixture) await page.route("**/*", fixture);
    const removeFixtureRoute = probe.removeFixture ?? ((owner: Page, handler: RouteHandler) => owner.unroute("**/*", handler));
    if (mode === "sink") await page.close();
    const routes = mode === "sink" ? undefined : spyRoutes(page);
    let failure: unknown;
    try { await consumer.open(page, String(server.url), { reportDirectory }); }
    catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(Error);
    // The WebKit route is removed even when goto fails before it fires (timeout) or the request is aborted.
    if (routes) expect(routes.calls).toEqual(engine.name() === "webkit" ? ["route", "unroute"] : []);
    const handledBefore = routes?.handled() ?? 0;
    expect(documents).toBe(1);
    expect(readFileSync(occupied, "utf8")).toBe("occupied");
    if (mode === "sink") {
      expect(String(failure)).toContain("Target page, context or browser has been closed");
      return;
    }
    const files = readdirSync(join(directory, "reports"));
    expect(files).toHaveLength(1);
    expect(files[0]).toStartWith(`${consumer.prefix}-${engine.name()}-`);
    const report: unknown = JSON.parse(readFileSync(join(directory, "reports", files[0]!), "utf8"));
    expect(report).toMatchObject({
      browser: engine.name(), url: target, error: String(failure), stage: mode === "publication" ? "runtime-publication" : "navigation", waitUntil: "domcontentloaded",
      pageAtFailure: { closed: false, browserConnected: true },
      requests: {
        requested: mode === "publication" ? 2 : Number(mode === "connection"),
        pending: mode === "publication" ? [`${server.url}held.png`] : [],
        lifecycle: { documentCommitted: mode === "publication", domcontentloaded: mode === "publication", load: false },
      },
      server: { outcome: "ok", value: { status: 200, bytes: Buffer.byteLength("probe body") } },
    });
    if (consumer.name === "quickjs") expect(report).toMatchObject({ budget: process.env.QUICKJS_STACK_KIB ?? "default" });
    else expect(report).not.toHaveProperty("budget");
    if (mode === "publication") {
      expect(String(failure)).toContain("before globalThis.playground was ready");
      expect(report).toMatchObject({ pageState: { outcome: "ok", value: { readyState: "interactive", status: "ready", published: false } } });
    }
    if (mode === "connection") expect(report).toMatchObject({ requests: { events: expect.arrayContaining([
      expect.objectContaining({ event: "requestfailed", url: target }),
    ]) } });
    if (mode === "timeout") {
      expect(failure).toBe(timeout);
      expect(navigations).toBe(1);
      expect(report).toMatchObject({ pageState: { outcome: "ok", value: { readyState: "complete", status: null, published: false } } });
    }
    // The route is really gone: with this test's own fixture released and removed, navigating to the same URL
    // again reaches the server and runs none of the recorded handlers. Playwright's unroute() waits for its
    // acknowledgement without a timeout, so it gets a cap too. The three caps together stay well under the
    // test's limit, so a fixture that never settles, a removal never acknowledged or a navigation that never
    // arrives fails here and the case still reaches its cleanup.
    release();
    await settleWithin(handling, 5_000, "the released fixture route");
    if (fixture) await within(removeFixtureRoute(page, fixture), 5_000, "removing the fixture route");
    await realGoto(target, { waitUntil: "commit", timeout: 10_000 });
    expect(documents).toBe(2);
    expect(routes?.handled()).toBe(handledBefore);
  };
  let running: Promise<void> | undefined;
  try {
    browser = await engine.launch();
    probe.launched?.(browser);
    // Playwright waits for route acknowledgements without a timeout, and WebKit's pass-through route is
    // removed inside open(), before the case's own caps. One cap over all of the case's browser work
    // means any call that never settles fails the case here, and the browser is still closed below.
    running = run(browser);
    await within(running, FAILURE_CASE_MS, "the navigation failure case");
  } finally {
    release();
    const stopped = await Promise.allSettled([browser?.close(), server.stop(true)]);
    // A case that hit its cap may still be writing its failure report. Closing the browser rejects every
    // Playwright call it waits on, so let it finish before the directory goes, or the late write recreates it.
    if (running) await within(running, UNWIND_MS, "the navigation failure case after its browser closed").catch(() => {});
    rmSync(directory, { recursive: true, force: true });
    expect(stopped.filter(result => result.status === "rejected")).toEqual([]);
  }
}

type RouteHandler = Parameters<Page["route"]>[1];

/** Waits for every pending call, failing after `ms` so an unacknowledged route command cannot hang the test. */
async function settleWithin(pending: Iterable<Promise<void>>, ms: number, what: string): Promise<void> {
  await within(Promise.all(pending), ms, what);
}

/**
 * Waits for `operation`, failing after `ms`. The operation is marked handled, so one that rejects after
 * the case gave up on it, when its browser closes, does not surface in a later test.
 */
async function within(operation: Promise<unknown>, ms: number, what: string): Promise<void> {
  operation.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not settle within ${ms} ms`)), ms);
  });
  try {
    await Promise.race([operation, expired]);
  } finally {
    clearTimeout(timer);
  }
}

/** The test's own route for a mode, registered before route spying begins. `handling` holds its unsettled calls. */
function fixtureRoute(mode: string, held: Promise<void>, handling: Set<Promise<void>>): RouteHandler | undefined {
  const serve = fixtureServer(mode, held);
  if (!serve) return undefined;
  return route => {
    const done = serve(route);
    handling.add(done);
    return done.finally(() => handling.delete(done));
  };
}

function fixtureServer(mode: string, held: Promise<void>): ((route: Route) => Promise<void>) | undefined {
  if (mode === "connection") return route => route.abort();
  if (mode === "publication") return route => serveFixture(route, held, false);
  return undefined;
}

/**
 * Records route registrations and removals made after this call, and counts how often their handlers run,
 * so a later navigation can show that no registered route is still intercepting.
 */
function spyRoutes(page: Page): { calls: string[]; handled: () => number } {
  const route = page.route.bind(page);
  const unroute = page.unroute.bind(page);
  const calls: string[] = [];
  const wrappers = new Map<RouteHandler, RouteHandler>();
  let handled = 0;
  page.route = async (url, handler, options) => {
    calls.push(options?.times === undefined ? "route" : `route times=${options.times}`);
    const counted: RouteHandler = (...args) => { handled++; return handler(...args); };
    wrappers.set(handler, counted);
    return route(url, counted, options);
  };
  page.unroute = async (url, handler) => {
    calls.push("unroute");
    return unroute(url, handler && (wrappers.get(handler) ?? handler));
  };
  return { calls, handled: () => handled };
}

// WebKit bug 325840 workaround: a cross-origin-isolated document from a real server is admitted through a
// pass-through route on WebKit only, removed after the navigation. With a context route, the pass-through
// must hand the document to it, and that handler's own continue() must still succeed.
async function isolatedDocument(engine: BrowserType, consumer: Consumer, withContextRoute = false): Promise<void> {
  const isolation = { "cross-origin-opener-policy": "same-origin", "cross-origin-embedder-policy": "require-corp" };
  const body = `<span id="status">loading</span><script>globalThis.playground = {}; document.querySelector('#status').textContent = 'ready';</script>`;
  let documents = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      if (new URL(request.url).pathname === "/later") return new Response("later", { headers: isolation });
      documents++;
      return new Response(body, { headers: { ...isolation, "content-type": "text/html" } });
    },
  });
  let browser: Browser | undefined;
  const run = async (launched: Browser) => {
    const context = await launched.newContext();
    const continued: string[] = [];
    const rejected: string[] = [];
    if (withContextRoute) await context.route("**/*", route => route.continue().then(
      () => { continued.push(new URL(route.request().url()).pathname); },
      (error: unknown) => { rejected.push(String(error)); },
    ));
    const page = await context.newPage();
    const routes = spyRoutes(page);
    await consumer.open(page, String(server.url));
    expect(await page.textContent("#status")).toBe("ready");
    expect(routes.calls).toEqual(engine.name() === "webkit" ? ["route", "unroute"] : []);
    // On WebKit the pass-through saw the document once; on other engines nothing was routed.
    expect(routes.handled()).toBe(engine.name() === "webkit" ? 1 : 0);
    expect(rejected).toEqual([]);
    expect(continued).toEqual(withContextRoute ? ["/"] : []);
    expect(documents).toBe(1);
    expect(page.url()).toBe(`${server.url}?engine=${consumer.name}&prompt=off`);
    expect(await page.evaluate(() => crossOriginIsolated)).toBe(true);
    expect(await page.evaluate(() => fetch("/later").then(response => response.text()))).toBe("later");
    // The route is really gone: a second navigation to the same URL runs no recorded handler.
    const handled = routes.handled();
    await page.goto(page.url());
    expect(documents).toBe(2);
    expect(routes.handled()).toBe(handled);
  };
  try {
    // One cap covers setup, navigation and every assertion, so a route acknowledgement or browser call
    // that never settles fails the case inside the test's limit and the browser is still closed below.
    browser = await engine.launch();
    await within(run(browser), FAILURE_CASE_MS, "the cross-origin-isolated case");
  } finally {
    await Promise.allSettled([browser?.close(), server.stop(true)]);
  }
}

function registerControls(engine: BrowserType, consumer: Consumer) {
  const label = `${engine.name()} ${consumer.name}`;
  test(`${label}: readiness does not wait for an unrelated load resource`, () => heldResource(engine, consumer), HELD_LIMIT_MS);
  test(`${label}: runtime publication failure retains document and held-resource stages`, () => navigationFailure(engine, consumer, "publication"), FAILURE_LIMIT_MS);
  test(`${label}: a navigation timeout records page and independent server state without retrying`, () => navigationFailure(engine, consumer, "timeout"), FAILURE_LIMIT_MS);
  test(`${label}: a cross-origin-isolated document opens without a lingering route`, () => isolatedDocument(engine, consumer), FAILURE_LIMIT_MS);
  test(`${label}: a context route still continues the cross-origin-isolated document`, () => isolatedDocument(engine, consumer, true), FAILURE_LIMIT_MS);
  test(`${label}: a navigation failure records browser requests`, () => navigationFailure(engine, consumer, "connection"), FAILURE_LIMIT_MS);
  test(`${label}: a diagnostic write failure preserves the navigation error`, () => navigationFailure(engine, consumer, "sink"), FAILURE_LIMIT_MS);
}

for (const engine of [chromium, webkit]) for (const consumer of consumers) registerControls(engine, consumer);

// A slow but correct browser: readiness after 6 s. Releasing the image on a 5 s timer let load finish
// before the assertions, so this saw readyState "complete" although readiness never waited for load.
test("readiness slower than any release timer still sees the held resource pending", () => heldResource(chromium, consumers[0]!, 6_000), HELD_LIMIT_MS + 6_000);

// With the removal acknowledgement withheld, the case used to reach Bun's 30 s limit and leave its
// browser running. It must fail inside its own caps and still close the browser.
test("a fixture route removal that is never acknowledged fails inside the case and closes its browser", async () => {
  let browser: Browser | undefined;
  const removal = navigationFailure(chromium, consumers[0]!, "publication", {
    removeFixture: () => new Promise<void>(() => {}),
    launched: launched => { browser = launched; },
  });
  await expect(removal).rejects.toThrow("removing the fixture route did not settle within 5000 ms");
  expect(browser?.isConnected()).toBe(false);
}, FAILURE_LIMIT_MS);

// WebKit removes its pass-through navigation route inside open(). With that acknowledgement withheld,
// open() never returned and the case reached Bun's 30 s limit with its browser running.
test("a WebKit navigation route removal that is never acknowledged fails inside the case and closes its browser", async () => {
  let browser: Browser | undefined;
  const removal = navigationFailure(webkit, consumers[0]!, "publication", {
    page: page => { page.unroute = () => new Promise<void>(() => {}); },
    launched: launched => { browser = launched; },
  });
  await expect(removal).rejects.toThrow(`the navigation failure case did not settle within ${FAILURE_CASE_MS} ms`);
  expect(browser?.isConnected()).toBe(false);
}, FAILURE_LIMIT_MS);

// Readiness was capped, but the assertions after it were not: a stalled evaluate reached Bun's limit and
// left the browser running into the next test.
test("a held-resource assertion that never settles fails inside the case and closes its browser", async () => {
  let browser: Browser | undefined;
  const stalled = heldResource(chromium, consumers[0]!, 50, {
    launched: launched => { browser = launched; },
    page: page => {
      // readiness reads the status once; the case's own assertion is the second read, and it never settles.
      const textContent = page.textContent.bind(page);
      let reads = 0;
      page.textContent = (...args) => ++reads > 1 ? new Promise<never>(() => {}) : textContent(...args);
    },
  });
  await expect(stalled).rejects.toThrow("the held-resource case did not settle within 8050 ms");
  expect(browser?.isConnected()).toBe(false);
}, HELD_LIMIT_MS);

// A navigation that fails only after the case's cap used to write its report into the directory the
// case had already removed, recreating it. The case now lets its own work finish once the browser closes.
test("a navigation that fails after the case's cap writes no report after the case removed its directory", async () => {
  let directory = "";
  let browser: Browser | undefined;
  const removal = navigationFailure(chromium, consumers[0]!, "publication", {
    directory: path => { directory = path; },
    launched: launched => { browser = launched; },
    // This navigation settles only after its browser has closed, and late enough that the report it
    // leads to is written after the case's own cleanup has run.
    page: page => { page.goto = () => new Promise<never>((_, reject) => { browser?.once("disconnected", () => setTimeout(() => reject(new Error("browser closed during navigation")), 300)); }); },
  });
  await expect(removal).rejects.toThrow(`the navigation failure case did not settle within ${FAILURE_CASE_MS} ms`);
  await Bun.sleep(1_000);
  expect(existsSync(directory)).toBe(false);
}, FAILURE_LIMIT_MS);

for (const consumer of consumers) test(`${consumer.name}: a diagnostic sink that never settles preserves the navigation error and removes listeners`, () => {
  const directory = mkdtempSync(join(tmpdir(), "qjs-report-"));
  try {
    const output = execFileSync(process.execPath, [new URL("./fixtures/quickjs-stack-stalled-report.ts", import.meta.url).pathname], {
      encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL",
      env: { ...process.env, TMPDIR: directory, BUN_WASM_BROWSER_REPORT_DIR: join(directory, "reports"), NAVIGATION_CONSUMER: consumer.name },
    });
    expect(output).toContain("STALLED_REPORT_WRITE");
    expect(output).toContain("STALLED_REPORT_RESULT original error preserved; listeners removed");
  } finally { rmSync(directory, { recursive: true, force: true }); }
}, 90_000);
