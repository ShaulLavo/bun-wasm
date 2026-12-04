import { expect, setDefaultTimeout, test } from "bun:test";
import { chromium, firefox, webkit, type BrowserContext, type Page } from "playwright";
import { catalogEviction, holdWorkspace, indexTransactions, releaseWorkspace, quotaTransaction, refusedQuotaTransaction, removeTestWorkspaces, seedIdleWorkspace } from "../sandbox/tests/workspace-index";
import { navigateTestPage } from "../web/tests/navigate-test-page.ts";
import { browserBuildConfig } from "./browser-build";

// Tests here start real processes or browsers. The limit only catches a hang.
setDefaultTimeout(120_000);

declare global {
  var sandboxIndexChecks: {
    indexTransactions: typeof indexTransactions;
    quotaTransaction: typeof quotaTransaction;
    refusedQuotaTransaction: typeof refusedQuotaTransaction;
    seedIdleWorkspace: typeof seedIdleWorkspace;
    holdWorkspace: typeof holdWorkspace;
    releaseWorkspace: typeof releaseWorkspace;
    catalogEviction: typeof catalogEviction;
    removeTestWorkspaces: typeof removeTestWorkspaces;
  };
}

test("native browser source index transactions and races", async () => {
  const files = new Map([["/test.js", await bundle("sandbox/tests/workspace-index.ts")], ["/fs-worker.js", await bundle("web/src/fs-worker.ts")]]);
  // Waffle's kernel filesystem shares memory with its worker, which needs cross-origin isolation.
  const isolation = { "cross-origin-opener-policy": "same-origin", "cross-origin-embedder-policy": "require-corp" };
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: request => {
    const script = files.get(new URL(request.url).pathname);
    if (script !== undefined) return new Response(script, { headers: { ...isolation, "content-type": "text/javascript" } });
    return new Response('<script type="module" src="/test.js"></script>', { headers: { ...isolation, "content-type": "text/html" } });
  } });
  try {
    for (const engine of [chromium, firefox, webkit]) await nativeTransactions(engine, server.url.origin);
  } finally { await server.stop(true); }
}, 120_000);

/** One script per entry, built like the pages: every `waffle` import resolves to one runtime copy. */
async function bundle(entry: string): Promise<string> {
  const { outdir: _outdir, ...config } = browserBuildConfig([`${import.meta.dir}/../${entry}`], "unused", { splitting: false });
  const build = await Bun.build({ ...config, sourcemap: "none" });
  if (!build.success) throw new AggregateError(build.logs, `${entry} bundle failed`);
  const script = build.outputs.find(output => output.kind === "entry-point");
  if (!script) throw new Error(`${entry} bundle has no entry point`);
  return script.text();
}

async function nativeTransactions(engine: typeof chromium, origin: string): Promise<void> {
  const browser = await engine.launch({ headless: true });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await navigateTestPage(page, origin);
    await page.waitForFunction(() => !!globalThis.sandboxIndexChecks);
    expect(await page.evaluate(() => sandboxIndexChecks.indexTransactions())).toHaveLength(6);
    await idleAndActiveEviction(context, page, origin);
    if (engine !== chromium) return;
    await quotaControl(browser, origin);
  } finally { await browser.close(); }
}

/** The idle template's workspace is evicted; the one a second tab holds open is kept. */
async function idleAndActiveEviction(context: BrowserContext, page: Page, origin: string): Promise<void> {
  const suffix = crypto.randomUUID().slice(0, 8);
  const idle = `idle-${suffix}`;
  const active = `active-${suffix}`;
  const idleId = await page.evaluate(([template]) => sandboxIndexChecks.seedIdleWorkspace(template!, "idle edit"), [idle]);
  const tab = await context.newPage();
  let activeId = "";
  try {
    await navigateTestPage(tab, origin);
    await tab.waitForFunction(() => !!globalThis.sandboxIndexChecks);
    activeId = await tab.evaluate(([template]) => sandboxIndexChecks.holdWorkspace(template!, "active edit"), [active]);
    expect(await page.evaluate(([a, b, ids]) => sandboxIndexChecks.catalogEviction(a!, b!, ids!), [idle, active, [idleId, activeId]] as const)).toHaveLength(4);
  } finally {
    await tab.evaluate(() => sandboxIndexChecks.releaseWorkspace()).catch(() => {});
    await tab.close();
    expect(await page.evaluate(() => sandboxIndexChecks.removeTestWorkspaces())).not.toContain("busy");
  }
}

async function quotaControl(browser: Awaited<ReturnType<typeof chromium.launch>>, origin: string): Promise<void> {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await navigateTestPage(page, origin);
    await page.waitForFunction(() => !!globalThis.sandboxIndexChecks);
    const cdp = await context.newCDPSession(page);
    // Cap before the first IndexedDB write so Chromium never caches a large space grant.
    await cdp.send("Storage.overrideQuotaForOrigin", { origin, quotaSize: 4 * 1024 * 1024 });
    await page.evaluate(() => sandboxIndexChecks.quotaTransaction());
    await cdp.send("Storage.overrideQuotaForOrigin", { origin, quotaSize: 1024 });
    expect(await page.evaluate(() => sandboxIndexChecks.refusedQuotaTransaction())).toEqual(["native-quota-transaction-refused-and-source-retained"]);
  } finally { await context.close(); }
}
