// Runs the shared Wasm memory fixture in the explicitly selected shared-group guest on the production
// Browser host. No mock: Chromium instantiates the group core and side through Waffle's worker.
// source env.sh && BUN_WASM_PROFILE_PROGRAM=<group>/bun.wasm bun web/tests/shared-wasm-memory-browser.ts chromium
import { strict as assert } from "node:assert";
import { navigateTestPage } from "./navigate-test-page.ts";
import { withoutColors } from "./terminal-text.ts";
import { sharedBrowserClocks, verifySpiderMonkeyStackWitness } from "../../scripts/spidermonkey-native-qualification";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import type { Browser, BrowserType, Page } from "playwright";
import { programKind, programProfile, sharedGroupPair } from "../../src/engine-kind.ts";
import { stageFixtureTree } from "../../scripts/fixture-tree";
import { oxcOutputs, oxcTreeVariable, requireOxcEnvironment, requireOxcTree } from "../../scripts/real-oxc-consumer";
import { buildBrowserEntries } from "../../scripts/browser-build";
import { assertOwnership, OWNERSHIP_ENTRY, pageHost, type PageHost } from "./parser-reserve-ownership.ts";
import { ADDRESS_SPACE, ADDRESS_SPACE_ENTRY, DEBT_ENTRY, sharedWasmBrowserPlan } from "./shared-wasm-browser-plan";

const web = resolve(import.meta.dir, "..");
const repository = resolve(web, "..");
const fixtureSource = join(repository, "tests/fixtures/shared-wasm-memory");
/** The 2 GiB address-space fixture the native host also runs, staged beside the shared one. */
const addressSpaceSource = join(repository, "tests/fixtures/shared-group-address-space");
const oxcTree = process.env[oxcTreeVariable];

let selectedSpiderMonkey = false;
let scratch: string | undefined;
let server: ReturnType<typeof Bun.serve> | undefined;
let browser: Browser | undefined;
let launching: Promise<Browser> | undefined;
let cleaning: Promise<void> | undefined;
const originalTmp = process.env.TMPDIR;

const cleanup = () => cleaning ??= (async () => {
  try { await (browser ?? await launching?.catch(() => undefined))?.close(); }
  finally {
    await server?.stop(true);
    if (scratch) await rm(scratch, { recursive: true, force: true });
    if (originalTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = originalTmp;
  }
})();
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => { void cleanup().finally(() => process.exit(1)); });
const driverStarted = performance.now();
const expired = () => { console.error("shared Wasm memory browser deadline"); void cleanup().finally(() => process.exit(1)); };
let deadline = setTimeout(expired, sharedBrowserClocks("quickjs").driverMs);

async function prepareSite(program: string): Promise<string> {
  const coreBytes = await Bun.file(program).bytes();
  const core = new WebAssembly.Module(coreBytes);
  const kind = programKind(core);
  if (kind === "single") throw new Error("The shared Browser fixture requires a paired core");
  const sideBytes = await Bun.file(join(dirname(program), programProfile(kind).side)).bytes();
  assert.equal(sharedGroupPair(core, sideBytes), true, "The selected Browser host program must be a shared-group pair");
  const base = process.env.RUNNER_TEMP ?? (await stat("/work/tmp").then(() => "/work/tmp", () => originalTmp ?? "/tmp"));
  scratch = await mkdtemp(join(base, "bun-wasm-shared-memory-browser-"));
  process.env.TMPDIR = scratch;
  const out = join(scratch, "site");
  console.log(JSON.stringify({ resources: { scratch, listener: "ephemeral loopback port", downloads: "none", program } }));
  await buildBrowserEntries([join(web, "tests/shared-wasm-memory-browser-main.ts"), join(web, "tests/shared-wasm-agent/worker.ts"), join(web, "src/fs-worker.ts"), join(web, "src/notification-worker.ts")], out, { runtimeWorker: true });
  await Bun.write(join(out, "index.html"), '<!doctype html><script type="module" src="./shared-wasm-memory-browser-main.js"></script>');
  if (oxcTree !== undefined) requireOxcTree(oxcTree);
  const entries = await stageFixtureTree(oxcTree ?? fixtureSource, join(out, "fixture"));
  if (oxcTree === undefined) {
    await Bun.write(join(out, "fixture/stack-depth.js"), Bun.file(join(repository, "tests/stack-depth.js")));
    entries.push({ kind: "file", path: "stack-depth.js" });
    const nested = await stageFixtureTree(addressSpaceSource, join(out, "fixture", ADDRESS_SPACE));
    entries.push({ kind: "directory", path: ADDRESS_SPACE });
    for (const entry of nested) entries.push({ kind: entry.kind, path: `${ADDRESS_SPACE}/${entry.path}` });
  }
  await Bun.write(join(out, "fixture-manifest.json"), JSON.stringify(entries));
  await mkdir(join(out, "program"));
  await Bun.write(join(out, "program/bun.wasm"), coreBytes);
  await Bun.write(join(out, "program/side.wasm"), sideBytes);
  await Bun.write(join(out, "program/kind.json"), JSON.stringify(kind));
  const tier = process.env.BUN_WASM_SPIDERMONKEY_TIER;
  if (kind === "spidermonkey" && tier !== "interp" && tier !== "pbl") throw new Error("Select an explicit SpiderMonkey tier: interp or pbl");
  await Bun.write(join(out, "program/env.json"), JSON.stringify(kind === "spidermonkey" ? { BUN_WASM_SPIDERMONKEY_TIER: tier, BUN_WASM_SPIDERMONKEY_TRACE: "1" } : {}));
  selectedSpiderMonkey = kind === "spidermonkey";
  if (selectedSpiderMonkey) {
    clearTimeout(deadline);
    deadline = setTimeout(expired, Math.max(0, sharedBrowserClocks(kind).driverMs - (performance.now() - driverStarted)));
  }

  return out;
}

function serve(out: string): number {
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const url = new URL(request.url);
    const headers = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp", "Cache-Control": "no-store" };
    if (url.pathname === "/favicon.ico") return new Response(null, { status: 204, headers });
    const path = resolve(out, `.${url.pathname === "/" ? "/index.html" : decodeURIComponent(url.pathname)}`);
    if (!path.startsWith(out + sep) || !await Bun.file(path).exists()) return new Response(null, { status: 404, headers });
    return new Response(Bun.file(path), { headers });
  } });
  return server.port!;
}

type OwnerCounters = { members: number; retained: number; regions: number; holds: number; pins: number; watches: number; published: number };
type StackProof = { low: number; high: number; stackBytes: number; pointer: number; samePointer: boolean };
type Result = { hostStacks?: readonly StackProof[]; done: true; thrown?: string; code?: number; error?: string; stdout?: string; stderr?: string; wallMs?: number; peak?: { groups: number; regions: number; holds: number; committedBytes: number }; groups?: readonly OwnerCounters[]; ended?: readonly OwnerCounters[]; budget?: number; agentCloseDelays?: Readonly<Record<string, number>> };

/** Every owner this run created has ended and holds nothing; the page budget is back to zero. */
function assertRetired(value: Result): void {
  assert.ok((value.ended?.length ?? 0) > 0, "the run never observed a group owner");
  for (const { members, retained, regions, holds, pins, watches, published } of value.ended!) {
    assert.deepEqual({ members, retained, regions, holds, pins, watches, published }, { members: 0, retained: 0, regions: 0, holds: 0, pins: 0, watches: 0, published: 0 });
  }
  assert.equal(value.budget, 0, "the page budget is released with the last group");
}

async function result(page: Page, entry: string, initialCheckpoint?: unknown): Promise<Result> {
  // A blocked guest cannot explain itself, so the page reports what it has seen so far.
  let checkpoint: unknown = initialCheckpoint;
  const report = () => void page.evaluate(() => Reflect.get(globalThis, "sharedWasmMemoryProgress")?.()).then(progress => {
    checkpoint = progress;
    console.log(JSON.stringify({ progress }));
  }, error => console.error(JSON.stringify({ captureReadFailure: String(error), checkpoint })));
  const progress = setInterval(report, 20_000);
  try {
    await page.waitForFunction(() => Reflect.get(globalThis, "sharedWasmMemoryResult"), undefined, { timeout: oxcTree === undefined ? sharedBrowserClocks(selectedSpiderMonkey ? "spidermonkey" : "quickjs", entry).pageMs : 90_000 });
    const value: Result = await page.evaluate(() => Reflect.get(globalThis, "sharedWasmMemoryResult"));
    // The page's stdout hooks are a terminal to the guest, which colours console values.
    return { ...value, stdout: value.stdout === undefined ? undefined : withoutColors(value.stdout), stderr: value.stderr === undefined ? undefined : withoutColors(value.stderr) };
  } catch (error) {
    console.error(JSON.stringify({ sharedWasmFailure: { entry, stack: error instanceof Error ? error.stack : String(error) }, checkpoint }));
    try { console.error(JSON.stringify({ failureCapture: await page.evaluate(() => Reflect.get(globalThis, "sharedWasmMemoryProgress")?.()) })); }
    catch (captureError) { console.error(JSON.stringify({ captureReadFailure: String(captureError), checkpoint })); }
    throw error;
  } finally { clearInterval(progress); }
}

interface EntryRun { readonly value: Result; readonly pageErrors: readonly string[]; readonly host: PageHost; }

async function blockedControl(page: Page, entry: string): Promise<unknown> {
  if (entry !== "member-capture-control.ts") return;
  await page.waitForFunction(() => {
    const members = Reflect.get(globalThis, "sharedWasmMemoryProgress")?.().members ?? [];
    return members.some((member: { argv: string[]; capture: { state: string; value?: { stderr: string; active: { boundary: string }[] } } }) =>
      member.argv.includes("wait") && member.capture.state === "read" && member.capture.value?.stderr.includes("member capture buffered stderr")
      && member.capture.value.active.at(-1)?.boundary === "runtime_nested.Call");
  }, undefined, { timeout: sharedBrowserClocks("quickjs", entry).pageMs });
  const checkpoint: unknown = await page.evaluate(() => Reflect.get(globalThis, "sharedWasmMemoryProgress")?.());
  console.log(JSON.stringify({ blockedMemberCapture: checkpoint }));
  if (process.env.SHARED_WASM_CONTROL === "member-capture-failure") await page.close();
  else await page.evaluate(() => Reflect.get(globalThis, "sharedWasmCaptureRelease")());
  return checkpoint;
}

async function runEntry(name: string, port: number, entry: string): Promise<EntryRun> {
  const page = await browser!.newPage();
  const pageErrors: string[] = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  await navigateTestPage(page, `http://127.0.0.1:${port}/?entry=${encodeURIComponent(entry)}${oxcTree === undefined ? "" : "&oxc=1"}`);
  const checkpoint = await blockedControl(page, entry);
  const value = await result(page, entry, checkpoint);
  const host = await pageHost(page, name);
  console.log(JSON.stringify({ browser: name, version: browser!.version(), entry, host, ...value, pageErrors }));
  await page.close();
  return { value, pageErrors, host };
}

/** Every case was a real group that ended cleanly, and each member kept its own parser reserve. */
function assertParserReserveOwnership({ value, pageErrors, host }: EntryRun, kind: string): void {
  assert.equal(value.thrown, undefined, String(value.thrown));
  assert.equal(value.code, 0, value.stderr ?? String(value.error));
  assert.deepEqual(pageErrors, []);
  assert.ok((value.peak?.groups ?? 0) > 0, "the owner never saw a memory group");
  assert.deepEqual(value.groups, [], "every group is released after its parent and child exit");
  assertRetired(value);
  assertOwnership(value.stdout ?? "", kind, host);
}

/** The same output as the native host, and every group owner retired with the page budget at zero. */
async function assertAddressSpace({ value, pageErrors }: EntryRun): Promise<void> {
  assert.equal(value.thrown, undefined, String(value.thrown));
  assert.equal(value.code, 0, value.stderr ?? String(value.error));
  assert.equal(value.stdout, await readFile(join(addressSpaceSource, "expected.txt"), "utf8"));
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(value.groups, [], "members and regions are released after the guest and its children exit");
  assertRetired(value);
}

async function assertClean({ value, pageErrors }: EntryRun): Promise<void> {
  assert.equal(value.thrown, undefined, String(value.thrown));
  assert.equal(value.code, 0, value.stderr ?? String(value.error));
  assert.equal(value.stdout, await readFile(join(fixtureSource, "expected-browser.txt"), "utf8"));
  assert.deepEqual(pageErrors, []);
  assert.ok((value.peak?.regions ?? 0) > 0, "the owner never saw a real nested region");
  assert.ok((value.peak?.committedBytes ?? 0) > 0, "the owner never charged group backing");
  assert.deepEqual(value.groups, [], "members, regions, holds and pins are released after the supported stop");
  assertRetired(value);
}

/** A failed native stop keeps its member, publication and charge: the group cannot end. */
function assertDebt({ value }: EntryRun): void {
  assert.equal(value.thrown, undefined, String(value.thrown));
  assert.equal(value.code, 0, value.stderr ?? String(value.error));
  assert.equal(value.stdout, "shared-wasm-memory failed stop: pass\n");
  assert.equal(value.groups?.length, 1, "the group with debt stays live");
  const [group] = value.groups!;
  assert.equal(group!.retained, 1);
  assert.equal(group!.members, 0);
  assert.ok(group!.published > 0, "the failed member's publication is kept");
  assert.ok(group!.regions > 0, "the failed member's regions are kept");
  assert.ok((value.budget ?? 0) > 0, "the failed member's backing stays charged");
}

function assertSpiderMonkeyCanary({ value, pageErrors }: EntryRun): void {
  assert.equal(value.thrown, undefined);
  assert.equal(value.code, 0, value.stderr ?? String(value.error));
  assert.deepEqual(pageErrors, []);
  assert.equal(value.stdout, "spidermonkey canary 599994\n");
  const { polls, entries } = verifySpiderMonkeyStackWitness(value.stderr ?? "", value.hostStacks ?? []);
  assert.ok(polls > 0);
  if (process.env.BUN_WASM_SPIDERMONKEY_TIER === "interp") assert.equal(entries, 0);
  else assert.ok(entries > 0, "selected portable baseline never executed");
  assertRetired(value);
}

function assertSpiderMonkeyRecursion({ value, pageErrors }: EntryRun): void {
  assert.equal(value.thrown, undefined);
  assert.equal(value.code, 0, value.stderr ?? String(value.error));
  assert.deepEqual(pageErrors, []);
  const observed = JSON.parse(value.stdout ?? "");
  assert.equal(observed.caught, "RangeError", "recursion must remain catchable in the guest");
  assert.ok(observed.deepest > 0);
  assert.ok(observed.again > 0, "the engine must recover for a second recursive call");
  assert.equal(observed.recovered, 42);
  assertRetired(value);
}

function assertSpiderMonkeyReentry({ value, pageErrors }: EntryRun): void {
  assert.equal(value.thrown, undefined);
  assert.equal(value.code, 0, value.stderr ?? String(value.error));
  assert.deepEqual(pageErrors, []);
  const observed = JSON.parse(value.stdout ?? "");
  assert.equal(observed.deepest, 16, "the SpiderMonkey admission guard must stop reentry before native exhaustion");
  assert.equal(observed.recovered, true, "a refused reentry must leave the callback usable");
  assert.deepEqual(value.groups, []);
  assertRetired(value);
}

function assertOxc(entry: string, { value, pageErrors }: EntryRun): void {
  assert.equal(value.thrown, undefined, String(value.thrown));
  assert.equal(value.code, 0, value.stderr ?? String(value.error));
  assert.ok(entry === "index.ts" || entry === "direct.ts" || entry === "async.ts");
  assert.equal(value.stdout, oxcOutputs[entry]);
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(value.groups, [], "the Oxc group is released after the supported stop");
  assertRetired(value);
}

async function runBrowser(type: BrowserType, name: string, port: number, kind: string): Promise<void> {
  launching = type.launch({ headless: true, downloadsPath: join(scratch!, "downloads") });
  browser = await launching;
  const plan = sharedWasmBrowserPlan(kind, oxcTree, process.env.SHARED_WASM_ENTRY);
  if (plan.spiderMonkeyCanaries) {
    assertSpiderMonkeyCanary(await runEntry(name, port, "spidermonkey-canary.ts"));
    assertSpiderMonkeyRecursion(await runEntry(name, port, "spidermonkey-recursion.ts"));
    assertSpiderMonkeyReentry(await runEntry(name, port, "spidermonkey-reentry.ts"));
  }
  const runs = [];
  for (const entry of plan.entries) runs.push({ entry, run: await runEntry(name, port, entry) });
  await browser.close();
  browser = undefined;
  launching = undefined;
  if (process.env.SHARED_WASM_CONTROL) { console.log(`control ${process.env.SHARED_WASM_CONTROL} observed`); return; }
  for (const { entry, run } of runs) {
    if (oxcTree !== undefined) assertOxc(entry, run);
    else if (entry === DEBT_ENTRY) assertDebt(run);
    else if (entry === OWNERSHIP_ENTRY) assertParserReserveOwnership(run, kind);
    else if (entry === ADDRESS_SPACE_ENTRY) await assertAddressSpace(run);
    else await assertClean(run);
  }
}

try {
  if (oxcTree !== undefined) {
    const env = { ...process.env };
    delete env[oxcTreeVariable];
    requireOxcEnvironment(env);
  }
  const program = process.env.BUN_WASM_PROFILE_PROGRAM;
  if (!program) throw new Error("Set BUN_WASM_PROFILE_PROGRAM to a matching shared-group core; a missing guest is a failure");
  // Playwright reports a renderer crash only as "Target crashed"; its browser log keeps Chromium's stderr,
  // which names the cause (for example "V8 javascript OOM"). The debug module reads DEBUG when it loads.
  process.env.DEBUG ??= "pw:browser";
  const playwright = await import("playwright");
  const types = { chromium: playwright.chromium, firefox: playwright.firefox, webkit: playwright.webkit };
  const names = process.argv.slice(2).length ? process.argv.slice(2) : ["chromium"];
  const out = await prepareSite(resolve(program));
  const port = serve(out);
  for (const name of names) {
    assert.ok(name in types, `unknown browser ${name}`);
    await runBrowser(types[name as keyof typeof types], name, port, String(JSON.parse(await readFile(join(out, "program/kind.json"), "utf8"))));
  }
} finally {
  clearTimeout(deadline);
  await cleanup();
}
