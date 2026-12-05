import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { waitForPreviewReady } from "./app-matrix/product-browser";
import { browserRegistryRoute } from "./app-matrix/registry-request";
import { boundedCleanup } from "./app-matrix/cleanup";

// Tests here start real processes or browsers. The limit only catches a hang.
setDefaultTimeout(120_000);

// Real Chromium against loopback servers: the probe page must reach the preview the way the
// application page will (same context, routing, service worker and redirects) without running it.

let browser: Browser;
beforeAll(async () => { browser = await chromium.launch({ headless: true }); });
afterAll(async () => { await browser?.close(); });

const html = (body: string, status = 200) => new Response(`<!doctype html>${body}`, { status, headers: { "content-type": "text/html" } });

async function withServer(fetch: (request: Request) => Response | Promise<Response>, run: (origin: string, context: BrowserContext) => Promise<void>): Promise<void> {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
  const context = await browser.newContext({ serviceWorkers: "allow" });
  try { await run(server.url.origin, context); }
  finally {
    await context.close();
    await server.stop(true);
  }
}

async function expectReadinessFailure(probe: Page, url: string, deadline: number, message: string): Promise<void> {
  const failure = await waitForPreviewReady(probe, url, deadline, 2_000).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(Error);
  expect(String(failure)).toContain(message);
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
    await waitForPreviewReady(probe, `${origin}/`, Date.now() + 5_000, 2_000);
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
    await waitForPreviewReady(await context.newPage(), `${origin}/`, Date.now() + 5_000, 2_000);
    expect(requests).toBe(2);
  });
});

test("the probe stays behind the context network guard", async () => {
  const external: string[] = [];
  await withServer(() => html("unused"), async (_origin, context) => {
    await context.route("**/*", route => browserRegistryRoute(route, "http://127.0.0.1:1", external));
    const failure = await waitForPreviewReady(await context.newPage(), "https://example.com/preview", Date.now() + 5_000, 2_000).catch(error => error);
    expect(String(failure)).toContain("net::ERR_FAILED");
    expect(external).toEqual(["https://example.com/preview"]);
  });
});

test("a non-503 HTTP failure is reported without a retry", async () => {
  let requests = 0;
  await withServer(() => { requests++; return new Response("server crashed", { status: 500 }); }, async (origin, context) => {
    await expectReadinessFailure(await context.newPage(), `${origin}/`, Date.now() + 5_000, "Preview HTTP 500: server crashed");
    expect(requests).toBe(1);
  });
});

async function closeDeadlineProbe(origin: string): Promise<void> {
  const context = await browser.newContext();
  try {
    const terminal = await context.newPage();
    await terminal.setContent("terminal remains usable");
    await context.newPage();
    const probe = await context.newPage();
    await probe.goto(origin, { waitUntil: "commit" });
    await expectReadinessFailure(probe, origin, Date.now() + 5, "not HTTP-ready before the deadline");
    expect(await boundedCleanup("probe-close", () => probe.close(), 2_000)).toBeNull();
    expect(context.pages()).toHaveLength(2);
    expect(await terminal.locator("body").textContent()).toBe("terminal remains usable");
  } finally { await context.close(); }
}

test("a readiness deadline crossing a reload commit leaves the probe closable with other pages open", async () => {
  await withServer(async () => { await Bun.sleep(0); return html("still starting", 503); }, async origin => {
    for (let iteration = 0; iteration < 32; iteration++) await closeDeadlineProbe(origin);
  });
});

test("stalled response headers stop at the shared deadline", async () => {
  await withServer(() => new Promise<Response>(() => {}), async (origin, context) => {
    const probe = await context.newPage();
    let canceled = false;
    probe.on("requestfailed", request => { canceled = request.failure()?.errorText === "net::ERR_ABORTED"; });
    const started = performance.now();
    await expectReadinessFailure(probe, `${origin}/`, Date.now() + 1_000, "not HTTP-ready before the deadline: no complete response");
    // Well past the 1 s deadline on a loaded runner, and well short of Playwright's 30 s navigation default.
    expect(performance.now() - started).toBeLessThan(15_000);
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
    const probe = await context.newPage();
    const started = performance.now();
    await expectReadinessFailure(probe, `${origin}/`, Date.now() + 2_000, "last HTTP 503: <!doctype html>Loading: prior 503");
    // Well past the 2 s deadline on a loaded runner; without the deadline the read never ends.
    expect(performance.now() - started).toBeLessThan(15_000);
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
    await playground.evaluate(async () => {
      const registration = await navigator.serviceWorker.register("/sw.js", { scope: "/__preview/" });
      const worker = registration.installing ?? registration.waiting ?? registration.active;
      if (worker?.state === "activated") return;
      await new Promise<void>(resolve => worker?.addEventListener("statechange", () => { if (worker.state === "activated") resolve(); }));
    });
    const probe = await context.newPage();
    await waitForPreviewReady(probe, `${origin}/__preview/3137/`, Date.now() + 5_000, 2_000);
    expect(previewRequests).toBe(0);
    expect(effects).toBe(0);
  });
});
