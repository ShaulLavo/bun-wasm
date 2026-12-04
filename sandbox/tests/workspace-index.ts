import { createRuntime, type Runtime } from "waffle";
import { workspaces } from "waffle/workspaces";
import { holdWorkspacePresence, openIdleWorkspace, storedWorkspaceNames, templateWorkspace } from "../src/workspace-catalog";
import { removeWorkspace, type WorkspaceCatalog } from "../../web/src/workspace-catalog";
import { evictIdle } from "../src/workspace-eviction";
import { WorkspaceIndex } from "../src/workspace-index";
import { restoreSource } from "../src/workspace-restore";
import { workspaceName } from "../src/workspace-policy";
import { APP, parseSnapshot, SEED_MARKER, type SourceSnapshot } from "../src/workspace-source";
import { WorkspaceStorage } from "../src/workspace-storage";

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

function snapshot(text: string): SourceSnapshot {
  const data = new TextEncoder().encode(text);
  return { id: crypto.randomUUID(), template: "vanilla", takenAt: Date.now(), bytes: data.length, entries: [{ kind: "file", path: "/home/user/data", mode: 0o644, mtime: 1, data }] };
}

async function deleted(name: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("test database deletion blocked"));
  });
}

export async function indexTransactions(): Promise<string[]> {
  const name = `sandbox-index-test-${crypto.randomUUID()}`;
  const index = await WorkspaceIndex.open(indexedDB, name);
  const results: string[] = [];
  try {
    const first = snapshot("first");
    const second = snapshot("second");
    await index.opened("vanilla", 100);
    await completeBeforeResolve(index, first);
    results.push("strict-complete-before-preserve-resolves");
    await abortedAfterSuccess(index, second);
    assert((await index.source("vanilla"))?.id === first.id, "aborted preserve changed durable source");
    results.push("request-success-followed-by-native-abort-keeps-first");
    await index.preserve(second);
    await index.opened("vanilla", 300);
    assert(!await index.restored("vanilla", first.id, 200), "stale S1 ack accepted");
    assert((await index.source("vanilla"))?.id === second.id, "stale S1 ack erased S2");
    assert((await index.records())[0]?.lastOpened === 300, "stale ack regressed open time");
    assert(await index.restored("vanilla", second.id, 200), "same-ID ack refused");
    assert((await index.records())[0]?.lastOpened === 300, "matching ack regressed open time");
    results.push("conditional-S1-ack-cannot-erase-S2-or-newer-open");
    await index.preserve(second);
    await index.reset("vanilla", 400);
    assert(await index.source("vanilla") === undefined, "reset retained source intent");
    assert(!await index.restored("vanilla", second.id, 100), "late restore undid reset");
    results.push("reset-invalidates-source-and-late-ack");
  } finally { index.close(); await deleted(name); }
  await upgradeAbort();
  results.push("native-upgrade-abort-rejected");
  await serializedReset();
  results.push("origin-operation-lock-serializes-independent-resetters");
  return results;
}

async function serializedReset(): Promise<void> {
  const workspaces = { stored: async () => [], openIdle: async (): Promise<"missing"> => "missing" };
  const first = await WorkspaceStorage.open(workspaces, "vanilla", () => {});
  const second = await WorkspaceStorage.open(workspaces, "vanilla", () => {});
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const start = new Promise<void>(resolve => { entered = resolve; });
  const events: string[] = [];
  const a = first.reset(async () => { events.push("first"); entered(); await gate; events.push("first-complete"); });
  const b = second.reset(async () => { events.push("second"); });
  try {
    await start;
    assert(events.join(",") === "first", "second reset escaped the origin lock");
    release();
    await Promise.all([a, b]);
    assert(events.join(",") === "first,first-complete,second", "resets overlapped");
  } finally { release(); await Promise.allSettled([a, b]); first.close(); second.close(); await deleted("bun-wasm-sandbox-index"); }
}

async function completeBeforeResolve(index: WorkspaceIndex, source: SourceSnapshot): Promise<void> {
  const transaction = IDBDatabase.prototype.transaction;
  const events: string[] = [];
  IDBDatabase.prototype.transaction = function (...args: Parameters<IDBDatabase["transaction"]>) {
    const result = transaction.apply(this, args);
    if (args[1] === "readwrite") assert(args[2]?.durability === "strict", "preservation durability is not strict");
    result.addEventListener("complete", () => events.push("complete"));
    return result;
  };
  try { await index.preserve(source); events.push("resolved"); } finally { IDBDatabase.prototype.transaction = transaction; }
  assert(events.join(",") === "complete,resolved", `early preservation ${events.join(",")}`);
}

async function abortedAfterSuccess(index: WorkspaceIndex, source: SourceSnapshot): Promise<void> {
  const put = IDBObjectStore.prototype.put;
  let requestSucceeded = false;
  IDBObjectStore.prototype.put = function (...args: Parameters<IDBObjectStore["put"]>) {
    const result = put.apply(this, args);
    const transaction = this.transaction;
    result.addEventListener("success", () => { requestSucceeded = true; transaction.abort(); });
    return result;
  };
  let rejected = false;
  try { await index.preserve(source); } catch { rejected = true; } finally { IDBObjectStore.prototype.put = put; }
  assert(requestSucceeded && rejected, "native request success plus abort was reported saved");
}

async function upgradeAbort(): Promise<void> {
  const open = IDBFactory.prototype.open;
  const name = `sandbox-index-upgrade-test-${crypto.randomUUID()}`;
  IDBFactory.prototype.open = function (...args: Parameters<IDBFactory["open"]>) {
    const request = open.apply(this, args);
    request.addEventListener("upgradeneeded", () => request.transaction?.abort());
    return request;
  };
  let rejected = false;
  try { (await WorkspaceIndex.open(indexedDB, name)).close(); } catch { rejected = true; } finally { IDBFactory.prototype.open = open; await deleted(name); }
  assert(rejected, "aborted index upgrade was reported successful");
}

export async function quotaTransaction(): Promise<string[]> {
  const name = `sandbox-index-quota-test-${crypto.randomUUID()}`;
  const index = await WorkspaceIndex.open(indexedDB, name);
  const source = snapshot("before quota");
  await index.preserve(source);
  Object.assign(globalThis, { storageQuotaTest: { index, name, source } });
  return [name];
}

export async function refusedQuotaTransaction(): Promise<string[]> {
  const state: unknown = Reflect.get(globalThis, "storageQuotaTest");
  assert(state && typeof state === "object" && "index" in state && state.index instanceof WorkspaceIndex && "name" in state && typeof state.name === "string" && "source" in state, "quota test not prepared");
  const { index, name } = state;
  const source = snapshot("refused");
  const random = new Uint8Array(8 * 1024 * 1024 - 1024);
  for (let offset = 0; offset < random.length; offset += 65536) crypto.getRandomValues(random.subarray(offset, offset + 65536));
  const large = { ...source, bytes: random.length, entries: [{ kind: "file" as const, path: "/random", mode: 0o644, mtime: 1, data: random }] };
  let failure: unknown;
  let failedTemplate = "";
  for (let attempt = 0; attempt < 8 && !failure; attempt++) {
    failedTemplate = `quota-${attempt}`;
    try { await index.preserve({ ...large, template: failedTemplate }); } catch (error) { failure = error; }
  }
  try {
    assert(failure instanceof DOMException && failure.name === "QuotaExceededError", `control native write did not fail with quota: ${String(failure)}`);
    assert(await index.source(failedTemplate) === undefined, "quota-failed preserve changed source");
    assert((await index.source("vanilla"))?.id === parseSnapshot(state.source).id, "quota pressure changed previous source");
    return ["native-quota-transaction-refused-and-source-retained"];
  } finally { index.close(); await deleted(name); Reflect.deleteProperty(globalThis, "storageQuotaTest"); }
}

const fsWorker = () => new URL("/fs-worker.js", location.href);
/** A name whose leading U+FEFF a default TextDecoder strips, turning it into an excluded root. */
const BOM_FILE = `${APP}/\uFEFFnode_modules/user.txt`;

/** A runtime on a template's catalog workspace, as the sandbox opens it; it holds the workspace while open. */
async function seededRuntime(template: string, text: string): Promise<Runtime> {
  const runtime = createRuntime({ filesystem: { storage: "indexeddb", name: await templateWorkspace(template), onBusy: "error" }, workers: { fs: fsWorker() } });
  await runtime.filesystem.mkdirp(APP);
  await runtime.filesystem.writeFile(`${APP}/index.ts`, text);
  await runtime.filesystem.mkdirp(BOM_FILE.slice(0, BOM_FILE.lastIndexOf("/")));
  await runtime.filesystem.writeFile(BOM_FILE, "kept");
  await runtime.filesystem.mkdirp(SEED_MARKER);
  await runtime.filesystem.flush();
  return runtime;
}

/** Seeds a template's workspace and closes it, leaving it idle. */
export async function seedIdleWorkspace(template: string, text: string): Promise<string> {
  await (await seededRuntime(template, text)).dispose();
  return templateWorkspace(template);
}

/** Seeds a template's workspace and keeps it open, as another tab would; the page holds it until closed. */
export async function holdWorkspace(template: string, text: string): Promise<string> {
  const runtime = await seededRuntime(template, text);
  Object.assign(globalThis, { heldRuntime: runtime });
  return templateWorkspace(template);
}

/** Disposes the held runtime, releasing its workspace. */
export async function releaseWorkspace(): Promise<void> {
  const runtime: unknown = Reflect.get(globalThis, "heldRuntime");
  if (runtime && typeof runtime === "object" && "dispose" in runtime && typeof runtime.dispose === "function") await runtime.dispose();
  Reflect.deleteProperty(globalThis, "heldRuntime");
}

/**
 * Eviction over Waffle's real workspace catalog: the idle template's workspace is preserved, deleted
 * and restored into its fresh workspace; the held one is reported busy and kept. Removes what it made.
 */
export async function catalogEviction(idle: string, active: string, created: readonly string[]): Promise<string[]> {
  const indexName = `sandbox-eviction-test-${crypto.randomUUID()}`;
  const index = await WorkspaceIndex.open(indexedDB, indexName);
  const ids = new Set(created);
  // Removal runs while eviction still holds the presence lock that every opening page shares.
  let removedUnderPresence = false;
  const catalog: WorkspaceCatalog = { ...workspaces, remove: async (id, options) => {
    removedUnderPresence = await navigator.locks.request(`bun-wasm-sandbox-presence:${workspaceName(idle)}`, { mode: "shared", ifAvailable: true }, lock => lock === null);
    return workspaces.remove(id, options);
  } };
  try {
    const release = await holdWorkspacePresence(idle);
    try { assert(await openIdleWorkspace(workspaceName(idle)) === "busy", "a page's presence did not keep its closed workspace from eviction"); }
    finally { release(); }
    const report = await evictIdle({
      index,
      stored: () => storedWorkspaceNames(),
      openIdle: (name, signal) => openIdleWorkspace(name, signal, catalog),
      policy: async () => ({ outputs: [], templatePaths: new Set<string>() }),
      clearDownloadCache: async () => false,
    }, [idle, active], "current", 0);
    assert(report.kept.length === 0, `eviction kept workspaces: ${report.kept.map(item => `${item.template}: ${String(item.error)}`).join("; ")}`);
    assert(report.evicted.join() === idle && report.busy.join() === active, `evicted ${report.evicted} busy ${report.busy}`);
    const names = await storedWorkspaceNames();
    assert(!names.includes(workspaceName(idle)) && names.includes(workspaceName(active)), "the catalog does not match the eviction");
    const preserved = await index.source(idle);
    const file = preserved?.entries.find(entry => entry.path === `${APP}/index.ts`);
    assert(file?.kind === "file" && new TextDecoder().decode(file.data) === "idle edit", "the idle workspace's source was not preserved");
    assert(removedUnderPresence, "eviction released the presence lock before removing the workspace");
    assert(preserved?.entries.some(entry => entry.path === BOM_FILE), "a name with a leading U+FEFF was dropped from the snapshot");
    const freshId = await templateWorkspace(idle);
    assert(!ids.has(freshId), "the evicted workspace id was reused");
    ids.add(freshId);
    const fresh = createRuntime({ filesystem: { storage: "indexeddb", name: freshId, onBusy: "error" }, workers: { fs: fsWorker() } });
    try {
      await restoreSource(fresh.filesystem, fresh.mounts, index, idle);
      assert(await fresh.filesystem.readText(`${APP}/index.ts`) === "idle edit", "the preserved source was not restored");
      assert(await fresh.filesystem.readText(BOM_FILE) === "kept", "the U+FEFF name was not restored");
      assert(await index.source(idle) === undefined, "the restored source was not acknowledged");
    } finally { await fresh.dispose(); }
    return ["presence-holder-keeps-idle-workspace", "idle-workspace-preserved-and-evicted-under-presence", "active-workspace-busy-and-kept", "evicted-source-restored-into-fresh-workspace"];
  } finally {
    index.close();
    await deleted(indexName);
    Object.assign(globalThis, { evictionTestWorkspaces: Array.from(ids) });
  }
}

/** Removes the test's workspaces once no page holds them. */
export async function removeTestWorkspaces(): Promise<string[]> {
  const ids: unknown = Reflect.get(globalThis, "evictionTestWorkspaces");
  assert(Array.isArray(ids), "no eviction test workspaces recorded");
  const results: string[] = [];
  for (const id of ids) results.push((await removeWorkspace(String(id))).status);
  return results;
}

Object.assign(globalThis, { sandboxIndexChecks: { indexTransactions, quotaTransaction, refusedQuotaTransaction, seedIdleWorkspace, holdWorkspace, releaseWorkspace, catalogEviction, removeTestWorkspaces } });
