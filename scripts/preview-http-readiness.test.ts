import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { chromium, type Browser, type BrowserContext, type Page, type Response as PageResponse } from "playwright";
import { PreviewDeadlineError, waitForPreviewReady } from "./app-matrix/product-browser";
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
  await browser?.close();
  browser = undefined;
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
async function readinessFailure(probe: Parameters<typeof waitForPreviewReady>[0], url: string, deadline: number): Promise<Error> {
  const failure = await waitForPreviewReady(probe, url, deadline, cleanupLimit).then(() => new Error("The preview became ready"), (error: unknown) => error);
  expect(failure).not.toBeInstanceOf(HarnessCleanupError);
  expect(failure).toBeInstanceOf(Error);
  return failure as Error;
}

async function expectDeadline(probe: Parameters<typeof waitForPreviewReady>[0], url: string, deadline: number, message: string): Promise<void> {
  const failure = await readinessFailure(probe, url, deadline);
  expect(failure).toBeInstanceOf(PreviewDeadlineError);
  expect(failure.message).toContain(message);
}

type Limit = { step: "navigation" | "body"; limit: number; earliest: number; latest: number };

/**
 * Wraps a real page and records each limit the probe derives from its deadline: the navigation
 * timeout, and the delay of the timer that bounds a body read. Each is bracketed by clock
 * readings taken before and after the probe computed it, so the check needs no time budget.
 */
function recordingProbe(page: Page) {
  const limits: Limit[] = [];
  let last = Date.now();
  const settled = <T>(promise: Promise<T>) => promise.finally(() => { last = Date.now(); });
  const response = (real: PageResponse) => ({
    ok: () => real.ok(),
    status: () => real.status(),
    headers: () => real.headers(),
    text: () => {
      const text = settled(real.text());
      // The probe arms its deadline timer right after asking for the body.
      recordNextTimer(delay => limits.push({ step: "body", limit: delay, earliest: last, latest: Date.now() }));
      return text;
    },
  });
  const probe = {
    context: () => ({ newCDPSession: () => page.context().newCDPSession(page) }),
    goto: async (url: string, options: { timeout: number; waitUntil: "commit" }) => {
      limits.push({ step: "navigation", limit: options.timeout, earliest: last, latest: Date.now() });
      const real = await settled(page.goto(url, options));
      return real && response(real);
    },
  };
  return { probe, limits };
}

const realSetTimeout = globalThis.setTimeout;
function recordNextTimer(record: (delay: number) => void): void {
  globalThis.setTimeout = ((handler: Parameters<typeof setTimeout>[0], delay?: number, ...rest: unknown[]) => {
    globalThis.setTimeout = realSetTimeout;
    record(delay ?? 0);
    return realSetTimeout(handler, delay, ...rest);
  }) as typeof setTimeout;
}

function fromDeadline(limits: readonly Limit[], deadline: number) {
  return limits.map(({ step, limit, earliest, latest }) => ({ step, fromDeadline: deadline - latest <= limit && limit <= deadline - earliest }));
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

async function closeDeadlineProbe(owner: Browser, origin: string): Promise<void> {
  const context = await owner.newContext();
  try {
    const terminal = await context.newPage();
    await terminal.setContent("terminal remains usable");
    await context.newPage();
    const probe = await context.newPage();
    await probe.goto(origin, { waitUntil: "commit" });
    await expectDeadline(probe, origin, Date.now() + 5, "not HTTP-ready before the deadline");
    expect(await boundedCleanup("probe-close", () => probe.close(), cleanupLimit)).toBeNull();
    expect(context.pages()).toHaveLength(2);
    expect(await terminal.locator("body").textContent()).toBe("terminal remains usable");
  } finally { await context.close(); }
}

const deadlineIterations = 32;
// Each iteration may spend a cleanup limit settling the probe and another closing it. The cap sits
// above their sum and only catches a hang.
test("a readiness deadline crossing a reload commit leaves the probe closable with other pages open", async () => {
  const owner = testBrowser();
  await withServer(async () => { await Bun.sleep(0); return html("still starting", 503); }, async origin => {
    for (let iteration = 0; iteration < deadlineIterations; iteration++) await closeDeadlineProbe(owner, origin);
  });
}, deadlineIterations * 2 * cleanupLimit + 120_000);

test("stalled response headers stop at the shared deadline", async () => {
  await withServer(() => new Promise<Response>(() => {}), async (origin, context) => {
    const page = await context.newPage();
    let canceled = false;
    page.on("requestfailed", request => { canceled = request.failure()?.errorText === "net::ERR_ABORTED"; });
    const { probe, limits } = recordingProbe(page);
    const deadline = Date.now() + 1_000;
    await expectDeadline(probe, `${origin}/`, deadline, "not HTTP-ready before the deadline: no complete response");
    expect(fromDeadline(limits, deadline)).toEqual([{ step: "navigation", fromDeadline: true }]);
    expect(canceled).toBe(true);
  });
});

test("a stalled 503 body stops at the shared deadline and keeps the last complete 503 body", async () => {
  let requests = 0;
  await withServer(() => {
    if (requests++ === 0) return html("Loading: prior 503", 503);
    const body = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("<!doctype html>partial")); } });
    return new Response(body, { status: 503, headers: { "content-type": "text/html" } });
  }, async (origin, context) => {
    const { probe, limits } = recordingProbe(await context.newPage());
    const deadline = Date.now() + 2_000;
    await expectDeadline(probe, `${origin}/`, deadline, "last HTTP 503: <!doctype html>Loading: prior 503");
    expect(fromDeadline(limits, deadline)).toEqual((["navigation", "body", "navigation", "body"] as const).map(step => ({ step, fromDeadline: true })));
  });
});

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
