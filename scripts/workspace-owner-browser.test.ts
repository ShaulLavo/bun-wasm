import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { chromium, firefox, webkit, type Browser, type BrowserContext, type Page } from "playwright";
import { join, resolve } from "node:path";
import { verifySite } from "./browser-guest-site";
import { session } from "../web/tests/playground.mjs";
import { navigateTestPage } from "../web/tests/navigate-test-page.ts";
import { installHmrConnection } from "../sandbox/tests/hmr-connection.ts";
import { isCancelledLoadingStatusPoll } from "./preview-loading-noise";

// One persistent workspace has one owner tab (Waffle's single-owner workspaces). Tests here start
// real processes and browsers. The limit only catches a hang.
setDefaultTimeout(240_000);

const requested = (process.env.BUN_WASM_TEST_BROWSERS ?? "chromium,webkit").split(",");
const exactBrowsers = process.env.BUN_WASM_STORAGE_EXACT_BROWSERS === "1";
const browsers = Array.from(
  new Set(requested.flatMap((name) => (!exactBrowsers && name === "chromium" ? ["chromium", "firefox"] : [name]))),
);

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function collectPageErrors(page: Page, label: string, errors: string[]): void {
  page.on("pageerror", (error) => {
    if (isCancelledLoadingStatusPoll(error)) return;
    errors.push(`${label}: ${error.message}`);
  });
}

async function withSite(
  browserName: string,
  run: (browser: Browser, siteOrigin: string) => Promise<void>,
): Promise<void> {
  const engine = { chromium, firefox, webkit }[browserName];
  if (!engine) throw new Error(`Unsupported browser ${browserName}`);

  const devUrl = process.env.BUN_WASM_STORAGE_DEVELOPMENT_URL;
  if (devUrl) {
    if (process.env.CI) throw new Error("CI must consume the verified browser-guest producer artifact");
    const browser = await engine.launch({ headless: true });
    cleanups.push(() => browser.close());
    await run(browser, new URL(devUrl).origin);
    return;
  }

  const provided = process.env.BUN_WASM_BROWSER_SITE;
  if (!provided) throw new Error("Provide BUN_WASM_BROWSER_SITE. This consumer never builds a guest or site.");
  const directory = resolve(provided);
  const before = await verifySite(directory);
  const task = session("bun-wasm-workspace-owner-");
  const previousRoot = process.env.ROOT;
  cleanups.push(async () => {
    if (previousRoot === undefined) delete process.env.ROOT;
    else process.env.ROOT = previousRoot;
    await task.cleanup();
  });
  process.env.ROOT = join(directory, "site");
  const served = await task.serve();
  const browser = await engine.launch({ headless: true });
  cleanups.push(() => browser.close());
  await run(browser, new URL(served).origin);
  const after = await verifySite(directory);
  expect(after).toEqual(before);
}

async function waitForSandboxReady(page: Page, timeout = 120_000): Promise<void> {
  try {
    await page.waitForFunction(
      () => {
        const api = Reflect.get(globalThis, "sandbox");
        const status = document.querySelector("#status");
        if (status?.getAttribute("data-kind") === "error") {
          throw new Error(`Sandbox error: ${status.textContent}`);
        }
        return Boolean(api?.editor?.path) && document.querySelector("#server-dot")?.getAttribute("data-state") === "up";
      },
      null,
      { timeout },
    );
  } catch (error) {
    const diag = await page.evaluate(() => {
      const api = Reflect.get(globalThis, "sandbox");
      return {
        editorPath: api?.editor?.path ?? null,
        serverDot: document.querySelector("#server-dot")?.getAttribute("data-state") ?? null,
        previewUrl: document.querySelector("#preview-url")?.textContent ?? null,
        status: document.querySelector("#status")?.textContent ?? null,
        fsStatus: api?.fs?.state?.status ?? null,
      };
    }).catch(() => null);
    throw new Error(`${String(error)} | sandboxDiag=${JSON.stringify(diag)}`);
  }
}

function readPreviewDiagnostics() {
  const api = Reflect.get(globalThis, "sandbox");
  const frame = document.querySelector<HTMLIFrameElement>("#preview");
  let previewUrl: string | null = null;
  let previewText: string | null = null;
  let hmrConnected: boolean | null = null;
  try {
    previewUrl = frame?.contentDocument?.URL ?? null;
    previewText = (frame?.contentDocument?.body?.textContent ?? "").slice(0, 200);
    hmrConnected = frame?.contentWindow ? Reflect.get(frame.contentWindow, "__testHmrConnected") === true : null;
  } catch {
    previewUrl = "inaccessible";
  }
  return {
    serverDot: document.querySelector("#server-dot")?.getAttribute("data-state") ?? null,
    status: document.querySelector("#status")?.textContent ?? null,
    previewLoaded: Boolean(api?.preview?.()?.loaded),
    previewSrc: frame?.getAttribute("src") ?? null,
    previewUrl,
    hmrConnected,
    previewText,
  };
}

async function previewDiagnostics(page: Page): Promise<unknown> {
  if (page.isClosed()) return "closed";
  return page.evaluate(readPreviewDiagnostics).catch((error: unknown) => `unavailable: ${String(error)}`);
}

function hasPreviewText(needle: string): boolean {
  const frame = document.querySelector<HTMLIFrameElement>("#preview");
  try {
    return (frame?.contentDocument?.body?.textContent ?? "").includes(needle);
  } catch {
    return false;
  }
}

function isPreviewReadyForHmr(needle: string): boolean {
  const api = Reflect.get(globalThis, "sandbox");
  if (!api?.preview?.()?.loaded) return false;
  const frame = document.querySelector<HTMLIFrameElement>("#preview");
  try {
    const win = frame?.contentWindow;
    const text = frame?.contentDocument?.body?.textContent ?? "";
    return Boolean(win && Reflect.get(win, "__testHmrConnected") === true && text.includes(needle));
  } catch {
    return false;
  }
}

function matchIsolatedPreviewText(target: { want: string; forbid: string }): string | false {
  const frame = document.querySelector<HTMLIFrameElement>("#preview");
  try {
    const text = frame?.contentDocument?.body?.textContent ?? "";
    return text.includes(target.want) && !text.includes(target.forbid) ? text : false;
  } catch {
    return false;
  }
}

async function waitForPreviewText(page: Page, expected: string, timeout = 60_000): Promise<void> {
  try {
    await page.waitForFunction(hasPreviewText, expected, { timeout });
  } catch (error) {
    throw new Error(`${String(error)} | waiting for preview text ${JSON.stringify(expected)} | ${JSON.stringify(await previewDiagnostics(page))}`);
  }
}

/** Waits until the current preview navigation has finished loading, rendered `expected`, and connected Vite HMR. */
async function waitForPreviewReadyForHmr(page: Page, expected: string, timeout = 60_000): Promise<void> {
  try {
    await page.waitForFunction(isPreviewReadyForHmr, expected, { timeout });
  } catch (error) {
    throw new Error(`${String(error)} | waiting for HMR-ready preview ${JSON.stringify(expected)} | ${JSON.stringify(await previewDiagnostics(page))}`);
  }
}

/** Waits in one check until the preview renders `expected` without `forbidden`, returning the matched body text. */
async function waitForIsolatedPreviewText(
  page: Page,
  expected: string,
  forbidden: string,
  timeout = 60_000,
): Promise<string> {
  try {
    const handle = await page.waitForFunction(matchIsolatedPreviewText, { want: expected, forbid: forbidden }, { timeout });
    const matched = await handle.jsonValue();
    if (typeof matched !== "string") throw new Error("waitForFunction returned non-string preview body");
    return matched;
  } catch (error) {
    throw new Error(`${String(error)} | waiting for isolated preview ${JSON.stringify(expected)} (without ${JSON.stringify(forbidden)}) | ${JSON.stringify(await previewDiagnostics(page))}`);
  }
}

async function editSandboxFile(page: Page, marker: string): Promise<void> {
  await page.evaluate(async (text) => {
    const api = Reflect.get(globalThis, "sandbox");
    const current = api.editor.view.state.doc.toString();
    const updated = current.includes("Hello from vanilla TypeScript")
      ? current.replace("Hello from vanilla TypeScript", text)
      : current.replace(/<h1>[^<]*<\/h1>/, `<h1>${text}</h1>`);
    api.editor.setText(updated);
    await api.editor.flush(api.editor.path);
  }, marker);
}

async function clickPreviewCounter(page: Page, expectedAfter: string, timeout = 60_000): Promise<void> {
  await page.waitForFunction(
    () => Boolean(document.querySelector<HTMLIFrameElement>("#preview")?.contentDocument?.querySelector("button.counter")),
    null,
    { timeout },
  );
  await page.evaluate(() => {
    const btn = document.querySelector<HTMLIFrameElement>("#preview")?.contentDocument?.querySelector<HTMLButtonElement>("button.counter");
    if (!btn) throw new Error("Missing .counter button in preview frame");
    btn.click();
  });
  await waitForPreviewText(page, expectedAfter, timeout);
}

async function verifyMemoryModePreviewIsolation(context: BrowserContext, origin: string): Promise<void> {
  // Verify true response-body isolation: two mode=memory tabs on the same port 5173 serve distinct bodies!
  const mem1 = await context.newPage();
  const mem2 = await context.newPage();
  await Promise.all([
    navigateTestPage(mem1, `${origin}/sandbox/?template=vanilla&mode=memory`),
    navigateTestPage(mem2, `${origin}/sandbox/?template=vanilla&mode=memory`),
  ]);
  await Promise.all([waitForSandboxReady(mem1), waitForSandboxReady(mem2)]);
  await Promise.all([
    waitForPreviewReadyForHmr(mem1, "Hello from vanilla TypeScript"),
    waitForPreviewReadyForHmr(mem2, "Hello from vanilla TypeScript"),
  ]);
  const memSrc1 = await mem1.locator("#preview").getAttribute("src");
  const memSrc2 = await mem2.locator("#preview").getAttribute("src");
  expect(memSrc1).toContain("/__preview/r/mem-");
  expect(memSrc2).toContain("/__preview/r/mem-");
  expect(memSrc1).not.toBe(memSrc2);

  const memMarker1 = `mem-one-${Date.now()}`;
  const memMarker2 = `mem-two-${Date.now()}`;
  await Promise.all([editSandboxFile(mem1, memMarker1), editSandboxFile(mem2, memMarker2)]);
  const [body1, body2] = await Promise.all([
    waitForIsolatedPreviewText(mem1, memMarker1, memMarker2),
    waitForIsolatedPreviewText(mem2, memMarker2, memMarker1),
  ]);
  expect(body1).toContain(memMarker1);
  expect(body1).not.toContain(memMarker2);
  expect(body2).toContain(memMarker2);
  expect(body2).not.toContain(memMarker1);
}

const BUSY = "This workspace is open in another tab. Close it there, then reload.";

function counterText(): string {
  return document.querySelector<HTMLIFrameElement>("#preview")?.contentDocument?.querySelector("button.counter")?.textContent ?? "";
}

for (const browserName of browsers) {
  test(`${browserName}: one tab owns a persistent Sandbox workspace, a second tab is told it is busy, and the owner's files and live HMR survive a reload`, async () => {
    await withSite(browserName, async (browser, origin) => {
      const context = await browser.newContext();
      cleanups.push(() => context.close());
      await installHmrConnection(context);

      const errors: string[] = [];
      const owner = await context.newPage();
      collectPageErrors(owner, "owner", errors);
      await navigateTestPage(owner, `${origin}/sandbox/?template=vanilla`);
      await waitForSandboxReady(owner);
      const info = await owner.evaluate(() => {
        const api = Reflect.get(globalThis, "sandbox");
        return {
          storage: api.fs.vfs.storage,
          persistent: api.fs.vfs.persistent,
          src: document.querySelector<HTMLIFrameElement>("#preview")?.getAttribute("src") ?? "",
        };
      });
      expect(info).toMatchObject({ storage: "indexeddb", persistent: true });
      expect(info.src).toContain("/__preview/r/ws-");

      // A live HMR update keeps the counter: the edit did not reload the preview document.
      await waitForPreviewReadyForHmr(owner, "Hello from vanilla TypeScript");
      await clickPreviewCounter(owner, "count is 1");
      const edited = `owner-hmr-${browserName}-${Date.now()}`;
      await editSandboxFile(owner, edited);
      await waitForPreviewText(owner, edited);
      expect(await owner.evaluate(counterText)).toBe("count is 1");

      // A second tab on the same workspace gets the busy message; the owner keeps the workspace.
      const second = await context.newPage();
      collectPageErrors(second, "second", errors);
      await navigateTestPage(second, `${origin}/sandbox/?template=vanilla`);
      await second.waitForFunction((busy) => document.querySelector("#status")?.textContent?.includes(busy) === true, BUSY, { timeout: 60_000 });
      expect(await second.evaluate(() => Reflect.get(globalThis, "sandbox")?.started?.() ?? false)).toBe(false);
      expect(await owner.evaluate(() => Reflect.get(globalThis, "sandbox").fs.ownershipLost)).toBe(false);
      await second.close();

      // The reloaded owner reopens its workspace with the edit, and its new preview reconnects HMR.
      await owner.reload();
      await waitForSandboxReady(owner);
      expect(await owner.evaluate(() => Reflect.get(globalThis, "sandbox").editor.view.state.doc.toString())).toContain(edited);
      await waitForPreviewReadyForHmr(owner, edited);
      await clickPreviewCounter(owner, "count is 1");
      const reloaded = `after-reload-${browserName}-${Date.now()}`;
      await editSandboxFile(owner, reloaded);
      await waitForPreviewText(owner, reloaded);
      expect(await owner.evaluate(counterText)).toBe("count is 1");

      await verifyMemoryModePreviewIsolation(context, origin);

      expect(errors).toEqual([]);
    });
  }, 360_000);
}
