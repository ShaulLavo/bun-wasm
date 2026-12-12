import { expect, test } from "bun:test";
import { chromium, webkit, type Browser, type BrowserContext, type Page, type Response as PageResponse } from "playwright";
import { withGuestSite } from "./browser-guest-page";
import { ready, terminalText, writeFile } from "../web/tests/playground.mjs";
import { stopForeground } from "../web/tests/foreground";
import { pollPage } from "../web/tests/page-poll";

// The development-HTML client against an actual `bun --hot` server in the Waffle playground, on the
// browser-guest site. The protocol cases against a fixture server live in dev-html-browser.test.ts.

async function until(check: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!await check()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for test observation");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

async function submitActual(page: Page, command: string): Promise<void> {
  await page.evaluate(command => {
    const value: unknown = Reflect.get(globalThis, "playground");
    if (!value || typeof value !== "object" || !("shell" in value)) throw new Error("Missing shell");
    const shell = value.shell;
    if (!shell || typeof shell !== "object" || !("submit" in shell) || typeof shell.submit !== "function") throw new Error("Missing shell submit");
    void shell.submit(command);
  }, command);
}

async function actualListening(page: Page, enabled: boolean): Promise<void> {
  await page.waitForFunction(enabled => {
    const value: unknown = Reflect.get(globalThis, "playground");
    if (!value || typeof value !== "object" || !("previews" in value)) return false;
    const previews = value.previews;
    if (!previews || typeof previews !== "object" || !("serves" in previews) || typeof previews.serves !== "function") return false;
    return previews.serves(5173) === enabled;
  }, enabled, { timeout: 15_000 });
}

/** A preview navigation lands on the loading document first (web/src/preview-navigation.ts), which
 * replaces itself with the guest's document once the server answers. Returns that document's
 * response once the document has been parsed: the response arrives with its headers, and a guest
 * can stream the rest of its HTML, an injected client included, later. */
async function gotoPreview(page: Page, url: string, timeout = 60_000): Promise<PageResponse> {
  // One deadline for every step, so a caller can keep it well inside its test's own.
  const deadline = performance.now() + timeout;
  const left = () => Math.max(1, Math.round(deadline - performance.now()));
  // Only the page's own document counts, not an iframe that navigates to the same URL.
  const document = page.waitForResponse(response => response.url() === url && response.request().isNavigationRequest() && response.frame() === page.mainFrame() && response.status() < 300, { timeout });
  document.catch(() => {});
  await page.goto(url, { timeout: left() });
  const response = await document;
  await page.waitForURL(url, { waitUntil: "domcontentloaded", timeout: left() });
  return response;
}

/** A server that answers `/app` the way a preview does: first a redirect to a loading document that
 * replaces itself with `/app`, then `200` at once with the page's head, and the dev marker in a
 * later chunk. */
function lateMarkerServer(): ReturnType<typeof Bun.serve> {
  let visits = 0;
  const encoder = new TextEncoder();
  return Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const { pathname } = new URL(request.url);
    // Like web/src/preview-navigation.ts, the loading document finishes loading first and replaces
    // itself once the server answers.
    if (pathname === "/loading") return new Response('<!doctype html><script>addEventListener("load", () => setTimeout(() => location.replace("/app"), 100))</script>', { headers: { "content-type": "text/html" } });
    if (pathname !== "/app") return new Response("missing", { status: 404 });
    if (visits++ === 0) return new Response(null, { status: 307, headers: { location: "/loading" } });
    const body = new ReadableStream<Uint8Array>({ async start(controller) {
      controller.enqueue(encoder.encode("<!doctype html><html><head><title>late</title></head><body><p>first chunk</p>"));
      await Bun.sleep(500);
      controller.enqueue(encoder.encode('<script data-bun-wasm-dev type="module"></script></body></html>'));
      controller.close();
    } });
    return new Response(body, { headers: { "content-type": "text/html" } });
  } });
}

/** The counter page is ready once its script has enabled `#increment`. While the loading document
 * or a partly parsed guest document has no button yet, it is not. */
function counterReady(): boolean {
  return document.querySelector<HTMLButtonElement>("#increment")?.disabled === false;
}

for (const browserName of (process.env.BUN_WASM_TEST_BROWSERS ?? "chromium,webkit").split(",")) {
  test(`${browserName}: the counter readiness check waits for a button that a delayed script adds and enables`, async () => {
    if (browserName !== "chromium" && browserName !== "webkit") throw new Error(`Unsupported browser ${browserName}`);
    const browser = await (browserName === "chromium" ? chromium : webkit).launch();
    try {
      const page = await browser.newPage();
      await page.setContent('<h1 id="message">Loading</h1>');
      const enabled = page.waitForFunction(counterReady, undefined, { timeout: 20_000 });
      expect(await page.evaluate(counterReady)).toBe(false);
      await page.evaluate(() => document.body.insertAdjacentHTML("beforeend", '<button id="increment" type="button" disabled>Increment</button>'));
      expect(await page.evaluate(counterReady)).toBe(false);
      await page.evaluate(() => { setTimeout(() => { document.querySelector<HTMLButtonElement>("#increment")!.disabled = false; }, 200); });
      await enabled;
      expect(await page.evaluate(() => document.querySelector<HTMLButtonElement>("#increment")?.disabled)).toBe(false);
    } finally {
      await browser.close();
    }
  }, 60_000);

  test(`${browserName}: a preview's dev marker streamed after its response headers is counted`, async () => {
    if (browserName !== "chromium" && browserName !== "webkit") throw new Error(`Unsupported browser ${browserName}`);
    const server = lateMarkerServer();
    let browser: Browser | undefined;
    try {
      browser = await (browserName === "chromium" ? chromium : webkit).launch();
      const page = await browser.newPage();
      const url = new URL("/app", server.url).href;
      await gotoPreview(page, url, 15_000);
      expect(await page.locator("[data-bun-wasm-dev]").count()).toBe(1);
    } finally {
      // A failed launch still stops the server.
      await Promise.all([browser?.close(), server.stop(true)]);
    }
  }, 60_000);

  test(`${browserName}: actual Waffle filesystem commit updates the same running HTML document`, async () => {
    await withGuestSite(browserName, "bun-wasm-dev-html-actual", actualWaffleDocument);
  }, 300_000);
}

async function actualWaffleDocument(browser: Browser, url: string): Promise<void> {
  let context: BrowserContext | undefined;
  let app: Page | undefined;
  let preview: Page | undefined;
  const evidence: unknown[] = [];
  try {
    context = await browser.newContext();
    app = await context.newPage();
    await app.goto(`${url}?engine=browser&prompt=off`);
    expect(await ready(app)).toContain("ready");
    const html = await Bun.file(new URL("../sandbox/template-hono/src/page.html", import.meta.url)).text();
    const counter = new Bun.Transpiler({ loader: "ts" }).transformSync(await Bun.file(new URL("../sandbox/template-hono/counter.ts", import.meta.url)).text());
    const entry = `import html from "./page.html" with {type:"text"};
const state = globalThis.actualHtmlServer ??= {runs:0, server:null};
const run = ++state.runs;
const server = Bun.serve({hostname:"127.0.0.1",port:5173,fetch(request) {
  if (new URL(request.url).pathname === "/counter.ts") return new Response(${JSON.stringify(counter)},{headers:{"content-type":"text/javascript"}});
  return new Response(html,{headers:{"content-type":"text/html","x-dev-pid":String(process.pid),"x-dev-run":String(run),"x-dev-same-server":String(server===state.server)}});
}}); state.server ??= server;`;
    await writeFile(app, "/home/user/page.html", html);
    await writeFile(app, "/home/user/server.ts", entry);
    await submitActual(app, "bun --hot run server.ts");
    const previewUrl: unknown = await pollPage(app, async () => {
      const value: unknown = Reflect.get(globalThis, "playground");
      if (!value || typeof value !== "object" || !("previews" in value)) return null;
      const previews = value.previews;
      if (!previews || typeof previews !== "object" || !("serves" in previews) || typeof previews.serves !== "function" || !("url" in previews) || typeof previews.url !== "function") return null;
      if (!previews.serves(5173)) return null;
      return await Reflect.get(previews, "ready") === "ready" ? previews.url(5173) : null;
    }, undefined, { timeout: 60_000 });
    if (typeof previewUrl !== "string") throw new Error("Missing actual listener URL");
    preview = await app.context().newPage();
    await preview.addInitScript(() => {
      const observed: { kind: string; value: unknown; time: number }[] = [];
      Reflect.set(window, "actualDevEvents", observed);
      const define = Object.defineProperty;
      Object.defineProperty = function(target, key, descriptor) {
        if (target === window && key === "WebSocket" && typeof descriptor.value === "function") {
          const Socket = descriptor.value;
          descriptor = { ...descriptor, value: class extends Socket {
            constructor(...args: unknown[]) {
              super(...args);
              this.addEventListener("message", (event: MessageEvent) => observed.push({ kind: "notice", value: event.data, time: performance.now() }));
            }
          } };
        }
        return define(target, key, descriptor);
      };
      const fetch = window.fetch;
      window.fetch = Object.assign(async function(input: RequestInfo | URL, init?: RequestInit) {
        if (new Headers(init?.headers).get("x-bun-wasm-dev-raw") === "1") observed.push({ kind: "GET", value: input instanceof Request ? input.url : String(input), time: performance.now() });
        const response = await fetch(input, init);
        const stamp = response.headers.get("x-bun-wasm-dev-stamp");
        if (stamp) observed.push({ kind: "response", value: { stamp, pid: response.headers.get("x-dev-pid"), run: response.headers.get("x-dev-run"), same: response.headers.get("x-dev-same-server") }, time: performance.now() });
        return response;
      }, fetch);
    });
    const initial = await gotoPreview(preview, previewUrl);
    const initialHeaders = await initial.allHeaders();
    const pid = initialHeaders["x-dev-pid"];
    expect(pid).toBeTruthy();
    expect(initialHeaders["x-dev-same-server"]).toBe("true");
    await preview.waitForFunction(counterReady);
    await preview.evaluate(() => {
      Reflect.set(window, "actualIdentity", { document, window, root: document.documentElement, head: document.head, body: document.body, button: document.querySelector("#increment"), output: document.querySelector("#count"), url: location.href });
      new MutationObserver(() => {
        Reflect.get(window, "actualDevEvents").push({ kind: "DOM", value: document.querySelector("#message")?.textContent, time: performance.now() });
      }).observe(document.querySelector("#message")!, { subtree: true, childList: true, characterData: true });
    });
    await preview.locator("#increment").click();
    expect(await preview.locator("#count").evaluate(node => Reflect.get(node, "value"))).toBe("1");
    let navigations = 0;
    preview.on("framenavigated", () => { navigations++; });
    await writeFile(app, "/home/user/page.html", html.replace("Hello from hono", "Actual Waffle update"));
    await preview.waitForFunction(() => document.querySelector("#message")?.textContent === "Actual Waffle update", undefined, { timeout: 30_000 });
    expect(await preview.locator("#count").evaluate(node => Reflect.get(node, "value"))).toBe("1");
    expect(await preview.evaluate(() => {
      const old = Reflect.get(window, "actualIdentity");
      return old.document === document && old.window === window && old.root === document.documentElement && old.head === document.head && old.body === document.body && old.button === document.querySelector("#increment") && old.output === document.querySelector("#count") && old.url === location.href;
    })).toBe(true);
    await preview.locator("#increment").click();
    expect(await preview.locator("#count").evaluate(node => Reflect.get(node, "value"))).toBe("2");
    const events: { kind: string; value: unknown; time: number }[] = await preview.evaluate(() => Reflect.get(window, "actualDevEvents"));
    const get = events.findIndex(event => event.kind === "GET");
    const notice = events.findIndex(event => event.kind === "notice");
    const response = events.findIndex(event => event.kind === "response");
    const dom = events.findIndex(event => event.kind === "DOM");
    expect(notice).toBeGreaterThanOrEqual(0);
    expect(get).toBeGreaterThan(notice);
    expect(response).toBeGreaterThan(get);
    expect(dom).toBeGreaterThan(response);
    expect(JSON.stringify(events[response]?.value)).toContain(`"pid":"${pid}"`);
    expect(JSON.stringify(events[response]?.value)).toContain('"same":"true"');
    expect(navigations).toBe(0);
    await writeFile(app, "/home/user/server.ts", "const invalid = ;");
    const terminal = app;
    await until(async () => (await terminalText(terminal)).includes("SyntaxError"));
    expect(await preview.locator("#message").textContent()).toBe("Actual Waffle update");
    await writeFile(app, "/home/user/page.html", html.replace("Hello from hono", "Repaired Waffle update"));
    await writeFile(app, "/home/user/server.ts", entry);
    await preview.waitForFunction(() => document.querySelector("#message")?.textContent === "Repaired Waffle update", undefined, { timeout: 30_000 });
    expect(await preview.locator("#count").evaluate(node => Reflect.get(node, "value"))).toBe("2");
    evidence.push({ pid, initialHeaders, events, repairedEvents: await preview.evaluate(() => Reflect.get(window, "actualDevEvents")), terminal: await terminalText(app) });
    for (const mode of [
      { name: "non-hot", command: "bun run server.ts", entry },
      { name: "production", command: "NODE_ENV=production bun --hot run server.ts", entry },
      { name: "development-false", command: "bun --hot run server.ts", entry: entry.replace("Bun.serve({", "Bun.serve({development:false,") },
      { name: "hmr-false", command: "bun --hot run server.ts", entry: entry.replace("Bun.serve({", "Bun.serve({development:{hmr:false},") },
    ]) {
      await stopForeground(app);
      await actualListening(app, false);
      await writeFile(app, "/home/user/server.ts", mode.entry);
      await submitActual(app, mode.command);
      await actualListening(app, true);
      const response = await gotoPreview(preview, previewUrl);
      const headers = await response.allHeaders();
      expect(headers["x-bun-wasm-dev-stamp"]).toBeUndefined();
      expect(await preview.locator("[data-bun-wasm-dev]").count()).toBe(0);
      const initialStamp: unknown = JSON.parse(initialHeaders["x-bun-wasm-dev-stamp"]!);
      if (!initialStamp || typeof initialStamp !== "object" || !("server" in initialStamp) || typeof initialStamp.server !== "string") throw new Error("Missing initial instance");
      const privateRoute = await preview.evaluate(async path => {
        const response = await fetch(path);
        return { type: response.headers.get("content-type"), body: await response.text() };
      }, `/_bun/wasm-dev/${initialStamp.server}/client.js`);
      expect(privateRoute.type).toContain("text/html");
      expect(privateRoute.body).not.toContain("data-bun-wasm-dev");
      evidence.push({ mode: mode.name, headers, privateRouteType: privateRoute.type });
    }
  } finally {
    if (process.env.DEV_HTML_EVIDENCE_DIR) await Bun.write(`${process.env.DEV_HTML_EVIDENCE_DIR}/actual-waffle.json`, JSON.stringify(evidence, null, 2));
    if (app) await stopForeground(app).catch(() => {});
    await preview?.close();
    await app?.close();
    await context?.close();
  }
}
