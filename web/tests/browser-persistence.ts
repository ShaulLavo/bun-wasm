// Browser durability gate and corpus diagnostic. No Rust/WASM build or package payload is used.
import { strict as assert } from "node:assert";
import { navigateTestPage } from "./navigate-test-page.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { chromium, firefox, webkit, type Browser, type BrowserContext, type Page } from "playwright";
import { browserBuildConfig } from "../../scripts/browser-build";
import { installQuotaControl } from "./persistence-quota-host";
import type {
  PersistenceCommand, PersistenceCommandArgs, PersistenceCommandResult, PersistenceHarness, PersistenceHarnessMethod as HarnessMethod,
  PersistenceHarnessResult as HarnessResult, PersistenceMeasurements,
} from "./persistence-browser-main";

type HarnessPage = typeof globalThis & { persistenceHarness?: PersistenceHarness };
/** One browser's report row; each optional field is filled by the gate that measured it. */
interface BrowserRow extends PersistenceMeasurements {
  browser: string;
  version: string;
  reload: boolean;
  checks: string[];
  quotaControl?: Awaited<ReturnType<typeof checkQuotaControl>>;
  payloadAccounting?: Awaited<ReturnType<typeof checkPayloadAccounting>>;
  storageInventory?: Awaited<ReturnType<typeof runStorageCases>>;
  storageTests?: string[];
  cleanup?: { contextClosed: boolean; databaseNames: string[] };
}

let scratch: string | undefined, server: ReturnType<typeof Bun.serve> | undefined;
let browser: Browser | undefined, launch: Promise<Browser> | undefined;
let cleanupPromise: Promise<void> | undefined;
const previousTmp = process.env.TMPDIR;
function cleanup(): Promise<void> {
  return cleanupPromise ??= (async () => {
    try { await (browser ?? await launch?.catch(() => undefined))?.close(); }
    finally {
      await server?.stop(true); if (scratch) await rm(scratch, { recursive: true, force: true });
      if (previousTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previousTmp;
    }
  })();
}
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => { void cleanup().finally(() => process.exit(1)); });
const smoke = process.env.PERSIST_SMOKE === "1";
const storage = process.env.PERSIST_STORAGE === "opfs" ? "opfs" as const : "indexeddb" as const;
const deadline = setTimeout(() => { console.error("persistence gate timed out"); void cleanup().finally(() => process.exit(1)); }, smoke ? 90_000 : 900_000);
const pageOnly = process.argv.includes("--page-only");
const storageOnly = process.argv.includes("--storage-only");
const engines = process.argv.slice(2).filter(value => !value.startsWith("--"));
const report: { method: string; platform: string; arch: string; storage: string; browsers: BrowserRow[]; error?: string } = {
  method: "Headless real-browser selected-storage durability, page termination, exclusive-writer and lazy-data gates. Original spike 3 corpus geometry: 10,000 package-sized files plus three 8 MiB files; synthetic deterministic contents, no upstream code/content. One corpus sample per engine, timings diagnostic not performance thresholds. Browser profiles, workers, server and build scratch owned by this process.",
  platform: process.platform, arch: process.arch, storage, browsers: [],
};
async function ready(context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  await navigateTestPage(page, `http://127.0.0.1:${server!.port}/`);
  await page.waitForFunction(() => (globalThis as HarnessPage).persistenceHarness);
  return page;
}
async function call<M extends HarnessMethod>(page: Page, method: M, ...args: Parameters<PersistenceHarness[M]>): Promise<HarnessResult<M>> {
  const reply: unknown = await page.evaluate(({ method, args }) => {
    const harness = (globalThis as HarnessPage).persistenceHarness!;
    return Reflect.apply(harness[method], harness, args) as unknown;
  }, { method, args });
  return reply as HarnessResult<M>;
}
async function direct<C extends PersistenceCommand>(page: Page, command: C, args?: PersistenceCommandArgs<C>): Promise<PersistenceCommandResult<C>> {
  const reply: unknown = await page.evaluate(({ command, args }) => (globalThis as HarnessPage).persistenceHarness!.direct(command, args), { command, args });
  return reply as PersistenceCommandResult<C>;
}
async function runStorageCases(browser: Browser, listing: Page) {
  const registered = await direct(listing, "storageTestNames", { storage });
  const filter = process.env.PERSIST_STORAGE_FILTER;
  const selected = registered.filter(label => !filter || label.includes(filter));
  assert.ok(selected.length > 0, "selected storage contract suite must execute cases");
  const executed: string[] = [];
  for (const label of selected) {
    const context = await browser.newContext();
    try {
      const page = await ready(context);
      await installQuotaControl(context, page,
        label === "idle workspace full origin open and read" || label.startsWith("checkpoint failure"));
      executed.push(await direct(page, "storageTest", { storage, label }));
      console.log(`PASS ${storage}: ${label}`);
    } finally { await context.close(); }
  }
  assert.deepEqual(executed, selected, "execute every selected storage case exactly once");
  if (!filter) assert.deepEqual(executed, registered, "execute every registered storage case");
  return { registered, selected, executed };
}

async function checkQuotaControl(browser: Browser) {
  const context = await browser.newContext();
  try { return await checkNativeQuota(context); }
  finally { await context.close(); }
}

async function checkNativeQuota(context: BrowserContext) {
  const page = await ready(context);
  const { cdp } = await installQuotaControl(context, page, true);
  assert.ok(cdp, "native quota regression requires Chromium CDP");
  await direct(page, "quotaOpen", "quota-control");
  assert.equal(await direct(page, "quotaControl", "cap"), true);
  const rejected = await direct(page, "quotaWrite", "quota-control");
  assert.equal(rejected, "QuotaExceededError", "real IndexedDB must reject a native write");
  assert.equal(await direct(page, "quotaControl", "reset"), true);
  const reset = await direct(page, "quotaWrite", "quota-control");
  assert.equal(reset, "committed", "the same write must commit after quota reset");
  await cdp.detach();
  await assert.rejects(direct(page, "quotaControl", "cap"), /detached|closed/i);
  return { rejected, reset, hostErrorPropagated: true };
}
async function checkPayloadAccounting(page: Page, prefix: string, databases: string[]) {
  assert.equal(storage, "indexeddb", "payload accounting uses IndexedDB only");
  const database = `${prefix}-payload-accounting`;
  databases.push(database);
  await direct(page, "open", { name: database, storage });
  const seeded = await direct(page, "seedChunkedPayload");
  const stringKey = await direct(page, "stringKeyPayloadControl");
  assert.equal(stringKey.delta.nativeDataRequests, 1, "string-key control must issue one native data request");
  assert.equal(stringKey.delta.nativePayloadRequests, 1, "byte-bearing string-key records must count as payload");
  assert.equal(stringKey.delta.nativePayloadBytes, 3, "string-key payload bytes must be measured");
  assert.equal(stringKey.delta.nativeMetadataRecords, 0, "string-key payload must not be counted as metadata");
  assert.deepEqual(stringKey.cursor.keys, ["a-metadata", "string-key", "z-payload"], "cursor control must continue after metadata");
  assert.equal(stringKey.cursor.delta.nativeDataRequests, 1, "continued cursor is one native request");
  assert.equal(stringKey.cursor.delta.nativeMetadataRecords, 1, "cursor control must observe metadata");
  assert.equal(stringKey.cursor.delta.nativePayloadRequests, 2, "cursor control must observe every later payload record");
  assert.equal(stringKey.cursor.delta.nativePayloadBytes, 6, "cursor control must count every later payload byte");
  await direct(page, "close");
  await page.reload();
  await page.waitForFunction(() => (globalThis as HarnessPage).persistenceHarness);
  const reopened = await direct(page, "open", { name: database, storage });
  assert.equal(reopened.reads, 0, "index reopen must not issue logical payload reads");
  assert.equal(reopened.readBytes, 0, "index reopen must not load logical payload bytes");
  assert.equal(reopened.nativePayloadRequests, 0, "index reopen must not issue native payload requests");
  assert.equal(reopened.nativePayloadBytes, 0, "index reopen must not load native payload bytes");
  assert.ok(reopened.nativeDataRequests > 0, "index reopen must retain total native data request accounting");
  assert.equal(reopened.nativeDataRequests, reopened.nativeMetadataRecords, "index reopen requests must be metadata records only");
  const payloadRead = await direct(page, "readChunkedPayload");
  assert.equal(payloadRead.bytes, seeded.bytes, "chunked payload control must return all bytes");
  assert.equal(payloadRead.reads, 1, "positive payload control must issue one logical read");
  assert.equal(payloadRead.readBytes, seeded.bytes, "positive payload control must report all logical bytes");
  assert.ok(payloadRead.nativePayloadRequests > 0, "positive payload control must issue native payload requests");
  assert.equal(payloadRead.nativePayloadBytes, seeded.bytes, "positive payload control must report native payload bytes");
  assert.ok(payloadRead.nativeMetadataRecords > 0, "positive payload control must retain manifest metadata accounting");
  assert.equal(payloadRead.nativeDataRequests, payloadRead.nativeMetadataRecords + payloadRead.nativePayloadRequests, "single-record get requests must equal classified records in this control");
  await direct(page, "close");
  return { seeded, stringKey, reopened, payloadRead };
}

try {
  const checkPersistenceCase = async () => {
    scratch = await mkdtemp(join(process.env.PERSISTENCE_SCRATCH_ROOT ?? tmpdir(), "bun-wasm-persistence-"));
    const out = join(scratch!, "dist"), main = resolve(import.meta.dir, "persistence-browser-main.ts");
    const entries = [main, resolve(import.meta.dir, "../src/fs-worker.ts")].concat(pageOnly ? [] : [resolve(import.meta.dir, "persistence-browser-worker.ts")]);
    const built = await Bun.build(browserBuildConfig(entries, out));
    assert.ok(built.success, built.logs.map(String).join("\n"));
    await Bun.write(join(out, "index.html"), '<!doctype html><script type="module" src="./persistence-browser-main.js"></script>');
    server = Bun.serve({ hostname: "127.0.0.1", port: Number(process.env.PERSISTENCE_PORT ?? 43183), async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/favicon.ico") return new Response(null, { status: 204 });
      const file = resolve(out, `.${path === "/" ? "/index.html" : path}`);
      if (!file.startsWith(out + sep) || !await Bun.file(file).exists()) return new Response(null, { status: 404 });
      return new Response(Bun.file(file), { headers: { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" } });
    } });
    for (const name of engines.length ? engines : smoke || process.env.CI ? ["chromium"] : ["chromium", "firefox", "webkit"]) {
      const checkBrowserPersistence = async () => {
        const type = { chromium, firefox, webkit }[name];
        assert.ok(type, `unknown browser ${name}`);
        launch = type.launch({ headless: true, downloadsPath: join(scratch!, "downloads"), tracesDir: join(scratch!, "traces") });
        browser = await launch;
        const context = await browser.newContext();
        const errors: string[] = [];
        context.on("page", page => page.on("pageerror", error => errors.push(error.message)));
        const page = await ready(context);
        const prefix = `bunwasm-step3c-${storage}-${name}-${crypto.randomUUID()}`;
        const databases = [prefix];
        const row: BrowserRow = { browser: name, version: browser.version(), reload: false, checks: [] };
        report.browsers.push(row);

        try {
          if (process.env.PERSIST_QUOTA_CONTROL === "1") {
            row.quotaControl = await checkQuotaControl(browser!);
            console.log(`${name}: ${JSON.stringify(row.quotaControl)}`);
            return;
          }
          if (process.env.PERSIST_PAYLOAD_ACCOUNTING === "1") {
            row.payloadAccounting = await checkPayloadAccounting(page, prefix, databases);
            row.checks.push("indexeddb-chunked-payload-accounting-index-reopen-and-positive-read");
            assert.deepEqual(errors, []);
            console.log(`${name} ${browser!.version()}: focused IndexedDB payload accounting passed`);
            return;
          }
          if (!pageOnly) {
            row.storageInventory = await runStorageCases(browser!, page);
            row.storageTests = row.storageInventory.executed;
          }
          if (!storageOnly) {
            const checkDurability = async () => {
              // This test is deliberately available before backend integration: the old memory-only
              // worker completes flush but loses every byte and inode as soon as this page reloads.
              await call(page, "open", prefix, true, storage);
              await call(page, "mkdir", "/tree");
              await call(page, "write", "/tree/original.bin", [0, 255, 1, 0, 128]);
              await call(page, "write", "/deleted.bin", [9, 8, 7]);
              await call(page, "move", "/tree/original.bin", "/renamed.bin");
              await call(page, "remove", "/deleted.bin");
              await call(page, "flush");
              const before = await call(page, "snapshot");
              assert.equal(before.length, 1);
              await page.reload();
              await page.waitForFunction(() => (globalThis as HarnessPage).persistenceHarness);
              await call(page, "open", prefix, true, storage);
              assert.deepEqual(await call(page, "snapshot"), before, "immediate reload after durable flush must preserve bytes, inode, mtime, rename and unlink");
              row.reload = true; row.checks.push("durable-page-reload-bytes-inode-mtime-rename-unlink");
              if (!pageOnly) {
                const checkTakeoverAndRecovery = async () => {
                  const contender = await ready(context);
                  if (storage === "opfs") {
        const opening = call(contender, "open", prefix, true, storage);
        await contender.waitForFunction(() => (globalThis as HarnessPage).persistenceHarness!.storageState() === "waiting");
                    await call(page, "destroy");
        await opening;
        assert.equal(await call(contender, "storageState"), "ready");
        row.checks.push("opfs-second-tab-waits-then-opens-without-reload-after-owner-close");
                  } else {
                    await call(contender, "open", prefix, true, storage);
                    await page.waitForFunction(() => (globalThis as HarnessPage).persistenceHarness!.state.ownershipLost);
                    const message = await page.evaluate(() => (globalThis as HarnessPage).persistenceHarness!.state.ownershipMessage);
                    assert.match(message, /This workspace was opened in another tab. Reload to continue here./);
                    assert.match(message, /Unsaved changes in this tab weren't kept./);
                    await assert.rejects(call(page, "write", "/stale.bin", [1]), /opened in another tab/);
                    await assert.rejects(call(page, "flush"), /opened in another tab/);
                    row.checks.push("indexeddb-newest-tab-wins-old-worker-stops-and-reports-loss");
                  }
                  assert.deepEqual(await call(contender, "snapshot"), before, "takeover preserves acknowledged saves and rejects stale persistence");
                  await call(contender, "destroy"); await contender.close();

                  // Close after a real partial OPFS write, or at the IndexedDB transaction boundary.
                  // A committed new generation and an aborted old generation are both correct; partial
                  // namespace/data or an empty recovered tree are never accepted.
                  row.interrupted = [];
                  for (const boundary of storage === "opfs" ? ["payload", "snapshot"] as const : ["transaction", "transaction", "transaction"] as const) {
                    const db = `${prefix}-interrupt-${row.interrupted.length}`; databases.push(db);
                    const victim = await ready(context);
                    await direct(victim, "open", { name: db, storage });
                    const old = await direct(victim, "seedInterrupted");
                    await victim.evaluate(boundary => { void (globalThis as HarnessPage).persistenceHarness!.direct("interruptCommit", boundary).catch(() => {}); }, boundary);
                    await victim.waitForFunction(() => (globalThis as HarnessPage).persistenceHarness!.state.commitStarted);
                    if (storage === "opfs") assert.deepEqual(await victim.evaluate(() => {
                      const state = (globalThis as HarnessPage).persistenceHarness!.state;
                      return { boundary: state.boundary, partialWrite: state.partialWrite };
                    }), { boundary, partialWrite: true });
                    await victim.close();
                    const reader = await ready(context);
                    await direct(reader, "open", { name: db, storage });
                    const recovered = await direct(reader, "inspectInterrupted");
                    assert.ok(recovered.state === "old" || recovered.state === "new", `interrupted commit recovered partial/empty data: ${JSON.stringify(recovered)}`);
                    if (recovered.state === "old") assert.deepEqual(recovered.metadata, old.metadata);
                    row.interrupted.push({ boundary, ...recovered });
                    await call(reader, "destroy"); await reader.close();
                  }
                  row.checks.push(storage === "opfs" ? "page-close-partial-native-payload-and-snapshot-writes-old-or-new" : "page-close-midcommit-old-or-new-never-empty");

                  if (!smoke) {
                    const checkCorpus = async () => {
                      const db = `${prefix}-corpus`; databases.push(db);
                      const bench = await ready(context);
                      await direct(bench, "open", { name: db, storage });
                      row.corpus = await direct(bench, "createCorpus");
                      assert.equal(row.corpus.files, 10_003);
                      if (storage === "opfs") {
                        assert.equal(row.corpus.persistPayloadFlushes, 0, "background checkpoints must not fsync payloads");
                        assert.equal(row.corpus.durableFile.nativePayloadFlushes, 1, "explicit file flush must fsync exactly that payload");
                      }
                      await call(bench, "destroy");
                      // A new document/worker eliminates any memory cache and measures index-only startup.
                      await bench.reload(); await bench.waitForFunction(() => (globalThis as HarnessPage).persistenceHarness);
                      row.indexReload = await direct(bench, "open", { name: db, storage });
                      assert.equal(row.indexReload.reads, 0, "opening the durable index must not read payloads");
                      assert.equal(row.indexReload.nativePayloadRequests, 0, "index open must not issue native payload get/getAll/cursor requests");
                      row.metadataOnly = await direct(bench, "metadataCorpus");
                      assert.equal(row.metadataOnly.files, 10_003);
                      assert.equal(row.metadataOnly.reads, 0, "stat/list metadata must not force payload reads");
                      assert.equal(row.metadataOnly.nativePayloadRequests, 0);
                      row.firstData = await direct(bench, "firstData");
                      assert.equal(row.firstData.reads, 1, "the first file access must load exactly its payload");
                      assert.equal(row.firstData.nativePayloadRequests, 1);
                      if (storage === "opfs") {
                        row.cacheChurn = await direct(bench, "cacheChurn");
                        assert.ok(row.cacheChurn.distinctFiles > 253);
                        assert.ok(row.cacheChurn.additionalOpenedHandles > 253, "cache churn must reach native storage, not only the runtime byte cache");
                        assert.ok(row.cacheChurn.peakHandles <= 65, "native handles must stay bounded including metadata writes");
                      }
                      row.fullRead = await direct(bench, "readCorpus");
                      assert.equal(row.fullRead.files, 10_003);
                      assert.equal(row.fullRead.bytes, row.corpus.bytes);
                      assert.equal(row.fullRead.bad, 0, "every corpus byte must survive persistence and lazy reload");
                      if (storage === "opfs") assert.ok(row.fullRead.peakHandles <= 65);
                      row.checks.push("10003-files-persist-index-only-reload-first-payload-full-read");
                      if (storage === "opfs" && process.env.PERSIST_RAW_CORPUS === "1") {
                        row.rawCorpus = await direct(bench, "rawCorpus");
                        assert.equal(row.rawCorpus.files, row.corpus.files); assert.equal(row.rawCorpus.bytes, row.corpus.bytes);
                        assert.equal(row.rawCorpus.payloadFlushes, 0); assert.equal(row.rawCorpus.snapshotFlushes, 1);
                        assert.equal(row.rawCorpus.cleanup.activeHandles, 0);
                      }
                      await call(bench, "destroy"); await bench.close();
                      console.log(`${name} ${browser!.version()}: corpus background-checkpoint=${row.corpus.persistMs.toFixed(1)}ms durable-one-file=${row.corpus.durableFile.flushMs.toFixed(1)}ms index=${row.indexReload.ms.toFixed(1)}ms first=${row.firstData.ms.toFixed(1)}ms full=${row.fullRead.ms.toFixed(1)}ms`);

                    };
                    await checkCorpus();
                  }
                  assert.deepEqual(errors, []);
                  console.log(`${name} ${browser!.version()}: storage and persistence gates passed`);

                };
                await checkTakeoverAndRecovery();
              }

            };
            await checkDurability();
          }
        } finally {
          await call(page, "destroy").catch(() => {});
          await context.close();
          // The disposable context owns every database, including pages killed during commit.
          row.cleanup = { contextClosed: true, databaseNames: databases };
        }
        await browser.close(); browser = undefined; launch = undefined;

      };
      await checkBrowserPersistence();
    }

  };
  await checkPersistenceCase();
} catch (error) { report.error = error instanceof Error ? error.stack : String(error); throw error; }
finally {
  if (process.env.PERSISTENCE_OUTPUT) await Bun.write(process.env.PERSISTENCE_OUTPUT, JSON.stringify(report, null, 2) + "\n");
  clearTimeout(deadline); await cleanup();
}
