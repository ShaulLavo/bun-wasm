import assert from "node:assert/strict";
import { join } from "node:path";
import type { Browser, BrowserContext, Page, Worker as PlaywrightWorker } from "playwright";
import type { ProcessStartState, Runtime } from "waffle";
import type { Editor } from "../src/editor";
import type { Terminal } from "@xterm/xterm";
import { workspaceName } from "../src/workspace-policy";
import type { PreviewNavigation, Status } from "../src/sandbox";
import { frameworks } from "../../scripts/goals-matrix/catalog";
import { storageStep, type StorageObservation } from "../../scripts/storage-browser-evidence";
import { assertPreviewDocumentPreserved } from "./storage-document";

declare const sandbox: {
  runtime?: Runtime; fs: Runtime["filesystem"]; editor: Editor; term?: Terminal; started?: () => boolean;
  template: string; server: () => PreviewNavigation["server"] | null;
  preview: () => PreviewNavigation | null; status: () => Status;
};
declare const storageReadiness: { candidate(selector: string): { checkpoint(): Promise<boolean> } | false };
const APP = "/home/user/app";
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

async function stored(page: Page, template: string): Promise<boolean> {
  return page.evaluate(async name => (await indexedDB.databases()).some(database => database.name === name), workspaceName(template));
}

const guestWriter = `import { existsSync, mkdirSync, writeFileSync, unlinkSync } from "node:fs";
if (!existsSync("/home/user/app/.config/written")) {
  mkdirSync("/home/user/app/.config", { recursive: true });
  mkdirSync("/home/user/app/build", { recursive: true });
  mkdirSync("/home/user/app/dist", { recursive: true });
  mkdirSync("/home/user/app/empty", { recursive: true });
  writeFileSync("/home/user/app/.env", "USER_DOTFILE=kept");
  writeFileSync("/home/user/app/.config/written", "guest data");
  writeFileSync("/home/user/app/build/user.txt", "user build data");
  writeFileSync("/home/user/app/dist/user.txt", "user dist data");
  writeFileSync("/home/user/outside.bin", Buffer.from([0, 255, 128, 1]));
  if (existsSync("/home/user/app/src/App.css")) unlinkSync("/home/user/app/src/App.css");
}
export default {};
`;

export async function preservationScenario(browser: Browser, base: string, observer?: StorageObservation): Promise<void> {
  const acquired = observer ? await observer.acquire("context.create", () => browser.newContext(), context => context.close()) : undefined;
  const context = acquired ? acquired.value : await browser.newContext();
  const step = <T>(phase: string, operation: () => Promise<T>) => storageStep(observer, phase, operation);
  const errors: string[] = [];
  context.on("page", page => {
    page.on("pageerror", error => { errors.push(error.message); });
    page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  });
  let checkpoint: StoragePreservationFailure["report"]["checkpoint"] = "setup";
  try {
    if (observer) await observer.observeContext(context);
    const active = await step("hono.page.create", () => context.newPage());
    const page = await step("preservation.page.create", () => context.newPage());
    await openTemplate(active, base, "hono", observer);
    if (observer) await step("routing.qualify-initial-hono", () => observer.qualifyRouting(["/"]));
    const server = await step("hono.read-source", () => active.evaluate(async () => new TextDecoder().decode(await sandbox.fs.readFile("/home/user/app/server.ts"))));
    observer?.event("assert", { phase: "hono.source-port" });
    assert.match(server, /port: 5173/);
    await step("hono.edit-port", () => edit(active, "server.ts", server.replace("port: 5173", "port: 5174")));
    await restart(active, observer);
    observer?.event("assert", { phase: "hono.preview-port" });
    assert.match(await step("hono.preview-src", () => active.locator("#preview").getAttribute("src")) ?? "", /\/5174\//);
    await step("hono.increment", () => active.frameLocator("#preview").locator("#increment:not([disabled])").click());
    await openTemplate(page, base, "vanilla", observer);
    if (observer) await step("routing.qualify-initial-vanilla", () => observer.qualifyRouting());
    const original = await step("vanilla.read-source", () => page.evaluate(async () => new TextDecoder().decode(await sandbox.fs.readFile("/home/user/app/src/main.ts"))));
    const main = original.replace('import "./App.css";\n', "").replace("Hello from vanilla TypeScript", "Storage source one");
    await step("vanilla.edit-source", () => edit(page, "src/main.ts", main));
    await step("vanilla.edit-config", () => edit(page, "vite.config.ts", guestWriter));
    checkpoint = "vanilla-config-restart";
    await restart(page, observer);
    checkpoint = "preservation";
    await step("vanilla.source-one", () => page.frameLocator("#preview").getByRole("heading", { name: "Storage source one", exact: true }).waitFor({ timeout: 30_000 }));
    await step("vanilla.flush", () => page.evaluate(() => sandbox.fs.flush()));
    checkpoint = "first-vite-react-startup";
    await openTemplate(page, base, "vite-react", observer);
    checkpoint = "first-vite-vue-startup";
    await openTemplate(page, base, "vite-vue", observer);
    checkpoint = "preservation";
    observer?.event("assert", { phase: "preservation.eviction-and-active-tab" });
    assert.equal(await step("vanilla.stored", () => stored(page, "vanilla")), false, "oldest eligible install was not evicted");
    assert.equal(await step("vite-react.stored", () => stored(page, "vite-react")), true, "newest idle install was not retained");
    assert.equal(await step("hono.stored", () => stored(page, "hono")), true, "active workspace was evicted");
    assert.equal(await step("hono.server-state", () => active.locator("#server-dot").getAttribute("data-state")), "up", "active Hono server was stopped");
    assert.equal(await step("hono.counter", () => active.frameLocator("#preview").locator("#count").textContent()), "1");
    checkpoint = "first-vanilla-restoration";
    await openTemplate(page, base, "vanilla", observer);
    checkpoint = "preservation";
    await step("vanilla.retained-tree", () => retainedUserTree(page));
    const preview = page.frameLocator("#preview");
    await step("vanilla.increment", () => preview.locator("button.counter").click());
    await assertPreviewDocumentPreserved(page, async () => {
      await step("vanilla.edit-hmr", () => edit(page, "src/main.ts", main.replace("Storage source one", "Storage source two")));
      await step("vanilla.source-two", () => page.frameLocator("#preview").getByRole("heading", { name: "Storage source two", exact: true }).waitFor({ timeout: 30_000 }));
    }, observer);
    await step("vanilla.counter-after-hmr", () => preview.locator("button.counter", { hasText: "count is 1" }).waitFor());
    await openTemplate(page, base, "vite-react", observer);
    await openTemplate(page, base, "vite-vue", observer);
    observer?.event("assert", { phase: "vanilla.repeated-eviction" });
    assert.equal(await step("vanilla.stored-after-hmr", () => stored(page, "vanilla")), false, "edited restored source was not evicted again");
    await openTemplate(page, base, "vanilla", observer);
    await step("vanilla.restored-source-two", () => page.frameLocator("#preview").getByRole("heading", { name: "Storage source two", exact: true }).waitFor({ timeout: 30_000 }));
    await step("vanilla.restored-tree-two", () => retainedUserTree(page));
    await unsupportedData(page, base, observer);
  } catch (error) {
    observer?.event("preservation-error", { checkpoint, error: String(error), stack: error instanceof Error ? error.stack : undefined });
    const pages = await Promise.all(context.pages().map((page, index) => step(`diagnostic.page-${index}`, () => diagnostic(page)))).catch(failure => {
      if (!observer) throw failure;
      observer.secondary("preservation.diagnostics", failure);
      throw error;
    });
    const report = { checkpoint, error: String(error), errors, pages, routing: observer?.routingReport() };
    observer?.event("preservation-report", report);
    console.error(JSON.stringify(report, null, 2));
    throw new StoragePreservationFailure(report, error);
  } finally { await (acquired ? acquired.release() : context.close()); }
}

export class StoragePreservationFailure extends Error {
  constructor(readonly report: {
    checkpoint: "setup" | "vanilla-config-restart" | "first-vite-react-startup" | "first-vite-vue-startup" | "first-vanilla-restoration" | "preservation";
    error: string; errors: readonly string[]; pages: readonly (StoragePageDiagnostic | string)[]; routing?: readonly object[];
  }, cause: unknown) {
    super(report.error, { cause });
    this.name = "StoragePreservationFailure";
  }
}

interface StoragePageDiagnostic {
  url: string; status: string | null | undefined; storage?: string | null;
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
    return { url: location.href, status: document.querySelector("#status")?.textContent, storage: document.querySelector("#storage-status")?.textContent, terminal, frames, runtime, starts };
  }).catch(error => String(error));
}

async function retainedUserTree(page: Page): Promise<void> {
  const result = await page.evaluate(async app => {
    const text = async (path: string) => new TextDecoder().decode(await sandbox.fs.readFile(path));
    return {
      env: await text(`${app}/.env`), config: await text(`${app}/.config/written`),
      build: await text(`${app}/build/user.txt`), dist: await text(`${app}/dist/user.txt`),
      binary: Array.from(await sandbox.fs.readFile("/home/user/outside.bin") ?? []),
      empty: (await sandbox.fs.lookup(`${app}/empty`))?.kind,
      deleted: await sandbox.fs.lookup(`${app}/src/App.css`) === undefined,
    };
  }, APP);
  assert.deepEqual(result, { env: "USER_DOTFILE=kept", config: "guest data", build: "user build data", dist: "user dist data", binary: [0, 255, 128, 1], empty: "dir", deleted: true });
}

async function unsupportedData(page: Page, base: string, observer?: StorageObservation): Promise<void> {
  const code = 'import { symlinkSync } from "node:fs";\n' + guestWriter.replace("export default", 'if (!existsSync("/home/user/app/user-link")) symlinkSync("/home/user/app/.env", "/home/user/app/user-link");\nexport default');
  await storageStep(observer, "symlink.edit-config", () => edit(page, "vite.config.ts", code));
  await restart(page, observer);
  await storageStep(observer, "symlink.flush", () => page.evaluate(() => sandbox.fs.flush()));
  await openTemplate(page, base, "vite-react", observer);
  await openTemplate(page, base, "vite-vue", observer);
  observer?.event("assert", { phase: "symlink.preserved" });
  assert.equal(await storageStep(observer, "symlink.stored", () => stored(page, "vanilla")), true, "unsupported user symlink was destroyed");
  assert.match(await storageStep(observer, "symlink.status", () => page.locator("#storage-status").textContent()) ?? "", /symlink.*cannot be restored/i);
}

/** Waffle's fast mode stores each workspace in the IndexedDB database named after it. */
const PLAYGROUND_WORKSPACE = "bun-wasm-workspace";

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
 * Seeds stored workspaces this Waffle cannot read: the database layout it expects, with a format
 * identity it does not know, as a workspace saved by another format would have.
 */
async function seedUnreadable(page: Page, names: readonly string[]): Promise<void> {
  for (const name of names) await page.evaluate(seedUnreadableDatabase, name);
}

async function storedName(page: Page, name: string): Promise<boolean> {
  return page.evaluate(async name => (await indexedDB.databases()).some(database => database.name === name), name);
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
    await step("start-fresh.origin", () => page.goto(new URL("engine-builds.json", base).href));
    const sandboxWorkspace = workspaceName("vanilla");
    await step("start-fresh.seed", () => seedUnreadable(page, [sandboxWorkspace, PLAYGROUND_WORKSPACE, "bun-wasm-start-fresh-bystander"]));
    const url = new URL(base);
    url.searchParams.set("template", "vanilla");
    url.searchParams.set("engine", "browser");
    await step("start-fresh.sandbox.navigate", () => page.goto(url.href));
    await step("start-fresh.sandbox.offered", () => page.locator("#start-fresh").waitFor({ timeout: STARTUP_MS }));
    observer?.event("assert", { phase: "start-fresh.sandbox.offered" });
    assert.match(await page.locator("#status").textContent() ?? "", /cannot be opened/);
    assert.equal(await page.locator("#server-dot").getAttribute("data-state"), "down", "preview dot stayed active after unreadable storage failure");
    assert.match(await page.locator("#preview-url").textContent() ?? "", /unreadable|start fresh/i, "preview bar stayed stuck on starting dev server after unreadable storage failure");
    assert.equal(await page.locator("#reset").count(), 0, "Reset template is replaced while the workspace cannot be opened");
    // Another tab that has the workspace open holds Waffle's writer lock for it, so Start fresh
    // deletes nothing and says so.
    const other = await step("start-fresh.other.create", () => context.newPage());
    await step("start-fresh.other.origin", () => other.goto(new URL("engine-builds.json", base).href));
    await step("start-fresh.other.hold", () => other.evaluate(name => new Promise<void>(held => {
      void navigator.locks.request(`bun-wasm:filesystem:indexeddb:${name}`, () => { held(); return new Promise<void>(() => {}); });
    }), sandboxWorkspace));
    await step("start-fresh.busy.click", () => page.locator("#start-fresh").click());
    await step("start-fresh.busy.reported", () => page.locator("#status", { hasText: "open in another tab" }).waitFor({ timeout: STARTUP_MS }));
    observer?.event("assert", { phase: "start-fresh.busy" });
    assert.equal(await storedName(page, sandboxWorkspace), true, "a busy Start fresh deleted the workspace");
    await step("start-fresh.other.close", () => other.close());
    await step("start-fresh.observe-readiness", () => observeReadiness(page));
    await step("start-fresh.sandbox.click", () => Promise.all([page.waitForEvent("load", { timeout: STARTUP_MS }), page.locator("#start-fresh").click()]));
    await ready(page, "vanilla", Date.now() + STARTUP_MS, observer);
    observer?.event("assert", { phase: "start-fresh.sandbox.recovered" });
    assert.equal(await page.locator("#start-fresh").count(), 0);
    assert.equal(await storedName(page, sandboxWorkspace), true, "the fresh workspace was not saved");

    await step("start-fresh.playground.navigate", () => page.goto(new URL("../", base).href));
    await step("start-fresh.playground.offered", () => page.locator("#start-fresh").waitFor({ timeout: STARTUP_MS }));
    assert.match(await page.locator("#status").textContent() ?? "", /cannot be opened/);
    await step("start-fresh.playground.click", () => Promise.all([page.waitForEvent("load", { timeout: STARTUP_MS }), page.locator("#start-fresh").click()]));
    // The playground hides a status that reports success.
    await step("start-fresh.playground.recovered", () => page.locator("#status[data-kind=ok]", { hasText: "bun.wasm ready" }).waitFor({ state: "attached", timeout: STARTUP_MS }));
    observer?.event("assert", { phase: "start-fresh.playground.recovered" });
    assert.equal(await page.locator("#start-fresh").count(), 0);
    assert.equal(await storedName(page, "bun-wasm-start-fresh-bystander"), true, "Start fresh deleted another workspace");
  } catch (error) {
    const pages = await Promise.all(context.pages().map(page => diagnostic(page)));
    console.error(JSON.stringify({ error: String(error), pages }, null, 2));
    throw error;
  } finally { await (acquired ? acquired.release() : context.close()); }
}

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
    assert.equal(await stored(page, "hono"), true, "failed snapshot preservation deleted the idle workspace");
    assert.equal(await stored(page, "vanilla"), true, "active workspace was removed");
    assert.match(await page.locator("#status").textContent() ?? "", /Keep this page open/);
    assert.match(await page.locator("#storage-status").textContent() ?? "", /installs were kept/);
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

export interface StorageRun {
  readonly template: string;
  readonly elapsedMs: number;
  readonly status: string;
  readonly error?: string;
  readonly storage: StorageEstimate & { readonly databases: readonly (string | undefined)[] };
  readonly eviction: unknown;
  readonly runtime: unknown;
  readonly diagnostic?: unknown;
}

export async function accumulation(context: BrowserContext, base: string, templates: readonly string[]): Promise<StorageRun[]> {
  traceStorage(context);
  const page = await context.newPage();
  const rows: StorageRun[] = [];
  try {
    for (const template of templates) {
      const started = performance.now();
      let error: string | undefined;
      try { await openTemplate(page, base, template); } catch (failure) { error = String(failure); }
      const status = await page.locator("#status").textContent() ?? "";
      const storage = await page.evaluate(async () => ({ ...await navigator.storage.estimate(), databases: (await indexedDB.databases()).map(database => database.name) }));
      const eviction = await page.evaluate(() => performance.getEntriesByName("bunwasm:storage-reclaim").map(entry => entry.toJSON()));
      const runtime = await page.evaluate(() => typeof sandbox === "undefined" ? null : { filesystem: sandbox.fs ? { ...sandbox.fs.state, error: sandbox.fs.state.error?.message } : { status: "reopening" }, started: sandbox.started?.() ?? null, editorPath: sandbox.editor.path, pending: sandbox.editor.hasPending });
      const details = error ? await diagnostic(page) : undefined;
      rows.push({ template, elapsedMs: Math.round(performance.now() - started), status, error, storage, eviction, runtime, diagnostic: details });
      if (error) break;
    }
  } finally { await page.close(); }
  return rows;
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
