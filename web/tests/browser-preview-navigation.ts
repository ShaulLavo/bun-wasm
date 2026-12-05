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
    page.on("console", message => { if (message.type() === "error") console.error(type.name(), message.text()); });
    page.on("pageerror", error => console.error(type.name(), error.message));
    await navigateTestPage(page, server.url.href + "nested/app/");
    assert.equal(await page.evaluate(() => Reflect.get(globalThis, "navigationFixture").ready), "ready");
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
    // The final hop to the guest document fails. WebKit keeps the loading document when a
    // navigation fails before it commits; the loading document requests the preview once more on
    // its own, and after a second failure it offers a retry link instead of waiting forever.
    const finalHop = await page.evaluate(() => Reflect.get(globalThis, "navigationFixture").url("/final-hop"));
    await page.evaluate(preview => { const iframe = document.createElement("iframe"); iframe.src = preview; document.body.append(iframe); }, finalHop);
    await page.frameLocator("iframe").locator('[role="status"]').waitFor();
    await page.evaluate(() => Reflect.get(globalThis, "navigationFixture").fail("/final-hop"));
    const recovered = Date.now();
    const finalHopFrame = () => page.frames().find(frame => frame !== page.mainFrame());
    if (type === webkit) {
      const guestRequests = async (count: number) => {
        while (await page.evaluate(() => Reflect.get(globalThis, "navigationFixture").count("/final-hop")) < count) {
          if (Date.now() - recovered > 60000) throw new Error(`The loading document did not request the preview again: ${await finalHopFrame()?.content().catch(String)}`);
          await page.waitForTimeout(100);
        }
      };
      // The loading document retries once on its own.
      await guestRequests(2);
      await page.frameLocator("iframe").locator('[role="status"]').waitFor();
      await page.evaluate(() => Reflect.get(globalThis, "navigationFixture").fail("/final-hop"));
      // A second failure is shown with a link instead of another silent wait.
      const tryAgain = page.frameLocator("iframe").getByRole("link", { name: "Try again" });
      await tryAgain.waitFor({ timeout: 30000 });
      assert.match(await page.frameLocator("iframe").locator('[role="status"]').innerText(), /The preview request failed/);
      await tryAgain.click();
      await guestRequests(3);
      await page.evaluate(() => Reflect.get(globalThis, "navigationFixture").answer("/final-hop", 200, "Recovered guest"));
      await page.frameLocator("iframe").locator("h1").waitFor({ timeout: 30000 });
      assert.equal(await page.frameLocator("iframe").locator("h1").innerText(), "Recovered guest");
      assert.equal(finalHopFrame()?.url(), finalHop);
    } else {
      // Chromium commits the guest document on its response head, so a failed body leaves the
      // frame on the guest URL rather than on the loading document.
      await finalHopFrame()?.waitForURL(finalHop, { waitUntil: "commit", timeout: 30000 });
    }
    await page.locator("iframe").evaluate(element => element.remove());
    console.log(JSON.stringify({ browser: type.name(), finalHop: type === webkit ? "recovered" : "committed", guestRequests: await page.evaluate(() => Reflect.get(globalThis, "navigationFixture").count("/final-hop")), waitMs: Date.now() - recovered }));

    // A response whose first byte comes late, and an attachment the browser downloads, each reached
    // the page: neither is requested again, however long the loading document stays.
    const delivered = [{ path: "/slow-byte", disposition: "" }, { path: "/attachment", disposition: "attachment" }];
    for (const { path } of delivered) {
      const preview = await page.evaluate(path => Reflect.get(globalThis, "navigationFixture").url(path), path);
      await page.evaluate(({ preview, id }) => { const iframe = document.createElement("iframe"); iframe.id = id; iframe.src = preview; document.body.append(iframe); }, { preview, id: path.slice(1) });
      await page.frameLocator(`#${path.slice(1)}`).locator('[role="status"]').waitFor();
    }
    for (const { path, disposition } of delivered) await page.evaluate(({ path, disposition }) => Reflect.get(globalThis, "navigationFixture").head(path, disposition), { path, disposition });
    // Longer than any stall a loading document could mistake for a lost response.
    await page.waitForTimeout(12000);
    for (const { path } of delivered) {
      assert.equal(await page.evaluate(path => Reflect.get(globalThis, "navigationFixture").count(path), path), 1, `${path} was requested again`);
      await page.evaluate(path => Reflect.get(globalThis, "navigationFixture").finish(path, "Late guest"), path);
    }
    await page.frameLocator("#slow-byte").locator("h1").waitFor({ timeout: 30000 });
    assert.equal(await page.frameLocator("#slow-byte").locator("h1").innerText(), "Late guest");
    for (const { path } of delivered) {
      assert.equal(await page.evaluate(path => Reflect.get(globalThis, "navigationFixture").count(path), path), 1, `${path} was requested again`);
      await page.locator(`#${path.slice(1)}`).evaluate(element => element.remove());
    }
    console.log(JSON.stringify({ browser: type.name(), slowFirstByte: "one request", attachment: "one request" }));
    const abandoned = await page.evaluate(() => Reflect.get(globalThis, "navigationFixture").url("/abandoned"));
    await page.evaluate(preview => { const iframe = document.createElement("iframe"); iframe.src = preview; document.body.append(iframe); }, abandoned);
    await page.frameLocator("iframe").locator('[role="status"]').waitFor();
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
