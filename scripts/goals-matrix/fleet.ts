import { cp, mkdtemp, mkdir, readFile, readdir, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { run, options, unavailableReport, type Options } from "./run";
import { sameDeadlines } from "./deadlines";
import { saveReport } from "./report";
import { validateReport, type Report } from "./model";
import { buildAngularDiagnosticSource } from "./angular-diagnostic";
import { buildNextBuildReaderSource } from "./next-build-observer";
import { CommandExitError, ownedCommand, withSignals } from "./lifetime";
import { quote, admission, nativeQueueScript } from "./mac-queue";
import { settlementFile } from "./safari-causal-capture";
import { exitSettlementFile } from "./safari-exit-capture";
import { thrownText } from "../thrown-text.ts";
class NativeUnavailable extends Error {}
async function discoverMac(signal: AbortSignal): Promise<string> {
  try {
    const home = (await ownedCommand(["mesh", "ssh", "mac", "--", "sh", "-lc", "printf '%s' \"$HOME\""], signal)).trim();
    if (!home.startsWith("/Users/") || /[\r\n]/.test(home)) throw new Error("Unexpected Mac home from discovery");
    await ownedCommand(["mesh", "ssh", "mac", "--", "zsh", "-lc", "python3 ~/.agents/skills/machine-fleet/scripts/availability.py check --owner-only"], signal, 15_000);
    return home;
  } catch (error) { signal.throwIfAborted(); throw new NativeUnavailable(String(error)); }
}
export function combine(first: Report, second: Report): Report {
  validateReport(first); validateReport(second);
  if (JSON.stringify(first.source) !== JSON.stringify(second.source)) throw new Error("Shard sources and assets differ");
  if (!sameDeadlines(first.deadlines, second.deadlines)) throw new Error("Shard deadline policies differ");
  const cells = first.cells.map((cell, index) => {
    const other = second.cells[index];
    if (!other || other.framework !== cell.framework || other.browser !== cell.browser || other.engine !== cell.engine) throw new Error("Shard ordering differs");
    if (other.status === "pending") return cell;
    if (cell.attempts.length && other.attempts.length) {
      const firstPrefix = JSON.stringify(cell.attempts) === JSON.stringify(other.attempts.slice(0, cell.attempts.length));
      const secondPrefix = JSON.stringify(other.attempts) === JSON.stringify(cell.attempts.slice(0, other.attempts.length));
      if (firstPrefix) return other;
      if (secondPrefix) return cell;
      throw new Error("Overlapping attempted shard boxes");
    }
    return other.attempts.length || cell.status === "pending" ? other : cell;
  });
  return { ...first, cells, resources: (first.resources ?? []).concat(second.resources ?? []) };
}
async function bundle(destination: string, source: Report["source"]): Promise<void> {
  await mkdir(join(destination, "web"), { recursive: true });
  const diagnostic = await buildAngularDiagnosticSource();
  const nextBuildReader = await buildNextBuildReaderSource();
  const runner = await Bun.build({ entrypoints: [resolve(import.meta.dir, "run.ts")], outdir: destination, target: "bun", format: "esm", naming: "run.js", external: ["playwright"], define: { __GOALS_ANGULAR_DIAGNOSTIC__: JSON.stringify(diagnostic), __GOALS_NEXT_BUILD_READER__: JSON.stringify(nextBuildReader) } });
  const server = await Bun.build({ entrypoints: [resolve("web/serve.ts")], outdir: join(destination, "web"), target: "bun", format: "esm", naming: "serve.ts" });
  if (!runner.success || !server.success) throw new AggregateError(runner.logs.concat(server.logs), "Fleet runner bundle failed");
  await writeFile(join(destination, "source.json"), JSON.stringify(source));
  await writeFile(join(destination, "package.json"), JSON.stringify({ private: true, type: "module", dependencies: { playwright: "1.64.1" } }));
}
async function verifyRemoteStopped(remote: string, waitForQueueExit: boolean, capture = false): Promise<boolean> {
  const acknowledgement = waitForQueueExit ? "while [ ! -s queue-exit ]; do sleep 0.1; done; " : "";
  const script = `set -eu; cd ${quote(remote)}; ${acknowledgement}code=$(cat queue-exit); case "$code" in ''|*[!0-9]*) exit 75;; esac; "$HOME/.bun/bin/bun" "$HOME/.agents/skills/machine-fleet/scripts/mac-queue.ts" status`;
  const status: unknown = JSON.parse(await ownedCommand(["mesh", "ssh", "mac", "--", "sh", "-lc", script], undefined, 20_000));
  if (!status || typeof status !== "object" || !("holder" in status) || !("waiting" in status) || !Array.isArray(status.waiting)) throw new Error("Remote queue shutdown is unproved; retaining staging");
  const tickets: unknown[] = (status.holder === null ? [] : [status.holder]).concat(status.waiting);
  for (const ticket of tickets) {
    if (!ticket || typeof ticket !== "object" || !("task" in ticket) || typeof ticket.task !== "string" || ticket.task === `bun-wasm goals ${remote}`) throw new Error("Remote queue shutdown is unproved; retaining staging");
  }
  return verifyNativeStopped(remote, capture);
}
async function verifyNativeStopped(remote: string, capture: boolean): Promise<boolean> {
  const settlement = `report/logs/${settlementFile}`;
  const exitSettlement = `report/logs/${exitSettlementFile}`;
  const script = `set -eu; cd ${quote(remote)}; started=false; if [ -e queue-workload-started ]; then started=true; fi; cleanup=null; if [ -e report/native-cleanup.json ]; then cleanup=$(cat report/native-cleanup.json); fi; capture=null; if [ -e ${settlement} ]; then capture=$(cat ${settlement}); fi; nativeExit=null; if [ -e ${exitSettlement} ]; then nativeExit=$(cat ${exitSettlement}); fi; printf '{"workloadStarted":%s,"cleanup":%s,"capture":%s,"nativeExit":%s}\n' "$started" "$cleanup" "$capture" "$nativeExit"`;
  const proof: unknown = JSON.parse(await ownedCommand(["mesh", "ssh", "mac", "--", "sh", "-lc", script], undefined, 20_000));
  if (!proof || typeof proof !== "object" || !("workloadStarted" in proof) || typeof proof.workloadStarted !== "boolean" || !("cleanup" in proof) || !("capture" in proof)) throw new Error("Remote native shutdown is unproved; retaining staging");
  if (capture) { requireCaptureSettled(proof.capture); requireExitCaptureSettled("nativeExit" in proof ? proof.nativeExit : undefined); }
  if (proof.cleanup === null && !proof.workloadStarted) return false;
  const cleanup = proof.cleanup;
  if (!cleanup || typeof cleanup !== "object" || !("driverExited" in cleanup) || cleanup.driverExited !== true
    || !("safariExited" in cleanup) || cleanup.safariExited !== true || !("admissionOwner" in cleanup) || cleanup.admissionOwner !== "installed-mac-queue") throw new Error("Remote native shutdown is unproved; retaining staging");
  return true;
}
/** No receipt means the capture never opened, so it created no children. An open or unproved one is not settled. */
export function requireCaptureSettled(receipt: unknown): void {
  if (receipt === null) return;
  if (!receipt || typeof receipt !== "object" || !("state" in receipt) || receipt.state !== "settled" || !("childrenJoined" in receipt) || receipt.childrenJoined !== true
    || !("writersClosed" in receipt) || receipt.writersClosed !== true) throw new Error("Safari causal capture settlement is unproved; retaining staging");
}
export function requireExitCaptureSettled(receipt: unknown): void {
  if (receipt === null) return;
  if (!receipt || typeof receipt !== "object" || !("state" in receipt) || receipt.state !== "settled"
    || !("childrenJoined" in receipt) || receipt.childrenJoined !== true || !("cleanupCompleted" in receipt) || receipt.cleanupCompleted !== true
    || !("writersJoined" in receipt) || receipt.writersJoined !== true || !("writersClosed" in receipt) || receipt.writersClosed !== true
    || !("adapterClosed" in receipt) || receipt.adapterClosed !== true
    || !("descriptor" in receipt) || receipt.descriptor !== "closed" && receipt.descriptor !== "not-opened") throw new Error("Safari native exit capture settlement is unproved; retaining staging");
}
export async function removeStaging(remote: string, started: boolean, config: Options, waitForQueueExit = false): Promise<void> {
  if (started) await verifyRemoteStopped(remote, waitForQueueExit, config.safariCausalCapture);
  await removeSettledStaging(remote, config);
}
async function removeSettledStaging(remote: string, config: Options): Promise<void> {
  await ownedCommand(["mesh", "ssh", "mac", "--", "sh", "-lc", stagingRemovalScript(remote)]);
  await ownedCommand(["mesh", "ssh", "mac", "--", "test", "!", "-e", remote]);
  await writeFile(join(config.output, "fleet-cleanup.json"), JSON.stringify({ remote, stagingRemoved: true, consumersStopped: true, at: new Date().toISOString() }, null, 2));
}
function stagingRemovalScript(directory: string): string {
  const path = quote(directory);
  return `set -eu; if [ -d ${path} ] && [ ! -L ${path} ]; then find ${path} -type d -exec chmod u+w {} +; fi; rm -rf -- ${path}; test ! -e ${path}`;
}
export async function cleanupLocalStaging(scratch: string, output: string, failure?: unknown): Promise<void> {
  const receipt = join(output, `fleet-local-cleanup-${createHash("sha256").update(resolve(scratch)).digest("hex")}.json`);
  try {
    await ownedCommand(["sh", "-lc", stagingRemovalScript(scratch)], undefined, 30_000);
    await writeFile(receipt, JSON.stringify({ scratch, stagingRemoved: true, at: new Date().toISOString() }, null, 2));
  } catch (error) {
    await writeFile(receipt, JSON.stringify({ scratch, stagingRemoved: false, error: String(error), removalCondition: "Remove only this task-owned local staging directory after its controller has settled" }, null, 2));
    if (failure !== undefined) throw new AggregateError([failure, error], `${thrownText(failure)}; local cleanup: ${thrownText(error)}`);
    throw error;
  }
}
export function nativeRunnerArgs(config: Options, remote: string): string[] {
  const installs = Object.entries(config.installTimeouts).map(([framework, timeout]) => `${framework}:${timeout}`).join(",");
  const queue = admission(config);
  return [`--mac-lane=${queue.lane}`, `--mac-thread=${queue.thread}`, `--mac-expected-seconds=${queue.expectedSeconds}`, `--mac-wait-seconds=${queue.waitSeconds}`, `--mac-timeout-seconds=${queue.timeoutSeconds}`, `--root=${remote}/dist`, `--output=${remote}/report`, `--browsers=${config.browsers.join(",")}`, `--engines=${config.engines.join(",")}`, `--frameworks=${config.frameworks.join(",")}`, `--asset-source=${config.assetSource}`, `--source-file=${remote}/source.json`].concat(config.profile === undefined ? [] : [`--profile=${config.profile}`], config.nextBuildObservation ? ["--next-build-observation"] : [], config.timeoutMs === undefined ? [] : [`--timeout-ms=${config.timeoutMs}`], installs ? [`--install-timeout-ms=${installs}`] : [], config.buildTimeoutMs === undefined ? [] : [`--build-timeout-ms=${config.buildTimeoutMs}`], config.deviceUDID ? [`--device-udid=${config.deviceUDID}`] : [], config.resume ? ["--resume"] : [], config.retryFailures ? ["--retry-failures"] : [], config.safariOwnership ? ["--safari-ownership"] : [], config.safariCausalCapture ? ["--safari-causal-capture"] : []);
}
async function mac(config: Options, source: Report["source"], local: string, signal: AbortSignal): Promise<Report> {
  admission(config);
  const home = await discoverMac(signal);
  const call = (args: string[]) => ownedCommand(args, signal);
  const remote = `${home}/tmp/bun-wasm-goals-${crypto.randomUUID()}`;
  let started = false;
  let failure: unknown;
  try {
    await call(["mesh", "ssh", "mac", "--", "mkdir", remote]);
    await bundle(local, source);
    await cp(config.root, join(local, "dist"), { recursive: true });
    if (config.resume) {
      await mkdir(join(local, "report"), { recursive: true });
      await cp(join(config.output, "TABLE.json"), join(local, "report/TABLE.json"));
    }
    for (const name of await readdir(local)) await call(["mesh", "cp", "-r", join(local, name), `mac:${remote}/${name}`]);
    const args = nativeRunnerArgs(config, remote);
    const script = nativeQueueScript(config, remote, home, args);
    signal.throwIfAborted(); started = true;
    await ownedCommand(["mesh", "ssh", "mac", "--", "zsh", "-lc", script], signal, 86_400_000, true, [0, 1]);
    await call(["mesh", "cp", "-r", `mac:${remote}/report`, local + "/collected"]);
    return await collectNativeReport(join(local, "collected"), config.output);
  } catch (error) { failure = error; throw error; }
  finally { await cleanupStaging(remote, started, config, failure); }
}
export async function collectNativeReport(collected: string, output: string): Promise<Report> {
  const report: unknown = JSON.parse(await readFile(join(collected, "TABLE.json"), "utf8"));
  validateReport(report);
  try { await cp(join(collected, "logs"), join(output, "logs"), { recursive: true }); }
  catch (error) {
    const noAttempts = report.cells.every(cell => cell.attempts.length === 0);
    if (!(noAttempts && error instanceof Error && "code" in error && error.code === "ENOENT" && "path" in error && error.path === join(collected, "logs"))) throw error;
  }
  await cp(join(collected, "native-cleanup.json"), join(output, "native-cleanup.json"));
  const local = await existingReport(output);
  await saveReport(output, local ? combine(local, report) : report);
  return report;
}
async function collectFailedOwnership(remote: string, output: string): Promise<void> {
  const scratch = await mkdtemp(join(tmpdir(), "bun-wasm-ownership-"));
  let failure: unknown;
  try {
    await ownedCommand(["mesh", "cp", "-r", `mac:${remote}/report/logs`, join(scratch, "logs")], undefined, 30_000);
    await cp(join(scratch, "logs"), join(output, "logs"), { recursive: true });
  } catch (error) { failure = error; throw error; }
  finally { await cleanupLocalStaging(scratch, output, failure); }
}
async function collectFailedReport(remote: string, output: string): Promise<void> {
  const scratch = await mkdtemp(join(tmpdir(), "bun-wasm-report-salvage-"));
  let failure: unknown;
  try {
    const collected = join(scratch, "report");
    await ownedCommand(["mesh", "cp", "-r", `mac:${remote}/report`, collected], undefined, 30_000);
    await collectNativeReport(collected, output);
  } catch (error) { failure = error; throw error; }
  finally { await cleanupLocalStaging(scratch, output, failure); }
}
async function existingReport(output: string): Promise<Report | undefined> {
  let text: string;
  try { text = await readFile(join(output, "TABLE.json"), "utf8"); }
  catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
  const report: unknown = JSON.parse(text);
  validateReport(report);
  return report;
}
async function cleanupWitnessStaging(remote: string, config: Options): Promise<void> {
  let workloadStarted: boolean;
  try { workloadStarted = await verifyRemoteStopped(remote, true, config.safariCausalCapture); }
  catch (settlementError) {
    try { await collectFailedOwnership(remote, config.output); }
    catch (collectionError) { throw new AggregateError([settlementError, collectionError], `${String(settlementError)}; snapshot: ${String(collectionError)}`); }
    throw settlementError;
  }
  if (workloadStarted) await collectFailedReport(remote, config.output);
  await removeSettledStaging(remote, config);
}
export async function cleanupStaging(remote: string, started: boolean, config: Options, failure: unknown): Promise<void> {
  try {
    if (started && failure !== undefined && config.safariOwnership) return await cleanupWitnessStaging(remote, config);
    await removeStaging(remote, started, config, failure !== undefined);
  }
  catch (error) {
    await writeFile(join(config.output, "fleet-cleanup.json"), JSON.stringify({ remote, stagingRemoved: false, error: String(error), removalCondition: "Verify the installed queue has settled and its supervised consumers have stopped before removing this staging directory" }, null, 2));
    if (failure !== undefined) throw new AggregateError([failure, error], `${thrownText(failure)}; cleanup: ${thrownText(error)}`);
    throw error;
  }
}
async function runFleet(config: Options, signal: AbortSignal): Promise<Report> {
  const localBrowsers = config.browsers.filter(browser => browser === "chrome" || browser === "firefox");
  const nativeBrowsers = config.browsers.filter(browser => browser === "safari" || browser === "iphone-safari");
  const local = await run({ ...config, signal, browsers: localBrowsers });
  signal.throwIfAborted();
  if (!nativeBrowsers.length) return local;
  const nativeConfig = { ...config, browsers: nativeBrowsers };
  if (nativeBrowsers.includes("iphone-safari") && !config.deviceUDID) {
    const unavailable = await unavailableReport({ ...nativeConfig, browsers: ["iphone-safari"] }, "No claimed iPhone simulator; use T3 device_open and pass --device-udid", local);
    local.cells = combine(local, unavailable).cells;
    nativeConfig.browsers = nativeBrowsers.filter(browser => browser !== "iphone-safari");
    if (!nativeConfig.browsers.length) return local;
  }
  const scratch = await mkdtemp(join(tmpdir(), "bun-wasm-goals-fleet-"));
  let failure: unknown;
  try {
    const native = await mac(nativeConfig, local.source, scratch, signal);
    return combine(local, native);
  } catch (error) {
    if (error instanceof NativeUnavailable) return unavailableReport(nativeConfig, error, local);
    failure = error;
    throw error;
  } finally { await cleanupLocalStaging(scratch, config.output, failure); }
}
export async function fleet(config: Options): Promise<Report> { return withSignals(signal => lockedFleet(config, signal), config.signal); }
async function lockedFleet(config: Options, signal: AbortSignal): Promise<Report> {
  await mkdir(config.output, { recursive: true });
  const lock = join(config.output, ".goals-fleet-lock");
  await mkdir(lock);
  try {
    signal.throwIfAborted();
    const report = await runFleet(config, signal);
    report.command = "source env.sh && bun scripts/goals-matrix/fleet.ts " + process.argv.slice(2).map(quote).join(" ");
    await saveReport(config.output, report);
    return report;
  } finally { await rmdir(lock); }
}
if (import.meta.main) {
  try {
    const report = await fleet(options(process.argv.slice(2)));
    process.exitCode = report.cells.some(cell => cell.status === "fail") ? 1 : 0;
  } catch (error) {
    if (!(error instanceof CommandExitError)) throw error;
    console.error(error.message); process.exitCode = error.code;
  }
}
