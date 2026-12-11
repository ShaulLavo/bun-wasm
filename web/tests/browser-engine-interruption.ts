import { selectInterruptionEngines, interruptionInputs, type InterruptionEngine } from "./engine-interruption-cases";
import { navigateTestPage } from "./navigate-test-page.ts";
// Real-worker step 7a gate. Never builds WASM. Run after the matching fresh builds:
// BUN_WASM_INTERRUPTION_DIST=/absolute/dist bun tests/browser-engine-interruption.ts chromium firefox webkit
// BUN_WASM_INTERRUPTION_DIST=/absolute/dist bun tests/browser-engine-interruption.ts --benchmark safari
// Safari is actual desktop Safari via its existing WebDriver permission, not Playwright WebKit.
// The same page/worker harness runs on the Mac fleet host; do not enable automation settings here.
import assert from "node:assert/strict";
import { assertEngineInterruptionResult, runPhasePages, type PageResult } from "./engine-interruption-result";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { tmpdir, availableParallelism, loadavg } from "node:os";
import { buildBrowserEntries } from "../../scripts/browser-build";
import type { Browser } from "playwright";
import type { SafariScriptReply, SafariSession, WebDriverFailure } from "./safari-webdriver";
import { allocateSafariDriverPort, assertSafariDriverAlive, ownSafariDriver, safariDriverOwnershipDiagnostic, stopSafariDriver, type SafariDriverOwnership } from "./engine-interruption-safari";

export interface RunnerCleanup {
  safe: boolean;
  errors?: string[];
  [resource: string]: unknown;
}
/** One browser's live report: the admitted page result merged over the runner's own fields. */
export interface BrowserGateReport extends PageResult {
  browser: string;
  ok: boolean;
  cleanup: NonNullable<PageResult["cleanup"]> & { safe: boolean };
  version?: string;
  error?: string;
  browserCleanup?: RunnerCleanup;
  mainPage?: PageResult;
  progress?: unknown;
}
/** Page globals the interruption harness publishes. */
type InterruptionPage = typeof globalThis & { engineInterruptionResult?: PageResult; engineInterruptionProgress?: () => unknown };

export interface BrowserGateOutput {
  ok: boolean;
  artifacts: readonly unknown[];
  reports: BrowserGateReport[];
  cleanup: RunnerCleanup;
  error?: string;
  unsafeCleanup?: string;
}
function errorText(error: unknown): string {
  return error instanceof Error ? error.stack ?? String(error) : String(error);
}
async function boundedCleanup<T>(name: string, run: () => T | Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([Promise.resolve().then(run), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${name} cleanup timed out after ${timeoutMs}ms; resource shutdown is unproved`)), timeoutMs);
    })]);
  } finally { clearTimeout(timer); }
}
// Each resource gets an independent, bounded attempt. One failed/hung close must
// never skip the session, driver, listener or scratch, nor become safe:true.
export async function collectRunnerCleanup(steps: readonly { name: string; timeoutMs?: number; run: () => unknown | Promise<unknown> }[], timeoutMs = 5_000): Promise<RunnerCleanup> {
  const result: RunnerCleanup = { safe: true };
  const errors: string[] = [];
  for (const step of steps) {
    try { await boundedCleanup(step.name, step.run, step.timeoutMs ?? timeoutMs); result[step.name] = true; }
    catch (error) { result[step.name] = false; result.safe = false; errors.push(`${step.name}: ${errorText(error)}`); }
  }
  if (errors.length) result.errors = errors;
  return result;
}
// Scratch may contain live profiles or bundle writes. Keep it intact whenever
// any consumer's shutdown is unproved, but still attempt independent teardown.
export async function finishRunnerCleanup(options: {
  prepared: RunnerCleanup;
  closed: RunnerCleanup;
  scratch?: string;
  scratchCreation?: Promise<string>;
  stopListener: () => unknown | Promise<unknown>;
  removeScratch: (directory: string) => unknown | Promise<unknown>;
  restoreEnvironment: () => unknown | Promise<unknown>;
  timeoutMs?: number;
}): Promise<RunnerCleanup> {
  const { prepared, closed } = options;
  const listener = await collectRunnerCleanup([{ name: "listenerClosed", run: options.stopListener }], options.timeoutMs);
  const rest = await collectRunnerCleanup([
    { name: "scratchRemoved", async run() {
      if (!prepared.safe || !closed.safe || !listener.safe) {
        throw new Error(`scratch retained while consumer shutdown is unproved: ${options.scratch ?? "creation pending"}`);
      }
      const directory = options.scratch ?? await options.scratchCreation?.catch(() => undefined);
      if (directory) await options.removeScratch(directory);
    } },
    { name: "temporaryEnvironmentRestored", run: options.restoreEnvironment },
  ], options.timeoutMs);
  const errors = (prepared.errors ?? []).concat(closed.errors ?? [], listener.errors ?? [], rest.errors ?? []);
  return { ...prepared, ...closed, ...listener, ...rest, safe: prepared.safe && closed.safe && listener.safe && rest.safe, ...(errors.length ? { errors } : {}) };
}

// Import-safe orchestration lets failure/teardown paths be exercised without a
// browser or WASM. Functional RED is independent from unsafe resource cleanup.
export async function runBrowserGate(options: {
  names: readonly string[];
  artifacts: readonly unknown[];
  benchmark?: boolean;
  pm?: boolean;
  engines?: readonly InterruptionEngine[];
  cleanupTimeoutMs?: number;
  prepare?: () => Promise<void>;
  runBrowser: (name: string, report: BrowserGateReport) => Promise<PageResult>;
  teardownBrowser: (name: string) => Promise<RunnerCleanup>;
  cleanup: () => Promise<RunnerCleanup>;
  writeReport: (report: BrowserGateOutput) => Promise<void>;
  onState?: (report: BrowserGateOutput) => void;
  onReport?: (report: BrowserGateReport) => void;
}): Promise<BrowserGateOutput> {
  const output: BrowserGateOutput = { ok: false, artifacts: options.artifacts, reports: [], cleanup: { safe: false } };
  options.onState?.(output);
  try {
    const checkEngineCase = async () => {
    await options.prepare?.();
    for (const name of options.names) {
      const report: BrowserGateReport = { browser: name, ok: false, cleanup: { safe: true } };
      output.reports.push(report);
      try {
        const result = await options.runBrowser(name, report);
        Object.assign(report, result, { browser: name });
        // Do not replace page diagnostics/outcomes when admission fails.
        if (result.cleanup?.safe === false || (result.unsafeCleanup !== undefined && result.unsafeCleanup !== null)
          || result.outcomes?.some(outcome => outcome.cleanup?.safe === false)) {
          report.cleanup = { ...result.cleanup, safe: false };
          output.unsafeCleanup = `${name}: ${result.unsafeCleanup ?? "page execution quiescence or resource cleanup is unproved"}`;
        }
        assertEngineInterruptionResult(result, Boolean(options.benchmark), options.engines, Boolean(options.pm));
      } catch (error) { report.ok = false; report.error = errorText(error); }
      finally {
        let closed: RunnerCleanup;
        try { closed = await boundedCleanup(`${name} browser`, () => options.teardownBrowser(name), options.cleanupTimeoutMs ?? 45_000); }
        catch (error) { closed = { safe: false, errors: [errorText(error)] }; }
        report.browserCleanup = closed;
        report.cleanup = { ...report.cleanup, safe: report.cleanup?.safe !== false && closed.safe };
        if (!closed.safe) {
          report.ok = false;
          const failure = `${name} browser cleanup: ${closed.errors?.join("; ") ?? JSON.stringify(closed)}`;
          report.error = report.error ? `${report.error}\n${failure}` : failure;
          output.unsafeCleanup = output.unsafeCleanup ? `${output.unsafeCleanup}\n${failure}` : failure;
        }
      }
      options.onReport?.(report);
      if (output.unsafeCleanup) break;
    }

    };
    await checkEngineCase();
  } catch (error) { output.error = errorText(error); }
  finally {
    try { output.cleanup = await boundedCleanup("all owned resources", options.cleanup, options.cleanupTimeoutMs ?? 45_000); }
    catch (error) { output.cleanup = { safe: false, errors: [errorText(error)] }; }
    if (!output.cleanup.safe) {
      const failure = `owned resource cleanup: ${output.cleanup.errors?.join("; ") ?? JSON.stringify(output.cleanup)}`;
      output.unsafeCleanup = output.unsafeCleanup ? `${output.unsafeCleanup}\n${failure}` : failure;
    }
    output.cleanup.safe = output.cleanup.safe && !output.unsafeCleanup;
    output.ok = !output.error && output.cleanup.safe && output.reports.length === options.names.length && output.reports.every(report => report.ok);
    // Deliberately outside the cleanup try: output is still attempted if teardown
    // throws. An output write failure itself must reject, not claim a green run.
    await options.writeReport(output);
  }
  return output;
}

async function main(): Promise<boolean> {
  const functionalPageTimeoutMs = 600_000;
  const functionalDriverTimeoutMs = 615_000;
  const functionalBrowserTimeoutMs = 640_000;
  const args = process.argv.slice(2);
  const benchmark = args.includes("--benchmark");
  const pm = args.includes("--pm");
  const engineArgs = args.filter(arg => arg.startsWith("--engines="));
  assert.ok(engineArgs.length <= 1, "duplicate interruption engine selection");
  const engines = selectInterruptionEngines(engineArgs[0]?.slice("--engines=".length));
  const names = args.filter(name => name !== "--benchmark" && name !== "--pm" && !name.startsWith("--engines="));
  if (!names.length) names.push("chromium", "firefox", "webkit");
  const root = resolve(import.meta.dir, "../..");
  const dist = resolve(process.env.BUN_WASM_INTERRUPTION_DIST ?? join(root, "dist"));
  const baselineDist = process.env.BUN_WASM_INTERRUPTION_BASELINE_DIST;
  const artifacts: { name: string; path: string; route: string; bytes: number; modified: string }[] = [];
  const originalTmpdir = process.env.TMPDIR;
  let scratch: string | undefined;
  let scratchCreation: Promise<string> | undefined;
  let preparing: Promise<void> | undefined;
  let openingSession: Promise<SafariSession> | undefined;
  let server: ReturnType<typeof Bun.serve> | undefined;
  let browser: Browser | undefined, launching: Promise<Browser> | undefined;
  let driver: ReturnType<typeof Bun.spawn> | undefined;
  let driverOwnership: SafariDriverOwnership | undefined;
  let session: string | undefined;
  let stopping = false;
  let cleanupPromise: Promise<RunnerCleanup> | undefined;
  let browserCleanupPromise: Promise<RunnerCleanup> | undefined;
  let driverPort = 0;
  let url = "";
  let state: BrowserGateOutput | undefined;
  const requestedDriverPort = process.env.ENGINE_INTERRUPTION_SAFARI_PORT === undefined ? 0 : Number(process.env.ENGINE_INTERRUPTION_SAFARI_PORT);
  function assertRunning(): void { assert.ok(!stopping, "engine interruption runner is stopping"); }
  async function webdriver<T = unknown>(path: string, method = "GET", body?: unknown): Promise<T> {
    assert.ok(driverOwnership, "Safari driver not started");
    assertSafariDriverAlive(driverOwnership.driver);
    const response = await fetch(`http://127.0.0.1:${driverPort}` + path, { method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(stopping ? 3_000 : benchmark ? 540_000 : functionalDriverTimeoutMs) });
    const { value } = await response.json() as { value: T };
    const failure = value as WebDriverFailure;
    if (!response.ok || failure?.error) throw new Error(`Safari WebDriver ${path}: ${failure?.message ?? response.status}`);
    return value;
  }
  async function safariScript<T>(script: string): Promise<T> {
    const result = await webdriver<SafariScriptReply<T>>(`/session/${session}/execute/async`, "POST", {
      script: `const done=arguments[arguments.length-1]; Promise.resolve().then(async()=>{${script}}).then(value=>done({ok:true,value}),error=>done({ok:false,error:String(error.stack||error)}));`, args: [],
    });
    if (!result.ok) throw new Error(result.error);
    return result.value;
  }
  function teardownBrowser(): Promise<RunnerCleanup> {
    return browserCleanupPromise ??= collectRunnerCleanup([
      { name: "browsersClosed", async run() {
        const owned = browser ?? await launching?.catch(() => undefined);
        // Browser.close kills page workers even when the page/harness is broken.
        if (owned) await owned.close();
        browser = undefined; launching = undefined;
      } },
      { name: "sessionClosed", async run() {
        const owned = session ?? (await openingSession)?.sessionId;
        if (openingSession && !owned) throw new Error("Safari session creation has no confirmed session id; shutdown is unproved");
        if (owned) await webdriver(`/session/${owned}`, "DELETE");
        session = undefined; openingSession = undefined;
      } },
      { name: "driverStopped", timeoutMs: driverOwnership ? 15_000 : undefined, async run() {
        if (driverOwnership) {
          await stopSafariDriver(driverOwnership, driverPort);
          await driver?.exited;
          driver = undefined; driverOwnership = undefined;
        }
      } },
    ]);
  }
  // Installed before any scratch, listener, browser profile, driver or worker.
  function cleanup(): Promise<RunnerCleanup> {
    stopping = true;
    return cleanupPromise ??= (async () => {
      // A pending bundle write or scratch creation must settle before its
      // directory is removed. If it hangs, retain that identified directory.
      const prepared = await collectRunnerCleanup([{ name: "preparationStopped", async run() { await preparing?.catch(() => undefined); } }]);
      const closed = await teardownBrowser();
      return finishRunnerCleanup({ prepared, closed, scratch, scratchCreation,
        async stopListener() { await server?.stop(true); server = undefined; },
        removeScratch: directory => rm(directory, { recursive: true, force: true }),
        restoreEnvironment() {
          if (originalTmpdir === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = originalTmpdir;
        },
      });
    })();
  }
  async function writeReport(report: BrowserGateOutput): Promise<void> {
    if (process.env.ENGINE_INTERRUPTION_OUTPUT) await Bun.write(process.env.ENGINE_INTERRUPTION_OUTPUT, JSON.stringify({ ...report,
      resources: { scratch, safariDriverPort: driverPort || undefined, safariDriverPid: driver?.pid, safariSession: session,
        listenerPort: server?.port, browserConnected: browser?.isConnected(), browserLaunchPending: Boolean(launching && !browser) },
    }, null, 2) + "\n");
  }
  let interruption: Promise<void> | undefined;
  function interrupt(reason: string): void {
    interruption ??= (async () => {
      console.error(reason);
      try {
        const checkEngineCase = async () => {
        let cleaned: RunnerCleanup;
        try { cleaned = await boundedCleanup("interrupted owned resources", cleanup, 45_000); }
        catch (error) { cleaned = { safe: false, errors: [errorText(error)] }; }
        if (state) {
          state.ok = false; state.error = reason;
          state.cleanup = { ...cleaned, safe: false };
          state.unsafeCleanup = "runner interrupted before execution quiescence was proved";
          for (const report of state.reports) if (!report.browserCleanup) { report.ok = false; report.cleanup.safe = false; }
          await writeReport(state);
        }

        };
        await checkEngineCase();
      } finally { process.exit(1); }
    })();
  }
  const onInterrupt = () => interrupt("engine interruption gate received SIGINT");
  const onTerminate = () => interrupt("engine interruption gate received SIGTERM");
  process.once("SIGINT", onInterrupt); process.once("SIGTERM", onTerminate);
  const deadline = setTimeout(() => interrupt("engine interruption gate exceeded its bounded deadline"), names.length * (benchmark ? 550_000 : functionalBrowserTimeoutMs) + 30_000);
  try {
    const result = await runBrowserGate({ names, artifacts, benchmark, pm, engines, onState(report) { state = report; }, writeReport, cleanup,
      onReport(report) { console.log(JSON.stringify(report)); },
      prepare() { return preparing = (async () => {
        for (const name of names) assert.ok(["chromium", "firefox", "webkit", "safari"].includes(name), `unknown browser ${name}`);
        if (names.includes("safari")) assert.equal(process.platform, "darwin", "actual Safari runs on the Mac fleet host");
        assert.ok(!baselineDist || benchmark, "baseline artifacts are used only with --benchmark");
        assert.ok(Number.isInteger(requestedDriverPort) && (requestedDriverPort === 0 || requestedDriverPort > 1023 && requestedDriverPort < 65536), "invalid Safari driver port");
        const inputs = interruptionInputs(engines, pm).map(name => ({ name, path: join(dist, name), route: `/${name}` }))
          .concat(baselineDist ? ["bun.wasm", "quickjs.wasm", "bun-jsc.wasm", "jsc-engine.wasm"].map(name => ({ name, path: resolve(baselineDist, name), route: `/baseline/${name}` })) : []);
        for (const input of inputs) {
          const info = await stat(input.path);
          assert.ok(info.isFile() && info.size > 0, `missing artifact ${input.path}`);
          artifacts.push({ ...input, bytes: info.size, modified: info.mtime.toISOString() });
        }
        assertRunning();
        const scratchRoot = process.env.TMPDIR ?? (process.platform === "linux" ? "/work/tmp" : tmpdir());
        scratch = await (scratchCreation = mkdtemp(join(scratchRoot, "bwi-")));
        assertRunning(); process.env.TMPDIR = scratch;
        console.log(JSON.stringify({ resources: { scratch, artifacts, browsers: names, safariDriverPort: names.includes("safari") ? driverPort : null },
          host: { platform: process.platform, arch: process.arch, logicalCpus: availableParallelism(), loadAverage: loadavg(), bun: Bun.version }, benchmark }));
        // The caller owns a supplied bundle. Only this run's profile/build scratch is removed.
        const out = process.env.ENGINE_INTERRUPTION_BROWSER_BUNDLE ? resolve(process.env.ENGINE_INTERRUPTION_BROWSER_BUNDLE) : join(scratch, "browser");
        if (!process.env.ENGINE_INTERRUPTION_BROWSER_BUNDLE) {
          await buildBrowserEntries([join(import.meta.dir, "engine-interruption-page.ts"), join(import.meta.dir, "engine-interruption-worker.ts"),
            join(root, "web/src/worker.ts"), join(root, "web/src/fs-worker.ts"), join(root, "web/src/notification-worker.ts")], out, { runtimeWorker: true });
          assertRunning();
          await Bun.write(join(out, "index.html"), '<!doctype html><script type="module" src="./engine-interruption-page.js"></script>');
        }
        assertRunning();
        server = Bun.serve({ hostname: "127.0.0.1", port: 0, reusePort: false, async fetch(request) {
          const path = new URL(request.url).pathname;
          const headers = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp", "Cache-Control": "no-store" };
          const artifact = artifacts.find(entry => path === entry.route);
          if (artifact) return new Response(Bun.file(artifact.path), { headers: { ...headers, "Content-Type": "application/wasm" } });
          const file = resolve(out, `.${path === "/" ? "/index.html" : path}`);
          if (!file.startsWith(out + sep) || !await Bun.file(file).exists()) return new Response(null, { status: 404, headers });
          return new Response(Bun.file(file), { headers });
        } });
        const params = new URLSearchParams({ engines: engines.join(",") });
        if (pm) params.set("pm", "1");
        if (benchmark) {
          params.set("benchmark", "1");
          if (baselineDist) params.set("baseline", "1");
        }
        url = `http://127.0.0.1:${server.port}/?${params.toString()}`;
      })(); },
      teardownBrowser,
      async runBrowser(name, report) {
        assertRunning(); browserCleanupPromise = undefined;
        let result: PageResult | undefined, version: string;
        if (name === "safari") {
          const runSafariEngine = async () => {
          driverPort = await allocateSafariDriverPort(requestedDriverPort);
          assertRunning();
          const spawnedAfter = Date.now();
          driver = Bun.spawn(["/usr/bin/safaridriver", "--port", String(driverPort)], { stdout: "ignore", stderr: "inherit" });
          driverOwnership = ownSafariDriver(driver, spawnedAfter, driverPort);
          console.log(JSON.stringify({ resources: { safariDriverPort: driverPort, safariDriverPid: driver.pid } }));
          for (let attempt = 0; ; attempt++) {
            try { await webdriver("/status"); break; }
            catch (error) {
              if (driver.exitCode !== null || driver.signalCode !== null || attempt >= 40) throw error;
              await Bun.sleep(100); assertRunning();
            }
          }
          assertRunning();
          // Follow step9's proven free-port + owned-driver session lifecycle.
          // Strict XPC attribution is useful evidence, not a session gate.
          const diagnostic = await safariDriverOwnershipDiagnostic(driverOwnership, driverPort);
          if (diagnostic) console.log(JSON.stringify({ safariDriverOwnershipDiagnostic: diagnostic }));
          assertRunning();
          const opened = await (openingSession = webdriver<SafariSession>("/session", "POST", { capabilities: { alwaysMatch: { browserName: "safari" } } }));
          session = opened.sessionId; report.version = opened.capabilities.browserVersion;
          assertRunning();
          await webdriver(`/session/${session}/timeouts`, "POST", { script: benchmark ? 530_000 : functionalDriverTimeoutMs, pageLoad: 30_000, implicit: 0 });
          const runSafariPage = async (target: string) => {
            await webdriver(`/session/${session}/url`, "POST", { url: target });
            return safariScript<PageResult>(`const end=Date.now()+${benchmark ? 525_000 : functionalPageTimeoutMs}; while(!globalThis.engineInterruptionResult){if(Date.now()>end)throw Error('engine interruption page timed out');await new Promise(r=>setTimeout(r,25));} return globalThis.engineInterruptionResult;`);
          };
          // Navigating away ends the main page before the busy-guest stops load.
          result = await runPhasePages(url, runSafariPage, assertRunning, main => { report.mainPage = main; });

          return String(opened.capabilities.browserVersion);
          };
          version = await runSafariEngine();
        } else {
          const types = await import("playwright");
          assertRunning();
          launching = types[name as "chromium" | "firefox" | "webkit"].launch({ headless: true,
            downloadsPath: join(scratch!, "downloads"), tracesDir: join(scratch!, "traces") });
          browser = await launching;
          assertRunning(); version = browser.version(); report.version = version;
          const pageErrors: string[] = []; report.pageErrors = pageErrors;
          // Each phase gets its own context, closed before the next starts, so no worker of
          // the main matrix shares a page with the busy-guest stops.
          const runPage = async (target: string) => {
            const context = await browser!.newContext();
            try {
              const page = await context.newPage();
              page.on("pageerror", error => pageErrors.push(error.message));
              await navigateTestPage(page, target);
              try {
                await page.waitForFunction(() => (globalThis as InterruptionPage).engineInterruptionResult, undefined, { timeout: benchmark ? 530_000 : functionalPageTimeoutMs });
              } catch (error) {
                // A page that never publishes its result still names the case it was running.
                let timer: ReturnType<typeof setTimeout> | undefined;
                report.progress = await Promise.race([
                  page.evaluate(() => (globalThis as InterruptionPage).engineInterruptionProgress?.() ?? null, undefined).catch(errorText),
                  new Promise<string>(resolve => { timer = setTimeout(resolve, 5_000, "progress read did not return within 5 s"); }),
                ]);
                clearTimeout(timer);
                throw error;
              }
              return await page.evaluate(() => (globalThis as InterruptionPage).engineInterruptionResult!);
            } finally { await context.close(); }
          };
          result = await runPhasePages(url, runPage, assertRunning, main => { report.mainPage = main; });
          result.pageErrors = pageErrors;
        }
        return { version, ...result };
      },
    });
    console.log(JSON.stringify({ cleanup: result.cleanup, unsafeCleanup: result.unsafeCleanup }));
    if (!result.ok) {
      console.error(result.error ?? result.unsafeCleanup ?? "engine interruption gate failed; see retained browser reports");
      process.exitCode = 1;
    }
    return result.cleanup.safe;
  } finally {
    clearTimeout(deadline);
    process.removeListener("SIGINT", onInterrupt); process.removeListener("SIGTERM", onTerminate);
  }
}
if (import.meta.main) {
  try {
    // A timed-out close may leave native handles alive. The unsafe report is
    // already durable; exit nonzero instead of hanging indefinitely on them.
    if (!await main()) process.exit(1);
  } catch (error) { console.error(errorText(error)); process.exit(1); }
}
