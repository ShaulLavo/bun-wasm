import assert from "node:assert/strict";
import { join } from "node:path";
import type { Browser, BrowserContext, Page, Worker as PlaywrightWorker } from "playwright";
import type { ProcessStartState, Runtime } from "waffle";
import type { WorkspaceCatalog } from "../../web/src/workspace-catalog";
import type { Editor } from "../src/editor";
import type { Terminal } from "@xterm/xterm";
import { workspaceName } from "../src/workspace-policy";
import type { PreviewNavigation, Status } from "../src/sandbox";
import { frameworks } from "../../scripts/goals-matrix/catalog";
import { storageStep, type StorageObservation } from "../../scripts/storage-browser-evidence";

declare const sandbox: {
  runtime?: Runtime; fs: Runtime["filesystem"]; editor: Editor; term?: Terminal; started?: () => boolean;
  template: string; server: () => PreviewNavigation["server"] | null;
  preview: () => PreviewNavigation | null; status: () => Status; workspaces: () => Promise<WorkspaceCatalog>;
};
declare const playground: { workspaces: () => Promise<WorkspaceCatalog> };
declare const storageReadiness: { candidate(selector: string): { checkpoint(): Promise<boolean> } | false };
const STARTUP_MS = 180_000;
const observedPages = new WeakSet<Page>();

function installReadiness(): void {
  if (window !== window.top) return;
  let failure = "";
  const observeErrors = (records: MutationRecord[] = []) => {
    const status = document.querySelector<HTMLElement>("#status");
    if (status?.dataset.kind === "error") failure ||= status.textContent || "startup error";
    if (records.some(record => record.target === status && record.attributeName === "data-kind" && record.oldValue === "error")) failure ||= "startup error before status changed";
  };
  const observer = new MutationObserver(observeErrors);
  observer.observe(document, { subtree: true, attributes: true, attributeFilter: ["data-kind"], attributeOldValue: true, childList: true });
  window.addEventListener("error", event => { failure ||= event.message || "page error"; });
  window.addEventListener("unhandledrejection", event => { failure ||= String(event.reason); });
  const checkErrors = () => {
    observeErrors(observer.takeRecords());
    if (failure) throw new Error(failure);
    if (typeof sandbox === "undefined") return;
    if (sandbox.status().kind === "error") throw new Error(sandbox.status().text);
    if (sandbox.fs?.state.status === "failed") throw sandbox.fs.state.error;
  };
  const candidate = (selector: string) => {
    checkErrors();
    if (typeof sandbox === "undefined") return false;
    const api = sandbox;
    const parent = document;
    const navigation = api.preview();
    const server = api.server();
    const loaded = navigation?.loaded;
    if (!navigation || !loaded || !loaded.document || !server) return false;
    const preview = loaded.document;
    const current = () => {
      checkErrors();
      const status = document.querySelector<HTMLElement>("#status");
      return document === parent && sandbox === api && api.server() === server && api.preview() === navigation && navigation.server === server
        && document.querySelector("#preview") === navigation.frame && navigation.frame.contentDocument === preview
        && navigation.loaded === loaded && navigation.frame.src === navigation.url && preview.URL === loaded.url && preview.readyState === "complete"
        && api.started?.() === true && api.fs?.state.status === "ready" && document.querySelector("#server-dot")?.getAttribute("data-state") === "up"
        && api.status().kind === "ok" && status?.dataset.kind === "ok" && /dev server ready/.test(status.textContent ?? "")
        && preview.querySelector(selector) !== null;
    };
    if (!current()) return false;
    return { checkpoint: async () => {
      if (!current()) return false;
      await api.fs.flush();
      return current();
    } };
  };
  Object.assign(globalThis, { storageReadiness: { candidate } });
}

async function observeReadiness(page: Page): Promise<void> {
  if (observedPages.has(page)) return;
  await page.addInitScript(installReadiness);
  observedPages.add(page);
}

function previewSelector(template: string): string {
  if (template === "vanilla") return "button.counter:not([disabled])";
  const framework = frameworks.find(item => item.template === (template === "next-app" ? "next" : template));
  if (!framework) throw new Error(`Missing preview readiness selector for ${template}`);
  return `${framework.button}:not([disabled])`;
}

export function storageReportPath(env = process.env): string | undefined {
  const directory = env.BUN_WASM_BROWSER_REPORT_DIR;
  return env.BUN_WASM_STORAGE_REPORT ?? (directory ? join(directory, "sandbox-storage.json") : undefined);
}

export async function openTemplate(page: Page, base: string, template: string, observer?: StorageObservation): Promise<void> {
  const deadline = Date.now() + STARTUP_MS;
  await storageStep(observer, `${template}.observe-readiness`, () => observeReadiness(page));
  const url = new URL(base);
  url.searchParams.set("template", template);
  url.searchParams.set("engine", "browser");
  await storageStep(observer, `${template}.bring-to-front`, () => page.bringToFront());
  await storageStep(observer, `${template}.navigate`, () => page.goto(url.href, { timeout: remaining(deadline) }));
  await ready(page, template, deadline, observer);
}

function remaining(deadline: number): number {
  const ms = deadline - Date.now();
  if (ms <= 0) throw new Error("Storage readiness exceeded its startup deadline");
  return ms;
}

async function checkpoint(page: Page, selector: string, deadline: number, observer?: StorageObservation): Promise<boolean> {
  const candidate = await storageStep(observer, "readiness.candidate", () => page.waitForFunction(selector => storageReadiness.candidate(selector), selector, { timeout: remaining(deadline) }));
  const release = observer ? observer.own("readiness.candidate.dispose", () => candidate.dispose()) : () => candidate.dispose();
  try { return await storageStep(observer, "readiness.filesystem-checkpoint", () => candidate.evaluate(candidate => candidate ? candidate.checkpoint() : false)); }
  finally { await release(); }
}

export async function ready(page: Page, template: string, deadline = Date.now() + STARTUP_MS, observer?: StorageObservation): Promise<void> {
  const selector = previewSelector(template);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`Storage readiness deadline: ${template}`)), remaining(deadline)); });
  try { await storageStep(observer, `${template}.ready`, () => Promise.race([waitUntilReady(page, selector, deadline, observer), expired])); }
  finally { clearTimeout(timer); }
}

async function waitUntilReady(page: Page, selector: string, deadline: number, observer?: StorageObservation): Promise<void> {
  while (remaining(deadline)) {
    try { if (await checkpoint(page, selector, deadline, observer)) return; }
    catch (error) {
      if (!(error instanceof Error) || !/Execution context was destroyed|Cannot find context with specified id/.test(error.message)) throw error;
    }
  }
}

export async function restart(page: Page, observer?: StorageObservation): Promise<void> {
  const deadline = Date.now() + STARTUP_MS;
  const previous = await storageStep(observer, "restart.previous-server", () => page.evaluateHandle(() => sandbox.server()));
  const release = observer ? observer.own("restart.previous-server.dispose", () => previous.dispose()) : () => previous.dispose();
  try {
    await storageStep(observer, "restart.click", () => page.locator("#restart").click({ timeout: remaining(deadline) }));
    await storageStep(observer, "restart.server-replaced", () => page.waitForFunction(previous => sandbox.server() !== previous, previous, { timeout: remaining(deadline) }));
    const template = await storageStep(observer, "restart.template", () => page.evaluate(() => sandbox.template));
    await ready(page, template, deadline, observer);
  } finally { await release(); }
}

async function edit(page: Page, path: string, text: string): Promise<void> {
  await page.evaluate(async ({ path, text }) => {
    await sandbox.editor.open(path);
    sandbox.editor.setText(text);
    await sandbox.editor.flushAll();
  }, { path, text });
}

/**
 * The IndexedDB database behind a template's catalog workspace. The catalog issues each workspace
 * a UUID and Waffle keeps it in `waffle-diskfs-<uuid>`; the template name is only the row's label.
 */
async function workspaceDatabase(page: Page, template: string): Promise<string | undefined> {
  return page.evaluate(async name => {
    const info = (await (await sandbox.workspaces()).list()).find(entry => entry.name === name);
    return info && `waffle-diskfs-${info.id}`;
  }, workspaceName(template));
}

/** The database behind the playground's catalog workspace, named after its template (none here). */
async function playgroundDatabase(page: Page): Promise<string | undefined> {
  return page.evaluate(async () => {
    const info = (await (await playground.workspaces()).list()).find(entry => entry.name === "bun-wasm-workspace");
    return info && `waffle-diskfs-${info.id}`;
  });
}

async function stored(page: Page, template: string): Promise<boolean> {
  const database = await workspaceDatabase(page, template);
  return database !== undefined && storedName(page, database);
}

interface StoragePageDiagnostic {
  url: string; status: string | null | undefined;
  terminal: string; frames: readonly { src: string; body?: string; documentUrl?: string; readyState?: string; acceptedDocument?: boolean }[];
  runtime: null | {
    filesystem: { status: string; error?: string }; started: boolean | null;
    editorPath: string | null; pending: boolean;
  };
  /**
   * Each live process start's latest step, with the page's `performance.now()` when read. The Bun
   * worker posts a message before its imports load and Waffle stamps `worker-started` on it, so a
   * start left at `start-posted` never ran its script, and one left at `worker-started` hung
   * loading its imports.
   */
  starts?: { now: number; states: readonly ProcessStartState[] } | string | null;
}

export async function diagnostic(page: Page): Promise<StoragePageDiagnostic | string> {
  if (page.isClosed()) return "closed";
  return page.evaluate(async () => {
    const api = typeof sandbox === "undefined" ? null : sandbox;
    // Read on its own so a page without a runtime, or a failed one, still yields the rest.
    const starts = await (async () => {
      if (!api?.runtime) return null;
      try {
        const service = await api.runtime.processes();
        return { now: performance.now(), states: service.startStates() };
      } catch (error) { return String(error); }
    })();
    const buffer = api?.term?.buffer.active;
    const terminal = buffer ? Array.from({ length: Math.min(buffer.length, 80) }, (_, index) => buffer.getLine(Math.max(0, buffer.length - 80) + index)?.translateToString(true) ?? "").join("\n") : "";
    const frames = Array.from(document.querySelectorAll("iframe"), frame => {
      const current = frame.contentDocument;
      return { src: frame.src, body: current?.body?.innerText.slice(0, 2000), documentUrl: current?.URL,
        readyState: current?.readyState, acceptedDocument: current !== null && api?.preview()?.loaded?.document === current };
    });
    const runtime = api ? { filesystem: api.fs ? { ...api.fs.state, error: api.fs.state.error?.message } : { status: "reopening" }, started: api.started?.() ?? null, editorPath: api.editor.path, pending: api.editor.hasPending } : null;
    return { url: location.href, status: document.querySelector("#status")?.textContent, terminal, frames, runtime, starts };
  }).catch(error => String(error));
}

/** The old format kept each workspace in the IndexedDB database named after it. */
function seedUnreadableDatabase(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore("metadata");
      request.result.createObjectStore("journal");
      request.result.createObjectStore("data");
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const database = request.result;
      const transaction = database.transaction("metadata", "readwrite");
      const metadata = transaction.objectStore("metadata");
      metadata.put("waffle-fast-workspace", "waffle:owner");
      metadata.put("waffle-indexeddb-v0", "format");
      transaction.oncomplete = () => { database.close(); resolve(); };
      transaction.onabort = () => { database.close(); reject(transaction.error); };
    };
  });
}

/**
 * Replaces a catalog workspace's `waffle-diskfs-<id>` database with one in the old format, named
 * after the workspace id. Waffle reports UNSUPPORTED_FORMAT only for that legacy layout: a diskfs
 * volume it cannot read reaches the page as a plain EIO.
 */
async function seedUnreadableCatalogWorkspace(database: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    // Resolves once the closing page's filesystem worker lets go of the database.
    const request = indexedDB.deleteDatabase(database);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.open(database.slice("waffle-diskfs-".length), 1);
    request.onupgradeneeded = () => {
      for (const store of ["metadata", "journal", "data"]) request.result.createObjectStore(store);
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => { request.result.close(); resolve(); };
  });
}

/**
 * Seeds workspaces in the old format: a database named after the workspace with metadata, journal
 * and data stores. Waffle reports UNSUPPORTED_FORMAT for one and never opens it.
 */
async function seedUnreadable(page: Page, names: readonly string[]): Promise<void> {
  for (const name of names) await page.evaluate(seedUnreadableDatabase, name);
}

async function storedName(page: Page, name: string): Promise<boolean> {
  return page.evaluate(async name => (await indexedDB.databases()).some(database => database.name === name), name);
}

/** `promise`, or a failure naming `what` once the startup deadline passes. */
async function withinStartup<T>(promise: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`Timed out waiting for ${what}`)), STARTUP_MS); });
  try { return await Promise.race([promise, expired]); }
  finally { clearTimeout(timer); }
}

/**
 * Another tab removes the playground's workspace after this tab looked it up in the catalog but
 * before its filesystem opened it. The open fails ENOENT, and the playground looks the workspace
 * up once more, which creates a new one. Holding the filesystem worker's script puts the removal
 * in exactly that gap: the runtime starts that worker only after the lookup, and Waffle takes the
 * workspace's lock inside it, so nothing holds the workspace while the script waits.
 */
export async function removedBeforeOpenScenario(browser: Browser, base: string, observer?: StorageObservation): Promise<void> {
  const acquired = observer ? await observer.acquire("context.create", () => browser.newContext(), context => context.close()) : undefined;
  const context = acquired ? acquired.value : await browser.newContext();
  const step = <T>(phase: string, operation: () => Promise<T>) => storageStep(observer, phase, operation);
  try {
    if (observer) await observer.observeContext(context);
    const page = await step("removed-before-open.page.create", () => context.newPage());
    const playgroundUrl = new URL("../", base).href;
    const playgroundReady = () => page.locator("#status[data-kind=ok]", { hasText: "bun.wasm ready" }).waitFor({ state: "attached", timeout: STARTUP_MS });
    await step("removed-before-open.create", () => page.goto(playgroundUrl));
    await step("removed-before-open.created", playgroundReady);
    const oldDatabase = await playgroundDatabase(page);
    assert.ok(oldDatabase, "the playground did not create its catalog workspace");
    await step("removed-before-open.leave", () => page.goto(new URL("engine-builds.json", base).href));

    // The other tab runs the sandbox, whose debug global reaches this origin's catalog.
    const other = await step("removed-before-open.other.create", () => context.newPage());
    const sandboxUrl = new URL(base);
    sandboxUrl.searchParams.set("template", "vanilla");
    sandboxUrl.searchParams.set("engine", "browser");
    await step("removed-before-open.other.open", () => other.goto(sandboxUrl.href));
    await step("removed-before-open.other.catalog", () => other.waitForFunction(() => typeof sandbox === "object" && typeof sandbox.workspaces === "function", undefined, { timeout: STARTUP_MS }));

    const requested = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    await page.route(/\/(entry-)?fs-worker[^/]*\.js(\?|$)/, async route => {
      requested.resolve();
      await released.promise;
      await route.continue();
    });
    await step("removed-before-open.open", () => page.goto(playgroundUrl));
    await step("removed-before-open.held", () => withinStartup(requested.promise, "the playground to start its filesystem worker"));
    const removal = await step("removed-before-open.remove", () => other.evaluate(async name => {
      const catalog = await sandbox.workspaces();
      const info = (await catalog.list()).find(entry => `waffle-diskfs-${entry.id}` === name);
      if (!info) return "missing";
      return (await catalog.remove(info.id)).status;
    }, oldDatabase));
    assert.equal(removal, "deleted", "the held playground already had its workspace open");
    released.resolve();
    await step("removed-before-open.recovered", playgroundReady);
    observer?.event("assert", { phase: "removed-before-open.recovered" });
    const freshDatabase = await playgroundDatabase(page);
    assert.ok(freshDatabase && freshDatabase !== oldDatabase, "the playground did not create a new workspace after the removal");
    assert.equal(await storedName(page, oldDatabase), false, "the removed workspace's database was left behind");
  } catch (error) {
    const pages = await Promise.all(context.pages().map(page => diagnostic(page)));
    console.error(JSON.stringify({ error: String(error), pages }, null, 2));
    throw error;
  } finally { await (acquired ? acquired.release() : context.close()); }
}

/**
 * A workspace that no longer opens must not trap the page: the sandbox and the playground offer
 * Start fresh, which deletes only that workspace and opens a new one.
 */
export async function startFreshScenario(browser: Browser, base: string, observer?: StorageObservation): Promise<void> {
  const acquired = observer ? await observer.acquire("context.create", () => browser.newContext(), context => context.close()) : undefined;
  const context = acquired ? acquired.value : await browser.newContext();
  const step = <T>(phase: string, operation: () => Promise<T>) => storageStep(observer, phase, operation);
  try {
    if (observer) await observer.observeContext(context);
    const page = await step("start-fresh.page.create", () => context.newPage());
    page.on("dialog", dialog => void dialog.accept());
    const origin = new URL("engine-builds.json", base).href;
    await step("start-fresh.origin", () => page.goto(origin));
    await step("start-fresh.seed", () => seedUnreadable(page, ["bun-wasm-start-fresh-bystander"]));
    const url = new URL(base);
    url.searchParams.set("template", "vanilla");
    url.searchParams.set("engine", "browser");
    // The catalog issues the sandbox's workspace a UUID on first open, so let the sandbox create it.
    await step("start-fresh.observe-created", () => observeReadiness(page));
    await step("start-fresh.sandbox.create", () => page.goto(url.href));
    // Leave only once it is fully up, so no install is cut off mid-download.
    await step("start-fresh.sandbox.created", () => ready(page, "vanilla", Date.now() + STARTUP_MS, observer));
    const oldDatabase = await workspaceDatabase(page, "vanilla");
    assert.ok(oldDatabase, "the sandbox did not create its catalog workspace");
    await step("start-fresh.sandbox.leave", () => page.goto(origin));
    await step("start-fresh.sandbox.seed", () => page.evaluate(seedUnreadableCatalogWorkspace, oldDatabase));
    await step("start-fresh.sandbox.navigate", () => page.goto(url.href));
    await step("start-fresh.sandbox.offered", () => page.locator("#start-fresh").waitFor({ timeout: STARTUP_MS }));
    observer?.event("assert", { phase: "start-fresh.sandbox.offered" });
    assert.match(await page.locator("#status").textContent() ?? "", /cannot be opened/);
    assert.equal(await page.locator("#server-dot").getAttribute("data-state"), "down", "preview dot stayed active after unreadable storage failure");
    assert.match(await page.locator("#preview-url").textContent() ?? "", /unreadable|start fresh/i, "preview bar stayed stuck on starting dev server after unreadable storage failure");
    assert.equal(await page.locator("#reset").count(), 0, "Reset template is replaced while the workspace cannot be opened");
    // Another tab that still has the workspace's database open blocks its deletion: Start fresh
    // removes the workspace from the catalog and reports the deletion pending until that tab lets go.
    const other = await step("start-fresh.other.create", () => context.newPage());
    await step("start-fresh.other.origin", () => other.goto(origin));
    await step("start-fresh.other.hold", () => other.evaluate(name => new Promise<void>((held, failed) => {
      const request = indexedDB.open(name);
      request.onsuccess = () => { Reflect.set(globalThis, "heldDatabase", request.result); held(); };
      request.onerror = () => failed(request.error);
    }), oldDatabase));
    await step("start-fresh.pending.click", () => page.locator("#start-fresh").click());
    await step("start-fresh.pending.reported", () => page.locator("#status", { hasText: "Removal pending" }).waitFor({ timeout: STARTUP_MS }));
    observer?.event("assert", { phase: "start-fresh.pending" });
    assert.equal(await storedName(page, oldDatabase), true, "the database was deleted while another tab held it open");
    assert.equal(await page.locator("#start-fresh").count(), 0, "a pending removal still offered Start fresh");
    // Retry while the other tab still holds the database does nothing: a fresh page now would
    // leave the old storage behind, as WebKit drops a queued deletion when its page navigates.
    assert.equal(await page.locator("#restart").isDisabled(), true, "Retry was available while the removal was pending");
    await page.evaluate(() => Reflect.set(globalThis, "pageBeforeRetry", true));
    await step("start-fresh.pending.retry", () => page.locator("#restart").click({ force: true }));
    // Once the other tab closes, this tab's removal deletes the database.
    await step("start-fresh.other.close", () => other.close());
    await step("start-fresh.pending.settled", async () => {
      const deadline = Date.now() + STARTUP_MS;
      while (await storedName(page, oldDatabase)) {
        if (Date.now() > deadline) throw new Error("The pending removal never deleted the old database");
        await page.waitForTimeout(100);
      }
    });
    assert.equal(await page.evaluate(() => Reflect.get(globalThis, "pageBeforeRetry")), true, "Retry left the page while the removal was pending");
    await step("start-fresh.pending.removed", () => page.locator("#status", { hasText: "The old workspace was removed" }).waitFor({ timeout: STARTUP_MS }));
    // Retry opens a new page, which gets a new workspace.
    await step("start-fresh.observe-readiness", () => observeReadiness(page));
    await step("start-fresh.sandbox.retry", () => Promise.all([page.waitForEvent("load", { timeout: STARTUP_MS }), page.locator("#restart").click()]));
    await ready(page, "vanilla", Date.now() + STARTUP_MS, observer);
    observer?.event("assert", { phase: "start-fresh.sandbox.recovered" });
    assert.equal(await page.locator("#start-fresh").count(), 0);
    assert.equal(await storedName(page, oldDatabase), false, "Start fresh kept the old database");
    const freshDatabase = await workspaceDatabase(page, "vanilla");
    assert.ok(freshDatabase && freshDatabase !== oldDatabase, "Start fresh did not issue a new workspace");
    assert.equal(await storedName(page, freshDatabase), true, "the fresh workspace was not saved");

    // The playground keeps its workspace in the catalog too, so let it create one first.
    const playgroundUrl = new URL("../", base).href;
    // The playground hides a status that reports success.
    const playgroundReady = () => page.locator("#status[data-kind=ok]", { hasText: "bun.wasm ready" }).waitFor({ state: "attached", timeout: STARTUP_MS });
    await step("start-fresh.playground.create", () => page.goto(playgroundUrl));
    await step("start-fresh.playground.created", playgroundReady);
    const oldPlayground = await playgroundDatabase(page);
    assert.ok(oldPlayground, "the playground did not create its catalog workspace");
    await step("start-fresh.playground.leave", () => page.goto(origin));
    await step("start-fresh.playground.seed", () => page.evaluate(seedUnreadableCatalogWorkspace, oldPlayground));
    await step("start-fresh.playground.navigate", () => page.goto(playgroundUrl));
    await step("start-fresh.playground.offered", () => page.locator("#start-fresh").waitFor({ timeout: STARTUP_MS }));
    assert.match(await page.locator("#status").textContent() ?? "", /cannot be opened/);
    await step("start-fresh.playground.click", () => Promise.all([page.waitForEvent("load", { timeout: STARTUP_MS }), page.locator("#start-fresh").click()]));
    await step("start-fresh.playground.recovered", playgroundReady);
    observer?.event("assert", { phase: "start-fresh.playground.recovered" });
    assert.equal(await page.locator("#start-fresh").count(), 0);
    assert.equal(await storedName(page, oldPlayground), false, "Start fresh kept the playground's old database");
    const freshPlayground = await playgroundDatabase(page);
    assert.ok(freshPlayground && freshPlayground !== oldPlayground, "Start fresh did not issue the playground a new workspace");
    assert.equal(await storedName(page, "bun-wasm-start-fresh-bystander"), true, "Start fresh deleted another workspace");
  } catch (error) {
    const pages = await Promise.all(context.pages().map(page => diagnostic(page)));
    console.error(JSON.stringify({ error: String(error), pages }, null, 2));
    throw error;
  } finally { await (acquired ? acquired.release() : context.close()); }
}

/** A save refused by a full origin keeps the editor's text pending and offers Retry. */
export async function quotaRefusalScenario(browser: Browser, base: string): Promise<void> {
  const context = await browser.newContext();
  traceStorage(context);
  const evidence: Record<string, unknown> = { browser: browser.version(), initialCap: 512 * 1024 * 1024, fullCap: 1024 };
  try {
    const page = await context.newPage();
    await page.goto(new URL("engine-builds.json", base).href);
    const cdp = await context.newCDPSession(page);
    await cdp.send("Storage.overrideQuotaForOrigin", { origin: new URL(base).origin, quotaSize: 512 * 1024 * 1024 });
    await openTemplate(page, base, "hono");
    await openTemplate(page, base, "vanilla");
    const saved = await page.evaluate(() => sandbox.editor.view.state.doc.toString());
    await edit(page, "src/main.ts", saved.replace("Hello from vanilla TypeScript", "Saved before quota"));
    const before = await page.evaluate(() => ({ filesystem: sandbox.fs.state.status, started: sandbox.started?.() ?? null, editorPath: sandbox.editor.path, pending: sandbox.editor.hasPending, state: sandbox.editor.saveState }));
    evidence.before = before;
    assert.equal(before.filesystem, "ready");
    assert.equal(before.started, true);
    assert.equal(before.pending, false);
    const control = `sandbox-quota-control-${Date.now()}`;
    await createQuotaControl(page, control);
    await cdp.send("Storage.overrideQuotaForOrigin", { origin: new URL(base).origin, quotaSize: 1024 });
    // Chromium retains an earlier bucket space grant for up to 30 seconds.
    await page.waitForTimeout(31_000);
    const nativeFailure = await refusedControlWrite(page, control);
    evidence.nativeFailure = nativeFailure;
    assert.equal(nativeFailure, "QuotaExceededError", "control write did not prove full-origin refusal");
    const beforeUrl = page.url();
    const result = await page.evaluate(async () => {
      const editor = sandbox.editor;
      editor.setText(editor.view.state.doc.toString().replace("Saved before quota", "Unsaved after quota"));
      let error = "";
      try { await editor.flushAll(); } catch (failure) { error = String(failure); }
      return { error, pending: editor.hasPending, state: editor.saveState, text: editor.view.state.doc.toString() };
    });
    evidence.save = result;
    evidence.after = await diagnostic(page);
    assert.ok(result.error, "full-origin save unexpectedly succeeded");
    assert.equal(result.pending, true, "failed edit was forgotten");
    assert.equal(result.state.kind, "error");
    assert.match(result.text, /Unsaved after quota/);
    assert.equal(page.url(), beforeUrl, "storage failure navigated away");
    assert.equal(await stored(page, "hono"), true, "a failed save removed another template's workspace");
    assert.equal(await stored(page, "vanilla"), true, "a failed save removed the open workspace");
    assert.match(await page.locator("#status").textContent() ?? "", /Keep this page open/);
    assert.equal(await page.locator("#restart").textContent(), "Retry");
    evidence.passed = true;
  } catch (error) {
    const pages = await Promise.all(context.pages().map(page => diagnostic(page)));
    evidence.error = String(error);
    evidence.pages = pages;
    console.error(JSON.stringify({ error: String(error), pages }, null, 2));
    throw error;
  } finally {
    const report = storageReportPath();
    try { if (report) await Bun.write(`${report.replace(/\.json$/, "")}-refusal.json`, JSON.stringify(evidence, null, 2)); }
    finally { await context.close(); }
  }
}

async function createQuotaControl(page: Page, name: string): Promise<void> {
  await page.evaluate(async name => new Promise<void>((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => request.result.createObjectStore("data");
    request.onsuccess = () => { Reflect.set(globalThis, name, request.result); resolve(); };
    request.onerror = () => reject(request.error);
  }), name);
}

async function refusedControlWrite(page: Page, name: string): Promise<string> {
  return page.evaluate(async name => new Promise<string>((resolve, reject) => {
    const database: unknown = Reflect.get(globalThis, name);
    if (!(database instanceof IDBDatabase)) { reject(new Error("Missing quota control database")); return; }
    const transaction = database.transaction("data", "readwrite", { durability: "strict" });
    transaction.objectStore("data").put(new Uint8Array(1024 * 1024), "refused");
    transaction.oncomplete = () => resolve("accepted");
    transaction.onabort = () => resolve(transaction.error?.name ?? "aborted");
    transaction.onerror = () => {};
  }), name);
}

function traceStorage(context: BrowserContext): void {
  if (process.env.BUN_WASM_STORAGE_TRACE !== "1") return;
  context.on("console", message => { if (message.text().startsWith("__storage_trace__")) console.error(message.text()); });
  context.on("page", page => { page.on("worker", worker => { void traceWorker(worker); }); });
}

async function traceWorker(worker: PlaywrightWorker): Promise<void> {
  try { await worker.evaluate(installStorageTrace); }
  catch (error) { console.error(`Storage trace attachment failed: ${String(error)}`); }
}

function installStorageTrace(): void {
  const original = IDBDatabase.prototype.transaction;
  IDBDatabase.prototype.transaction = function (...args: Parameters<IDBDatabase["transaction"]>) {
    const transaction = original.apply(this, args);
    transaction.addEventListener("error", event => {
      const request = event.target;
      console.error("__storage_trace__", JSON.stringify({ database: this.name, stores: args[0], event: "error", name: request instanceof IDBRequest ? request.error?.name : transaction.error?.name, message: request instanceof IDBRequest ? request.error?.message : transaction.error?.message }));
    });
    transaction.addEventListener("abort", () => console.error("__storage_trace__", JSON.stringify({ database: this.name, stores: args[0], event: "abort", name: transaction.error?.name, message: transaction.error?.message })));
    return transaction;
  };
}
