import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Runtime } from "waffle";
import { options, initialReport, playgroundURL, type Options } from "./run";
import { frameworks } from "./catalog";
import { createIphoneTransport } from "./iphone-transport";
import { command, ready, start, stopServer, terminal } from "./playground";
import { bounded } from "./bounded";
import { withSignals } from "./lifetime";
import { armMemoryCollector, hasChildCoverage, failedChildCoverage, sanitizeChild, type ChildObservation } from "./iphone-memory-collector";
import type { Transport } from "./transport";
import { object } from "./evidence";

declare const playground: { fs: Runtime["filesystem"] };
interface Phase { phase: string; status: "pass" | "fail"; timeoutMs: number; durationMs: number; error?: string }

async function attempt(operation: () => Promise<unknown>, timeoutMs: number, errors: string[]): Promise<void> {
  try { await bounded(operation, timeoutMs); }
  catch (error) { errors.push(summary(error)); }
}

async function cleanupObservation(transport: Transport, armed: boolean, capture: (() => Promise<void>) | null, result: Record<string, unknown>, errors: string[]): Promise<void> {
  const started = performance.now();
  if (capture) await attempt(capture, 4000, errors);
  if (armed) await attempt(() => transport.evaluate("globalThis.__smMemoryCollector.stop()"), 2000, errors);
  await attempt(async () => {
    const text = await terminal(transport);
    result.terminalSignature = /bun-wasm: SpiderMonkey fatal error:[^\n]*/.exec(text)?.[0] ?? null;
  }, 2000, errors);
  result.normalCleanupStartedAt = new Date().toISOString();
  await attempt(() => stopServer(transport, 4000, 5173), 4000, errors);
  if (!transport.cleanup) throw new Error("Maintained native cleanup is missing");
  await transport.cleanup(Math.min(10_000, Math.max(1, 20_000 - Math.ceil(performance.now() - started))));
}

function summary(error: unknown): string {
  const text = String(error);
  if (text.includes("T3 device command failed")) return "T3 bound device command failed; see private native evidence";
  return /bun-wasm: SpiderMonkey fatal error:[^\n]*/.exec(text)?.[0] ?? text.slice(0, 600);
}

async function packageIdentity() {
  const paths = ["package.json", "bun.lock", "bun.lockb", "package-lock.json", "yarn.lock", "pnpm-lock.yaml",
    "node_modules/@tanstack/react-start/package.json", "node_modules/esbuild/package.json",
    "node_modules/esbuild-wasm/package.json", "node_modules/@babel/generator/package.json"];
  const result = [];
  for (const path of paths) {
    const bytes = await playground.fs.readFile("/home/user/" + path);
    if (!bytes) { result.push({ path, available: false }); continue; }
    const digest = await crypto.subtle.digest("SHA-256", Uint8Array.from(bytes));
    const sha256 = Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, "0")).join("");
    let version: unknown = null;
    if (path.endsWith("package.json")) version = JSON.parse(new TextDecoder().decode(bytes)).version ?? null;
    result.push({ path, available: true, bytes: bytes.length, sha256, version });
  }
  return result;
}

export function validateMemoryObservationOptions(config: Options): void {
  if (config.timeoutMs !== 90_000 || Object.values(config.installTimeouts).some(value => value !== 90_000)
    || config.profile !== "split" || config.retryFailures || config.resume) throw new Error("Diagnostic requires unchanged split defaults and 90000 ms bounds");
  if (config.frameworks.join() !== "tanstack-start" || config.engines.join() !== "spidermonkey" || config.browsers.join() !== "iphone-safari") throw new Error("Diagnostic permits only TanStack Start, SpiderMonkey, iPhone Safari");
  if (!config.iphoneControlUrl || !config.iphoneAgentCommand || config.deviceUDID !== "99A393DC-CDEC-4B17-A138-3202D9817838") throw new Error("Missing exact visible iPhone configuration");
}

export async function observe(config: Options, signal: AbortSignal): Promise<void> {
  validateMemoryObservationOptions(config);
  const identity = await initialReport(config);
  if (identity.source.dirty) throw new Error("Diagnostic source is not committed and clean");
  const { iphoneControlUrl, iphoneAgentCommand, deviceUDID } = config;
  if (!iphoneControlUrl || !iphoneAgentCommand || !deviceUDID) throw new Error("Missing native configuration");
  const framework = frameworks.find(value => value.id === "tanstack-start");
  if (!framework) throw new Error("Missing maintained TanStack catalog entry");
  const output = config.output;
  const save = (name: string, value: unknown) => writeFile(join(output, name), JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  const phases: Phase[] = [];
  const result: Record<string, unknown> = { kind: "diagnostic-only", canonicalCredit: false, source: identity.source, phases, productAttempts: 0 };
  const transport = await createIphoneTransport({ control: iphoneControlUrl, agent: iphoneAgentCommand, deviceUDID, timeoutMs: 90_000,
    saveNative: text => appendFile(join(output, "native.private.jsonl"), text) });
  let armed = false;
  let devAttempted = false;
  async function phase(name: string, timeoutMs: number, operation: () => Promise<void>): Promise<boolean> {
    const started = performance.now();
    try { await bounded(operation, timeoutMs, signal); phases.push({ phase: name, status: "pass", timeoutMs, durationMs: Math.round(performance.now() - started) }); return true; }
    catch (error) { phases.push({ phase: name, status: "fail", timeoutMs, durationMs: Math.round(performance.now() - started), error: summary(error) }); return false; }
  }
  const collect = () => transport.evaluate<ChildObservation[]>("globalThis.__smMemoryCollector.read()");
  async function persistChildren(): Promise<void> {
    const rows = (await collect()).filter(row => row.process.stage === "dev");
    const failed = rows.filter(row => row.terminal?.terminal && row.process.exit !== null && row.process.exit.code !== 0);
    const recorded = rows.filter(row => {
      const snapshot = row.terminal ?? row.live;
      return snapshot?.allocatorFailure || snapshot?.frozenAllocatorFailure || snapshot?.failedAllocation;
    });
    const allocationFailed = failed.filter(row => recorded.includes(row));
    const coverage = recorded.map(row => ({ pid: row.process.pid, missing: failedChildCoverage(row) }));
    await save("raw-numeric-child-snapshots.json", { capturedAt: new Date().toISOString(), refresh: false,
      children: rows.map(sanitizeChild), failedChildPids: failed.map(row => row.process.pid),
      allocationFailedChildCount: allocationFailed.length, coverage,
      ambiguous: allocationFailed.length !== 1 || coverage.some(row => row.missing.length > 0),
      missing: allocationFailed.length ? [] : ["No terminal failed child with a recorded allocator failure was observed"] });
    result.snapshotPersistedAt = new Date().toISOString();
    result.allocatorFailedChildCount = allocationFailed.length;
  }
  try {
    const startup = await phase("startup-and-positive-control", 90_000, async () => {
      await transport.navigate(playgroundURL(new URL(iphoneControlUrl).origin, framework, "spidermonkey"));
      await ready(transport, "spidermonkey", 90_000);
      await transport.evaluate(`(${armMemoryCollector.toString()})()`); armed = true;
      await transport.evaluate("playground.fs.writeFile('/tmp/__sm_memory_positive.ts',new TextEncoder().encode('console.log(\"observer-positive\"); await new Promise(resolve => setTimeout(resolve,2500));'))");
      await command(transport, "bun run /tmp/__sm_memory_positive.ts", 90_000);
      const rows = await collect();
      const covered = rows.filter(hasChildCoverage);
      await save("positive-control.json", { coverage: covered.length === 1, refresh: false, processes: rows.map(sanitizeChild) });
      if (covered.length !== 1) throw new Error("Observer did not prove live and terminal numeric coverage for the actual positive SM child; dev was not armed");
      result.collectorCoverage = "actual-live-and-terminal-SM-child";
    });
    if (!startup) { result.status = "setup failed; no expensive phase"; return; }
    const installed = await phase("install", 90_000, async () => {
      await transport.evaluate("globalThis.__smMemoryCollector.stage='install'");
      await command(transport, "bun install", 90_000);
      result.packages = await transport.evaluate(`(${packageIdentity.toString()})()`);
      result.dependencyIdentity = "Freshly recreated dependency bytes; not the retained campaign input. Selected manifest and available lock hashes are recorded; full old dependency-tree identity is unavailable.";
    });
    if (!installed) { result.status = "install failed; dev not attempted"; return; }
    await transport.evaluate("globalThis.__smMemoryCollector.stage='dev'");
    devAttempted = true; result.productAttempts = 1;
    const dev = await phase("dev", 90_000, async () => {
      await start(transport, framework.rootPreview?.dev.replaceAll("{port}", "5173") ?? "bun run dev", 90_000, 5173);
    });
    result.status = dev ? "non-reproduction: dev succeeded; no further lifecycle phase" : "dev failed; allocation observation only";
  } finally {
    const cleanupStarted = performance.now();
    const errors: string[] = [];
    try {
      await bounded(() => cleanupObservation(transport, armed, devAttempted ? persistChildren : null, result, errors), 20_000);
      phases.push({ phase: "cleanup", status: "pass", timeoutMs: 20_000, durationMs: Math.round(performance.now() - cleanupStarted) });
    } catch (error) {
      phases.push({ phase: "cleanup", status: "fail", timeoutMs: 20_000, durationMs: Math.round(performance.now() - cleanupStarted), error: summary(error) });
    }
    result.finishedAt = new Date().toISOString();
    result.evidenceErrors = errors;
    result.browser = transport.capabilities;
    await save("RESULT.json", result);
    console.log(JSON.stringify({ status: result.status, allocatorFailedChildCount: result.allocatorFailedChildCount, phases }));
  }
}

if (import.meta.main) {
  const preflight = process.argv.includes("--preflight");
  const config = options(process.argv.slice(2).filter(arg => arg !== "--preflight"));
  validateMemoryObservationOptions(config);
  const report = await initialReport(config);
  if (report.source.dirty) throw new Error("Diagnostic source must be committed and clean");
  if (preflight) console.log(JSON.stringify({ source: report.source, deadlineMs: config.timeoutMs, bounds: "install/dev 90000; cleanup 20000" }));
  else {
    await withSignals(signal => observe(config, signal));
    const result = object(JSON.parse(await readFile(join(config.output, "RESULT.json"), "utf8")));
    const cleanupFailed = Array.isArray(result.phases) && result.phases.some((row: unknown) => {
      const value = object(row); return value.phase === "cleanup" && value.status === "fail";
    });
    if (result.productAttempts !== 1 || cleanupFailed || Array.isArray(result.evidenceErrors) && result.evidenceErrors.length) process.exitCode = 1;
  }
}
