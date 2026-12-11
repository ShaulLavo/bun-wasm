import assert from "node:assert/strict";
import { navigateTestPage } from "./navigate-test-page.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { chromium, webkit, type BrowserContext } from "playwright";
import { browserBuildConfig, buildClassicWorker } from "../../scripts/browser-build";

const scratch = await mkdtemp(join(tmpdir(), "bun-wasm-navigation-"));
let server: ReturnType<typeof Bun.serve> | undefined;
let context: BrowserContext | undefined;
let cleaning: Promise<void> | undefined;
function cleanup(): Promise<void> {
  return cleaning ??= (async () => {
    try { await context?.close(); }
    finally { await server?.stop(true); await rm(scratch, { recursive: true, force: true }); }
  })();
}
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => { void cleanup().finally(() => process.exit(1)); });
const hang = setTimeout(() => { void cleanup().finally(() => process.exit(1)); }, 240000);

try {
  const entry = resolve(import.meta.dir, "browser-preview-navigation-main.ts");
  const built = await Bun.build(browserBuildConfig([entry], scratch, { splitting: false }));
  assert(built.success, built.logs.map(String).join("\n"));
  const script = built.outputs.find(output => output.path.endsWith(".js"));
  assert(script);
  const sw = await buildClassicWorker(resolve(import.meta.dir, "../src/sw.ts"), scratch, { __PREVIEW_SOCKET_SCRIPT__: '""' }, entry);
  const worker = sw.outputs[0];
  assert(worker);
  const fallbacks: string[] = [];
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch(request) {
    const path = new URL(request.url).pathname;
    const headers = { "cache-control": "no-store", "cross-origin-opener-policy": "same-origin", "cross-origin-embedder-policy": "require-corp" };
    if (path.endsWith("/sw.js")) return new Response(worker, { headers: { ...headers, "content-type": "text/javascript" } });
    if (path.endsWith("/main.js")) return new Response(script, { headers: { ...headers, "content-type": "text/javascript" } });
    if (path.includes("/__preview/")) { fallbacks.push(path); return new Response("Network fallback", { status: 502 }); }
    return new Response('<!doctype html><body><script type="module" src="./main.js"></script></body>', { headers: { ...headers, "content-type": "text/html" } });
  } });
  for (const type of [chromium, webkit]) {
    context = await type.launchPersistentContext(join(scratch, type.name()));
    const page = await context.newPage();
    // Page timers follow real time until a check fast-forwards them; native watchdogs do not move.
    await page.clock.install();
    page.on("console", message => { if (message.type() === "error") console.error(type.name(), message.text()); });
    page.on("pageerror", error => console.error(type.name(), error.message));
    await navigateTestPage(page, server.url.href + "nested/app/");
    assert.equal(await page.evaluate(() => Reflect.get(globalThis, "navigationFixture").ready), "ready");
    const fixture = {
      url: (path: string) => page.evaluate(path => Reflect.get(globalThis, "navigationFixture").url(path), path),
      count: (path: string) => page.evaluate(path => Reflect.get(globalThis, "navigationFixture").count(path), path),
      async requests(path: string, count: number) {
        const started = Date.now();
        while (await this.count(path) < count) {
          if (Date.now() - started > 30000) throw new Error(`${path} was not requested ${count} times`);
          await page.waitForTimeout(100);
        }
      },
      async open(path: string) {
        const preview = await this.url(path);
        await page.evaluate(({ preview, id }) => { const iframe = document.createElement("iframe"); iframe.id = id; iframe.src = preview; document.body.append(iframe); }, { preview, id: path.slice(1) });
        await page.frameLocator(`#${path.slice(1)}`).locator('[role="status"]').waitFor();
        // The loading page shows its status before the service worker forwards the guest request.
        await this.requests(path, 1);
        return preview;
      },
      close: (path: string) => page.locator(`#${path.slice(1)}`).evaluate(element => element.remove()),
    };
    for (const status of [201, 404]) {
      const target = `/slow-${status}`;
      const preview = await page.evaluate(target => Reflect.get(globalThis, "navigationFixture").url(target), target) + "#kept-fragment";
      await page.evaluate(preview => { const iframe = document.createElement("iframe"); iframe.src = preview; document.body.append(iframe); }, preview);
      await page.frameLocator("iframe").locator('[role="status"]').waitFor().catch(async error => {
        console.error(JSON.stringify(await Promise.all(page.frames().map(async frame => ({ url: frame.url(), html: await frame.content().catch(String) })))));
        throw error;
      });
      const loadingFrame = page.frames().find(frame => frame !== page.mainFrame());
      assert(loadingFrame);
      await Promise.all([loadingFrame.waitForNavigation({ waitUntil: "domcontentloaded" }), loadingFrame.evaluate(() => location.reload())]);
      await page.frameLocator("iframe").locator('[role="status"]').waitFor();
      const started = Date.now();
      // Cross WebKit's native 70-second pre-head watchdog once. This is a regression stimulus.
      await page.waitForTimeout(type === webkit && status === 201 ? 75000 : 0);
      await fixture.requests(target, 1);
      const response = page.waitForResponse(reply => reply.url() === preview.split("#")[0] && reply.status() === status);
      await page.evaluate(({ target, status }) => Reflect.get(globalThis, "navigationFixture").answer(target, status, `Original guest ${status}`), { target, status });
      const delivered = await response;
      assert.equal(delivered.headers()["x-guest-response"], "original");
      assert.equal(delivered.headers()["referrer-policy"], "no-referrer");
      await page.frameLocator("iframe").locator("h1").waitFor();
      assert.equal(await page.frameLocator("iframe").locator("h1").innerText(), `Original guest ${status}`);
      const frame = page.frames().find(frame => frame !== page.mainFrame());
      assert.equal(frame?.url(), preview);
      assert.equal(await page.evaluate(target => Reflect.get(globalThis, "navigationFixture").count(target), target), 1);
      await page.locator("iframe").evaluate(element => element.remove());
      console.log(JSON.stringify({ browser: type.name(), status, headers: "preserved", url: "original", guestRequests: 1, waitMs: Date.now() - started }));
    }
    const failure = "The preview request failed. Try again";
    const offersReload = async (id: string) => {
      await page.frameLocator(`#${id}`).getByText("Taking longer than expected?").waitFor({ timeout: 10000 });
      assert.equal(await page.frameLocator(`#${id}`).locator('[role="status"]').innerText(), "Waiting for the development server…");
    };

    // The final hop to the guest document fails before any byte, at once or after a second. WebKit
    // keeps the loading document, which shows the failure; only its link asks the guest again.
    const webkitFinalHop = async (path: string) => {
      const frame = page.frameLocator(`#${path.slice(1)}`);
      await frame.getByText(failure).waitFor({ timeout: 30000 });
      assert.equal(await fixture.count(path), 1);
      await frame.getByRole("link", { name: "Try again" }).click();
      await fixture.requests(path, 2);
      await page.evaluate(path => Reflect.get(globalThis, "navigationFixture").answer(path, 200, "Recovered guest"), path);
      await frame.locator("h1").waitFor({ timeout: 30000 });
      assert.equal(await frame.locator("h1").innerText(), "Recovered guest");
    };
    // Chromium commits the guest document on its response head, so a failed body leaves the frame
    // on the guest URL rather than on the loading document.
    const chromiumFinalHop = async (path: string, preview: string) => {
      const committed = await (await page.locator(`#${path.slice(1)}`).elementHandle())?.contentFrame();
      assert(committed, `${path} has no frame`);
      await committed.waitForURL(preview, { waitUntil: "commit", timeout: 30000 });
    };
    for (const [path, delayMs] of [["/final-hop", 0], ["/late-final-hop", 1000]] as const) {
      const preview = await fixture.open(path);
      await page.evaluate(({ path, delayMs }) => Reflect.get(globalThis, "navigationFixture").fail(path, delayMs), { path, delayMs });
      await (type === webkit ? webkitFinalHop(path) : chromiumFinalHop(path, preview));
      console.log(JSON.stringify({ browser: type.name(), path, finalHop: type === webkit ? "failure, then recovered by its link" : "committed", guestRequests: await fixture.count(path) }));
      await fixture.close(path);
    }

    // A download cancelled before any byte is the viewer's choice, not a lost response.
    const cancelled = new Promise<void>(resolve => page.once("download", download => { void download.cancel().then(resolve); }));
    await fixture.open("/cancelled-download");
    await page.evaluate(() => Reflect.get(globalThis, "navigationFixture").head("/cancelled-download", "attachment"));
    await cancelled;
    await page.frameLocator("#cancelled-download").getByText(failure).waitFor({ timeout: 30000 });
    assert.equal(await fixture.count("/cancelled-download"), 1);
    await fixture.close("/cancelled-download");

    // A redirect to the same preview URL is followed as a new navigation, which renders.
    const redirected = await fixture.open("/redirected");
    await page.evaluate(location => Reflect.get(globalThis, "navigationFixture").redirect("/redirected", location), redirected);
    await fixture.requests("/redirected", 2);
    await page.evaluate(() => Reflect.get(globalThis, "navigationFixture").answer("/redirected", 200, "Redirected guest"));
    await page.frameLocator("#redirected").locator("h1").waitFor({ timeout: 30000 });
    assert.equal(await page.frameLocator("#redirected").locator("h1").innerText(), "Redirected guest");
    await fixture.close("/redirected");
    console.log(JSON.stringify({ browser: type.name(), cancelledDownload: "one request", redirect: "rendered" }));

    // A response whose first byte comes late, and an attachment the browser downloads, each reached
    // the page: neither is requested again, however long the loading document stays. Meanwhile a
    // response fails right after its first chunk; whatever the worker saw, a WebKit loading document
    // still here after the stall bound keeps waiting and offers a reload.
    const delivered = [{ path: "/slow-byte", disposition: "" }, { path: "/attachment", disposition: "attachment" }];
    for (const { path } of delivered.concat({ path: "/partial-hop", disposition: "" })) await fixture.open(path);
    const partial = await fixture.url("/partial-hop");
    for (const { path, disposition } of delivered) await page.evaluate(({ path, disposition }) => Reflect.get(globalThis, "navigationFixture").head(path, disposition), { path, disposition });
    // The worker reports the partial response committed, though WebKit never shows it.
    const partialFrame = await (await page.locator("#partial-hop").elementHandle())?.contentFrame();
    const partialCommitted = type === webkit ? page.waitForResponse(async response => response.frame() === partialFrame && response.url().endsWith("/status") && (await response.text().catch(() => "")).includes('"committed"'), { timeout: 30000 }) : undefined;
    await page.evaluate(() => Reflect.get(globalThis, "navigationFixture").partial("/partial-hop"));
    // Longer than any stall a loading document could mistake for a lost response.
    await page.waitForTimeout(12000);
    // WebKit keeps the loading document until the first byte and drops its status requests meanwhile;
    // that is not a failure.
    if (type === webkit) assert.equal(await page.frameLocator("#slow-byte").locator('[role="status"]').innerText(), "Waiting for the development server…");
    for (const { path } of delivered) {
      assert.equal(await fixture.count(path), 1, `${path} was requested again`);
      await page.evaluate(path => Reflect.get(globalThis, "navigationFixture").finish(path, "Late guest"), path);
    }
    await page.frameLocator("#slow-byte").locator("h1").waitFor({ timeout: 30000 });
    assert.equal(await page.frameLocator("#slow-byte").locator("h1").innerText(), "Late guest");
    if (type === webkit) {
      assert(partialFrame);
      await partialCommitted;
      // Past the 30-second stall bound, both loading documents keep waiting and offer a reload.
      await page.clock.fastForward(30000);
      await Promise.all(["partial-hop", "attachment"].map(offersReload));
    } else {
      await (await (await page.locator("#partial-hop").elementHandle())?.contentFrame())?.waitForURL(partial, { waitUntil: "commit", timeout: 30000 });
    }
    for (const { path } of delivered.concat({ path: "/partial-hop", disposition: "" })) {
      assert.equal(await fixture.count(path), 1, `${path} was requested again`);
      await fixture.close(path);
    }
    console.log(JSON.stringify({ browser: type.name(), slowFirstByte: "one request", attachment: "one request", partialHop: type === webkit ? "offered a reload after the stall bound" : "committed" }));
    const abandoned = await page.evaluate(() => Reflect.get(globalThis, "navigationFixture").url("/abandoned"));
    await page.evaluate(preview => { const iframe = document.createElement("iframe"); iframe.src = preview; document.body.append(iframe); }, abandoned);
    await page.frameLocator("iframe").locator('[role="status"]').waitFor();
    // The guest request must be in flight before the frame navigates away from it.
    await fixture.requests("/abandoned", 1);
    const frame = page.frames().find(frame => frame !== page.mainFrame());
    assert(frame);
    const loadingURL = frame.url().split("#")[0];
    await Promise.all([frame.waitForURL("about:blank"), frame.evaluate(() => location.replace("about:blank"))]);
    await page.evaluate(() => Reflect.get(globalThis, "navigationFixture").answer("/abandoned", 200, "Closed preview body"));
    const probe = await context.newPage();
    let state: number | undefined;
    do { state = (await navigateTestPage(probe, loadingURL + "/status"))?.status(); } while (state === 403);
    assert.equal(state, 410);
    await probe.close();
    assert.equal(await page.evaluate(() => Reflect.get(globalThis, "navigationFixture").count("/abandoned")), 1);
    await page.locator("iframe").evaluate(element => element.remove());
    console.log(JSON.stringify({ browser: type.name(), navigationAway: "pending response released", guestRequests: 1 }));
    await context.close();
    context = undefined;
  }
  assert.deepEqual(fallbacks, []);
} finally { clearTimeout(hang); await cleanup(); }
