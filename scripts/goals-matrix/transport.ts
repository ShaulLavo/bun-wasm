import { chromium, firefox, type Frame, type Page, type BrowserContext, type Logger } from "playwright";
import type { Browser as BrowserKind } from "./catalog";
import { admit, awaitWithin, type Admission } from "./scope";
import type { EvaluationOptions, Transport } from "./scoped-transport";
import { armNativeClick, observeNativeClick } from "./native-click";
import { until } from "./playground";
import { capturePreviewFailure } from "./preview-failure";
export type { Transport, ScopedTransport } from "./scoped-transport";
export { scoped } from "./scoped-transport";
export async function evaluatePage<T>(page: Page | Frame, expression: string, timeoutMs: number, admission: Admission, options?: EvaluationOptions): Promise<T> {
  admit(admission);
  if (!options?.observation) return page.evaluate(expression);
  const handle = await page.waitForFunction(`(async () => JSON.stringify({ value: await (${expression}) }))()`, undefined, { timeout: timeoutMs });
  try {
    admit(admission);
    const serialized = await handle.jsonValue();
    if (typeof serialized !== "string") throw new Error("DOM observation returned no serialized value");
    return JSON.parse(serialized).value;
  }
  finally { await handle.dispose(); }
}
/** The page that owns `target`: a preview framed on another origin is clicked through its tab. */
function owningPage(target: Page | Frame): Page {
  return "mouse" in target ? target : target.page();
}
/** Where `target`'s viewport sits in its tab's viewport. */
async function frameOffset(target: Page | Frame): Promise<{ x: number; y: number }> {
  if ("mouse" in target || !target.parentFrame()) return { x: 0, y: 0 };
  const box = await (await target.frameElement()).boundingBox();
  if (!box) throw new Error("Preview frame has no visible bounds");
  return { x: box.x, y: box.y };
}
async function clickPage(target: Page | Frame, button: string, clicked: string, admission: Admission): Promise<unknown> {
  const input = { button, clicked, token: crypto.randomUUID() };
  const arm = `(${armNativeClick.toString()})(${JSON.stringify(input)})`;
  const before = await until(() => evaluatePage<ReturnType<typeof armNativeClick>>(target, arm, admit(admission), admission), value => value.ready, admit(admission));
  if (!before.ready) throw new Error("Counter is not ready");
  const tab = owningPage(target);
  const element = target.locator(button).first();
  await element.click({ trial: true, timeout: admit(admission) });
  admit(admission);
  const box = await element.boundingBox({ timeout: admit(admission) });
  if (!box) throw new Error("Counter has no visible bounds");
  admit(admission);
  const viewport = await tab.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  const left = Math.max(0, box.x), right = Math.min(viewport.width, box.x + box.width);
  const top = Math.max(0, box.y), bottom = Math.min(viewport.height, box.y + box.height);
  if (right <= left || bottom <= top) throw new Error("Counter is outside the viewport");
  const point = { x: (left + right) / 2, y: (top + bottom) / 2 };
  admit(admission);
  const offset = await frameOffset(target);
  const actionable = await element.evaluate((node, point) => {
    const hit = node.ownerDocument.elementFromPoint(point.x, point.y);
    return hit !== null && node.contains(hit);
  }, { x: point.x - offset.x, y: point.y - offset.y });
  if (!actionable) throw new Error("Counter visible point is not actionable");
  admit(admission);
  await tab.mouse.click(point.x, point.y);
  const observation = `(${observeNativeClick.toString()})(${JSON.stringify(input)})`;
  const expected = before.before.replace(/\b0\b/, "1");
  const after = await until(() => evaluatePage<ReturnType<typeof observeNativeClick>>(target, observation, admit(admission), admission), value => value.trusted && value.after === expected, admit(admission));
  return { before: before.before, after: after.after, trusted: true, inputMethod: "Playwright mouse click" };
}
/**
 * The preview URL an IDE-origin wrapper page frames (`preview-frame.html?url=...`), or null for a
 * preview that opens directly. Preview origins refuse top-level tabs, so their previews open in the wrapper.
 */
function framedPreviewUrl(url: string): string | null {
  const parsed = new URL(url);
  if (!parsed.pathname.endsWith("/preview-frame.html")) return null;
  return parsed.searchParams.get("url");
}
export async function createPlaywrightTransport(kind: Extract<BrowserKind, "chrome" | "firefox">, timeoutMs: number, cleanupTimeoutMs = timeoutMs, scopedProcess = false, logger?: Logger): Promise<Transport> {
  const record = (message: string) => { if (logger?.isEnabled("api", "info")) logger.log("api", "info", message, [], {}); };
  const executablePath = process.env.GOALS_CHROME_EXECUTABLE;
  if (kind === "chrome" && executablePath) {
    const version = Bun.spawn([executablePath, "--version"], { stdout: "pipe", timeout: 5000 });
    const name = await new Response(version.stdout).text();
    if (await version.exited !== 0 || !name.startsWith("Google Chrome ")) throw new Error(`Expected genuine Google Chrome, received ${name}`);
  }
  const browserType = kind === "chrome" ? chromium : firefox;
  const launch = kind === "chrome" ? { ...(executablePath ? { executablePath } : { channel: "chrome" }), headless: true, timeout: timeoutMs, logger } : { headless: true, timeout: timeoutMs, logger };
  record("browserType.launchServer started");
  const server = scopedProcess ? await browserType.launchServer(launch) : null;
  record("browserType.launchServer finished; browserType.connect/launch started");
  const browser = server ? await browserType.connect(server.wsEndpoint()).catch(async error => { await server.close(); throw error; }) : await browserType.launch(launch);
  record("browserType.connect/launch finished");
  const close = async () => { try { await browser.close(); } finally { await server?.close(); } };
  try {
    record("browser.newContext started");
    const context = await browser.newContext({ serviceWorkers: "allow", logger });
    record("browser.newContext finished");
    const host = await context.newPage();
    return {
      ...createPageTransport(context, host, { browserName: kind === "chrome" ? "chrome" : "firefox", browserVersion: browser.version(), transport: "playwright", executable: kind === "chrome" ? executablePath ?? "chrome channel" : firefox.executablePath() }, timeoutMs, cleanupTimeoutMs, close),
      processRoot: server?.process().pid,
    };
  } catch (error) { await close(); throw error; }
}

export function createPageTransport(context: Pick<BrowserContext, "newPage">, host: Page, capabilities: Record<string, unknown>, timeoutMs: number, cleanupTimeoutMs: number, close: () => Promise<void>): Transport {
  let preview: typeof host | undefined;
  let previewCapture: ReturnType<typeof capturePreviewFailure> | undefined;
  /** The document evaluations run in: the host tab, the preview tab, or the preview framed in that tab. */
  let page: Page | Frame = host;
  let previewTarget: Page | Frame | undefined;
  let evaluationTimeoutMs = timeoutMs;
  host.setDefaultTimeout(timeoutMs);
  return {
    capabilities,
    async previewFailure(admission) { return previewCapture?.read(admission) ?? ""; },
    async nativeClick(button, clicked, admission) {
      admit(admission);
      return awaitWithin(clickPage(page, button, clicked, admission), admission);
    },
    beginCleanup(admission) { admit(admission); evaluationTimeoutMs = cleanupTimeoutMs; },
    async navigate(url, admission) {
      admit(admission);
      return awaitWithin((async () => { await host.goto(url, { timeout: timeoutMs }); admit(admission); page = host; })(), admission);
    },
    async evaluate(expression, admission, options) { admit(admission); return awaitWithin(evaluatePage(page, expression, evaluationTimeoutMs, admission, options), admission); },
    async openPreview(url, admission) {
      admit(admission);
      return awaitWithin(openPreview(url, admission), admission);
    },
    async useHost(admission) { admit(admission); page = host; },
    async usePreview(admission) { admit(admission); if (!previewTarget) throw new Error("No owned preview"); page = previewTarget; },
    async closePreview(admission) {
      admit(admission);
      return awaitWithin(closePreview(admission), admission);
    },
    async close() { previewCapture?.release(); previewCapture = undefined; await close(); },
  };
  async function openPreview(url: string, admission: Admission): Promise<void> {
    previewCapture?.release();
    previewCapture = undefined;
    if (preview) await preview.close();
    admit(admission);
    previewTarget = undefined;
    preview = await context.newPage();
    previewCapture = capturePreviewFailure(preview);
    admit(admission);
    page = preview;
    await preview.goto(url, { timeout: timeoutMs, waitUntil: "domcontentloaded" });
    admit(admission);
    const target = framedPreviewUrl(url) === null ? preview : await framedPreview(preview);
    // A frame that resolves after the phase was cancelled must not take back a target `useHost` reset.
    admit(admission);
    previewTarget = target;
    page = target;
  }
  async function framedPreview(tab: Page): Promise<Frame> {
    const element = await tab.waitForSelector("iframe", { timeout: timeoutMs });
    const frame = await element.contentFrame();
    if (!frame) throw new Error("Preview wrapper has no preview frame");
    return frame;
  }
  async function closePreview(admission: Admission): Promise<void> {
    previewCapture?.release();
    previewCapture = undefined;
    if (preview) await preview.close();
    preview = undefined;
    previewTarget = undefined;
    admit(admission);
    page = host;
  }
}
