import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { PreviewDeadlineError, waitForPreviewReady, type ReadinessClock } from "./app-matrix/product-browser";
import { browserRegistryRoute } from "./app-matrix/registry-request";
import { boundedCleanup, HarnessCleanupError } from "./app-matrix/cleanup";

// Tests here start real processes or browsers. The limit only catches a hang.
setDefaultTimeout(120_000);

// Real Chromium against loopback servers: the probe page must reach the preview the way the
// application page will (same context, routing, service worker and redirects) without running it.

// Each test owns its browser. Bun kills a timed-out test's child processes, browser included, while
// the test's body keeps running, so a shared browser would fail every later test. Helpers take the
// browser once, so a timed-out body never reaches the next test's browser.
let browser: Browser | undefined;
beforeEach(async () => { browser = await chromium.launch({ headless: true }); });
afterEach(async () => {
  // Take the reference first: a late close must never clear the next test's browser.
  const owned = browser;
  browser = undefined;
  await owned?.close();
});

function testBrowser(): Browser {
  if (!browser) throw new Error("The test's browser was not launched");
  return browser;
}

const cleanupLimit = 2_000;

const html = (body: string, status = 200) => new Response(`<!doctype html>${body}`, { status, headers: { "content-type": "text/html" } });

async function withServer(fetch: (request: Request) => Response | Promise<Response>, run: (origin: string, context: BrowserContext) => Promise<void>): Promise<void> {
  const owner = testBrowser();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
  try { await withContext(owner, context => run(server.url.origin, context)); }
  finally { await server.stop(true); }
}

async function withContext(owner: Browser, run: (context: BrowserContext) => Promise<void>): Promise<void> {
  const context = await owner.newContext({ serviceWorkers: "allow" });
  try { await run(context); }
  finally { await context.close(); }
}

/** The probe's own failure. A cleanup failure quotes its cause, so a message check alone would accept it. */
async function readinessFailure(probe: Parameters<typeof waitForPreviewReady>[0], url: string, deadline: number, clock?: ReadinessClock): Promise<Error> {
  const failure = await waitForPreviewReady(probe, url, deadline, cleanupLimit, clock).then(() => new Error("The preview became ready"), (error: unknown) => error);
  expect(failure).not.toBeInstanceOf(HarnessCleanupError);
  expect(failure).toBeInstanceOf(Error);
  return failure as Error;
}

function expectDeadline(failure: Error, message: string): void {
  expect(failure).toBeInstanceOf(PreviewDeadlineError);
  expect(failure.message).toContain(message);
}

type ClockTimer = { delay: number; readonly cleared: boolean; fire(): void };

/**
 * A readiness clock that moves only when the test fires one of its timers, so the probe's limits
 * are exact and scheduler delay never decides which path a test covers. Real navigations still
 * get the derived timeout from Chromium.
 */
function controlledClock() {
  let now = 0;
  let handles = 0;
  const pending = new Map<number, { at: number; callback: () => void }>();
  const registered: ClockTimer[] = [];
  const waiting: ((timer: ClockTimer) => void)[] = [];
  const fire = (handle: number) => {
    const timer = pending.get(handle);
    if (!timer) return;
    pending.delete(handle);
    now = Math.max(now, timer.at);
    timer.callback();
  };
  const clock: ReadinessClock = {
    now: () => now,
    setTimeout(callback, delay) {
      const handle = ++handles;
      pending.set(handle, { at: now + delay, callback });
      const timer = { delay, get cleared() { return !pending.has(handle); }, fire: () => fire(handle) };
      const waiter = waiting.shift();
      if (waiter) waiter(timer);
      else registered.push(timer);
      return handle;
    },
    clearTimeout(handle) { if (typeof handle === "number") pending.delete(handle); },
  };
  /** Time that passes outside the probe's timers, such as a navigation's round trip. */
  const advance = (delay: number) => { now += delay; };
  /** The next timer the probe sets, or a rejection if readiness ends first. */
  const next = (run: Promise<unknown>): Promise<ClockTimer> => {
    const timer = registered.shift();
    if (timer) return Promise.resolve(timer);
    const set = new Promise<ClockTimer>(resolve => waiting.push(resolve));
    return Promise.race([set, run.then(outcome => { throw new Error(`Readiness ended before setting another timer: ${String(outcome)}`); })]);
  };
  return { clock, next, advance };
}

/** Fires each timer the probe sets until readiness ends: time passes only as fast as the probe waits. */
async function runOut(clock: ReturnType<typeof controlledClock>, run: Promise<Error>): Promise<Error> {
  for (;;) {
    const timer = await clock.next(run).catch(() => undefined);
    if (!timer) return run;
    timer.fire();
  }
}

/** A real page that records the timeout of each readiness navigation, then runs `navigated`. */
function recordingProbe(page: Page, navigated = () => {}) {
  const navigations: number[] = [];
  const probe = {
    context: () => ({ newCDPSession: () => page.context().newCDPSession(page) }),
    goto: async (url: string, options: { timeout: number; waitUntil: "commit" }) => {
      navigations.push(options.timeout);
      const response = await page.goto(url, options);
      navigated();
      return response;
    },
  };
  return { probe, navigations };
}

test("the probe never runs application scripts, including a self-reloading 503 loading page", async () => {
  let effects = 0;
  let loading = 2;
  await withServer(request => {
    const path = new URL(request.url).pathname;
    if (path === "/effect") { effects++; return new Response("ok"); }
    if (loading-- > 0) return html(`<script>fetch("/effect"); setTimeout(() => location.reload(), 5)</script>Loading`, 503);
    return html(`<script>fetch("/effect")</script>ready`);
  }, async (origin, context) => {
    const probe = await context.newPage();
    await waitForPreviewReady(probe, `${origin}/`, Date.now() + 5_000, cleanupLimit);
    await probe.close();
    expect(effects).toBe(0);
    const app = await context.newPage();
    await app.goto(`${origin}/`);
    await app.waitForFunction(() => performance.getEntriesByType("resource").some(entry => entry.name.endsWith("/effect")));
    expect(effects).toBe(1);
  });
});

test("a 503 followed by an ordinary redirect to a ready page passes like normal navigation", async () => {
  let requests = 0;
  await withServer(request => {
    if (new URL(request.url).pathname === "/ready") return html("ready");
    return requests++ === 0 ? html("Loading", 503) : new Response(null, { status: 302, headers: { location: "/ready" } });
  }, async (origin, context) => {
    await waitForPreviewReady(await context.newPage(), `${origin}/`, Date.now() + 5_000, cleanupLimit);
    expect(requests).toBe(2);
  });
});

test("the probe stays behind the context network guard", async () => {
  const external: string[] = [];
  await withServer(() => html("unused"), async (_origin, context) => {
    await context.route("**/*", route => browserRegistryRoute(route, "http://127.0.0.1:1", external));
    expect((await readinessFailure(await context.newPage(), "https://example.com/preview", Date.now() + 5_000)).message).toContain("net::ERR_FAILED");
    expect(external).toEqual(["https://example.com/preview"]);
  });
});

test("a non-503 HTTP failure is reported without a retry", async () => {
  let requests = 0;
  await withServer(() => { requests++; return new Response("server crashed", { status: 500 }); }, async (origin, context) => {
    expect((await readinessFailure(await context.newPage(), `${origin}/`, Date.now() + 5_000)).message).toBe("Preview HTTP 500: server crashed");
    expect(requests).toBe(1);
  });
});

// A real hang guard for each readiness navigation; a slow but healthy commit stays well inside it.
// At worst every iteration spends the guard and both cleanup limits: 8 × (10 + 2 + 2) s = 112 s.
const commitGuard = 10_000;
const deadlineIterations = 8;

async function closeDeadlineProbe(owner: Browser, origin: string): Promise<void> {
  const context = await owner.newContext();
  try {
    const terminal = await context.newPage();
    await terminal.setContent("terminal remains usable");
    await context.newPage();
    const probe = await context.newPage();
    await probe.goto(origin, { waitUntil: "commit" });
    let commits = 0;
    probe.on("framenavigated", frame => { if (frame === probe.mainFrame()) commits++; });
    // The logical deadline sits beyond the real guard, so Chromium decides when the reload commits.
    // The probe's next timer then moves the clock to the deadline, right after the observed commit.
    const time = controlledClock();
    expectDeadline(await runOut(time, readinessFailure(probe, origin, time.clock.now() + commitGuard, time.clock)), "not HTTP-ready before the deadline");
    expect(commits).toBeGreaterThan(0);
    expect(await boundedCleanup("probe-close", () => probe.close(), cleanupLimit)).toBeNull();
    expect(context.pages()).toHaveLength(2);
    expect(await terminal.locator("body").textContent()).toBe("terminal remains usable");
  } finally { await context.close(); }
}

// The cap sits above the iterations' limits and only catches a hang.
test("a readiness deadline crossing a reload commit leaves the probe closable with other pages open", async () => {
  const owner = testBrowser();
  await withServer(async () => { await Bun.sleep(0); return html("still starting", 503); }, async origin => {
    for (let iteration = 0; iteration < deadlineIterations; iteration++) await closeDeadlineProbe(owner, origin);
  });
}, deadlineIterations * (commitGuard + 2 * cleanupLimit) + 30_000);

test("stalled response headers stop at the shared deadline", async () => {
  await withServer(() => new Promise<Response>(() => {}), async (origin, context) => {
    const page = await context.newPage();
    let canceled = false;
    page.on("requestfailed", request => { canceled = request.failure()?.errorText === "net::ERR_ABORTED"; });
    const { probe, navigations } = recordingProbe(page);
    const { clock } = controlledClock();
    // Chromium enforces the navigation's timeout in real time; the controlled clock makes it exact.
    expectDeadline(await readinessFailure(probe, `${origin}/`, clock.now() + 1_000, clock), "not HTTP-ready before the deadline: no complete response");
    expect(navigations).toEqual([1_000]);
    expect(canceled).toBe(true);
  });
});

// Chromium enforces each of the two navigations' timeouts in real time, at most the budget each, and
// settlement has its cleanup limit. The cap sits above their sum and only catches a hang.
const stalledBudget = 10_000;
test("a stalled 503 body stops at the shared deadline and keeps the last complete 503 body", async () => {
  let requests = 0;
  await withServer(() => {
    if (requests++ === 0) return html("Loading: prior 503", 503);
    const body = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("<!doctype html>partial")); } });
    return new Response(body, { status: 503, headers: { "content-type": "text/html" } });
  }, async (origin, context) => {
    const time = controlledClock();
    // The navigations take a known, different time on the test's clock, which the body reads must not get back.
    const navigationTimes = [250, 710];
    const { probe, navigations } = recordingProbe(await context.newPage(), () => time.advance(navigationTimes.shift() ?? 0));
    // Chromium gets ample real time per navigation, and only the test moves the clock.
    const run = readinessFailure(probe, `${origin}/`, time.clock.now() + stalledBudget, time.clock);
    const firstRead = await time.next(run);
    const retry = await time.next(run);
    retry.fire();
    const secondRead = await time.next(run);
    secondRead.fire();
    expectDeadline(await run, "last HTTP 503: <!doctype html>Loading: prior 503");
    expect(navigations).toEqual([10_000, 9_650]);
    expect({ firstRead: firstRead.delay, completed: firstRead.cleared, retry: retry.delay, secondRead: secondRead.delay }).toEqual({ firstRead: 9_750, completed: true, retry: 100, secondRead: 8_940 });
  });
}, 2 * stalledBudget + cleanupLimit + 30_000);

const previewWorker = `
let starting = 2;
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", event => {
  if (!new URL(event.request.url).pathname.startsWith("/__preview/")) return;
  const status = starting-- > 0 ? 503 : 200;
  event.respondWith(new Response("<!doctype html><script>fetch('/effect')</script>" + (status === 503 ? "Loading" : "ready"), { status, headers: { "content-type": "text/html" } }));
});`;

/** Runs in the page: registers the preview worker and waits until it controls the preview scope. */
async function activatePreviewWorker(): Promise<void> {
  const registration = await navigator.serviceWorker.register("/sw.js", { scope: "/__preview/" });
  const worker = registration.installing ?? registration.waiting ?? registration.active;
  if (!worker || worker.state === "activated") return;
  const activated = Promise.withResolvers<void>();
  worker.addEventListener("statechange", () => { if (worker.state === "activated") activated.resolve(); });
  await activated.promise;
}

test("a mounted service-worker preview is probed through its worker with page scripts disabled", async () => {
  let effects = 0;
  let previewRequests = 0;
  await withServer(request => {
    const path = new URL(request.url).pathname;
    if (path === "/sw.js") return new Response(previewWorker, { headers: { "content-type": "text/javascript" } });
    if (path === "/effect") { effects++; return new Response("ok"); }
    if (path.startsWith("/__preview/")) { previewRequests++; return new Response("bypassed the worker", { status: 404 }); }
    return html("playground");
  }, async (origin, context) => {
    const playground = await context.newPage();
    await playground.goto(`${origin}/`);
    await playground.evaluate(activatePreviewWorker);
    const probe = await context.newPage();
    await waitForPreviewReady(probe, `${origin}/__preview/3137/`, Date.now() + 5_000, cleanupLimit);
    expect(previewRequests).toBe(0);
    expect(effects).toBe(0);
  });
});
