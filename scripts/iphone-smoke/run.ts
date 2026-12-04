import { mkdir, readFile, rename } from "node:fs/promises";
import { orderedAppender } from "../goals-matrix/ordered-append";
import { join } from "node:path";
import { frameworks, type Box, type Framework } from "../goals-matrix/catalog";
import { executeAttempt, type Execution } from "../goals-matrix/execute";
import { cleanupTimeoutMs } from "../goals-matrix/deadlines";
import { playgroundURL } from "../goals-matrix/run";
import { preflight } from "../goals-matrix/preparation";
import { createIphoneTransport } from "../goals-matrix/iphone-transport";
import { withSignals } from "../goals-matrix/lifetime";
import { object } from "../goals-matrix/evidence";
import { profileEngineFiles } from "../goals-matrix/engines";
import { templateProfile, type PlaygroundProfile } from "../../web/src/playground/program-profile";
import { verifyMacAdmission } from "./admission";
import { safariTabJournal } from "./tab-journal";
import { deviceUDID, phaseTimeoutMs, installTimeoutMs, type SmokeOptions } from "./options";
import { StepFailure, completedCase, pendingCase, unsafeToContinue, type SandboxRootOutcome, type SmokeCase, type SmokeReport } from "./model";
import { smokeCases } from "./cases";
import { liveFetch, liveSource, withLiveRoot, type LiveFetch } from "./live";
import { runNativeLiveCase, sandboxCaseURL, type NativeLiveCase } from "./native-live";
import { runIphoneSandboxRoot } from "./sandbox-root";
import { ownedCommand } from "../goals-matrix/lifetime";
import type { NativeCommand } from "../goals-matrix/iphone-cleanup";

type Selection = { box: Box; framework: Framework; profile: PlaygroundProfile };
type Source = NonNullable<SmokeReport["source"]>;
interface SmokeIO {
  /** Reads the live site; local mode never calls it. */
  fetch: LiveFetch;
  qualify(config: SmokeOptions, programs: readonly Selection[], get: LiveFetch): Promise<void>;
  admission: typeof verifyMacAdmission;
  transport(config: SmokeOptions, box: Box, beforeNative: (signal: AbortSignal) => Promise<unknown>): ReturnType<Execution["createTransport"]>;
  verify(config: SmokeOptions, programs: readonly Selection[], source: Source, get: LiveFetch): Promise<void>;
  /** Live mode: one case on the deployed site, driven natively with no observer. */
  liveCase(config: SmokeOptions, item: NativeLiveCase, beforeNative: (signal: AbortSignal) => Promise<unknown>, signal?: AbortSignal): Promise<SmokeCase>;
  /** Local mode: the root sandbox keeps a workspace write across a revisit. */
  persistence(config: SmokeOptions, beforeNative: (signal: AbortSignal) => Promise<unknown>, signal?: AbortSignal): Promise<SandboxRootOutcome>;
}
function select(box: Box): Selection {
  const framework = frameworks.find(item => item.id === box.framework);
  if (!framework) throw new Error(`Missing maintained framework ${box.framework}`);
  return { box, framework, profile: templateProfile(box.engine, framework.template) };
}
function uniquePrograms(selections: readonly Selection[]): Selection[] {
  const seen = new Set<string>();
  return selections.filter(({ box, profile }) => {
    const key = `${box.engine}/${profile}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
async function verifyPrograms(root: string, programs: readonly Selection[]): Promise<void> {
  for (const { box, profile } of programs) await preflight(root, [box.engine], profile);
}
async function readSource(config: SmokeOptions, get: LiveFetch): Promise<Source> {
  if (config.target.mode === "live") return liveSource(config.target.url, get);
  const source = object(JSON.parse(await readFile(config.target.sourceFile, "utf8")));
  if (typeof source.commit !== "string" || !/^[a-f0-9]{40}$/.test(source.commit) || (source.dirty !== undefined && typeof source.dirty !== "boolean")) throw new Error("--source-file requires a recorded 40-character commit and optional boolean dirty flag");
  return { commit: source.commit, dirty: source.dirty ?? null, assets: source.assets ?? { source: config.matrix.assetSource } };
}
const programFiles = (programs: readonly Selection[]): string[] => programs.flatMap(({ box, profile }) => profileEngineFiles(box.engine, profile));
async function qualifyRoot(root: string, programs: readonly Selection[]): Promise<void> {
  for (const name of ["index.html", "engine-builds.json"]) {
    if (!await Bun.file(join(root, name)).exists()) throw new Error(`Prepared smoke root is missing ${name}`);
  }
  for (const name of programFiles(programs)) {
    if (!await Bun.file(join(root, name)).exists() && !await Bun.file(join(root, name + ".gz")).exists()) throw new Error(`Prepared smoke root is missing ${name}`);
  }
  await verifyPrograms(root, programs);
}
/** Live mode runs the same fingerprint preflight on the deployed host page, manifest and engine bytes. */
async function qualify(config: SmokeOptions, programs: readonly Selection[], get: LiveFetch): Promise<void> {
  const { target } = config;
  if (target.mode === "local") return qualifyRoot(target.root, programs);
  await withLiveRoot(target.url, programFiles(programs), get, root => qualifyRoot(root, programs));
}
async function verify(config: SmokeOptions, programs: readonly Selection[], source: Source, get: LiveFetch): Promise<void> {
  const { target } = config;
  if (target.mode === "local") return verifyPrograms(target.root, programs);
  await withLiveRoot(target.url, programFiles(programs), get, root => verifyPrograms(root, programs));
  const current = await liveSource(target.url, get);
  if (current.commit !== source.commit) throw new Error(`Live site changed deployment during smoke: ${source.commit} became ${current.commit}`);
}
/** The playground page the Mac observer serves from a local root. */
const pageBase = "http://127.0.0.1/";
/** The bound agent-device command, admitted by the Mac FIFO before every dispatch and logged. */
function admittedCommand(config: SmokeOptions, name: string, beforeNative: (signal: AbortSignal) => Promise<unknown>): NativeCommand {
  const save = orderedAppender(join(config.matrix.output, "logs", `${name}.native.jsonl`));
  return async (args, timeoutMs, signal) => {
    await beforeNative(AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]));
    const command = [config.agent].concat(args);
    try {
      const output = await ownedCommand(command, signal, timeoutMs);
      void save(JSON.stringify({ command, output, at: new Date().toISOString() }) + "\n");
      return output;
    } catch (error) {
      void save(JSON.stringify({ command, error: String(error), at: new Date().toISOString() }) + "\n");
      throw new Error(`T3 device command failed: ${String(error)}`);
    }
  };
}
const defaultIO: SmokeIO = {
  fetch: liveFetch,
  qualify,
  admission: verifyMacAdmission,
  verify,
  transport: async (config, box, beforeNative) => createIphoneTransport({ control: config.control, agent: config.agent, deviceUDID,
    timeoutMs: phaseTimeoutMs, cleanupTimeoutMs, beforeNative, tabJournal: safariTabJournal(),
    saveNative: orderedAppender(join(config.matrix.output, "logs", `${box.framework}-${box.engine}.native.jsonl`)) }),
  liveCase: (config, item, beforeNative, signal) => runNativeLiveCase(admittedCommand(config, `${item.box.framework}-${item.box.engine}${item.root ? "-root" : ""}`, beforeNative), item,
    { phaseMs: phaseTimeoutMs, installMs: installTimeoutMs, cleanupMs: cleanupTimeoutMs }, signal),
  persistence: (config, beforeNative, signal) => runIphoneSandboxRoot(() => createIphoneTransport({ control: config.control, agent: config.agent, deviceUDID,
    timeoutMs: phaseTimeoutMs, cleanupTimeoutMs, beforeNative, tabJournal: safariTabJournal(),
    saveNative: orderedAppender(join(config.matrix.output, "logs", "sandbox-root.native.jsonl")) }), signal),
};
/**
 * A report turns green only once the run has finished, final verification included, and never
 * when the run was cancelled before the file is in place.
 */
async function save(report: SmokeReport, signal?: AbortSignal): Promise<void> {
  const sandboxOk = report.sandboxRoot?.status === "pass";
  report.status = report.finishedAt !== null && report.failures.length === 0 && sandboxOk && report.cases.every(result => result.status === "pass") ? "green" : "red";
  report.failedPhase = report.cases.flatMap(result => result.failures)[0]?.phase
    ?? (report.sandboxRoot?.status === "fail" ? "sandbox-root" : null)
    ?? report.failures[0]?.phase
    ?? null;
  const temporary = report.reportPath + ".tmp";
  await Bun.write(temporary, JSON.stringify(report, null, 2) + "\n");
  if (report.status === "green" && signal?.aborted) {
    report.failures.push({ phase: "interruption", error: String(signal.reason) });
    return save(report, signal);
  }
  await rename(temporary, report.reportPath);
}
export async function runSmoke(config: SmokeOptions, overrides: Partial<SmokeIO> = {}, signal?: AbortSignal): Promise<SmokeReport> {
  const io = { ...defaultIO, ...overrides };
  await mkdir(config.matrix.output);
  await mkdir(join(config.matrix.output, "logs"));
  const report: SmokeReport = { schema: 1, kind: "manual-iphone-smoke", revision: null, source: null, status: "red", failedPhase: null,
    reportPath: join(config.matrix.output, "result.json"), createdAt: new Date().toISOString(), finishedAt: null,
    cases: smokeCases.map(box => pendingCase(box, null)), failures: [],
    resources: { owned: ["case Safari tabs and guest foreground processes"], external: config.target.mode === "live" ? [`deployed site ${config.target.url}`, "Mac FIFO admission", "T3 device session and retained simulator"] : ["prepared root", "Mac FIFO wrapper and observer server", "control port forward", "T3 device session and retained simulator"] } };
  await save(report);
  try {
    const source = report.source = await readSource(config, io.fetch);
    report.revision = source.commit;
    report.cases = smokeCases.map(box => pendingCase(box, source));
    const selections = smokeCases.map(select);
    const programs = uniquePrograms(selections);
    await io.qualify(config, programs, io.fetch);
    const ticket = await io.admission(config.thread, undefined, signal).catch(error => {
      throw new StepFailure("mac-admission", error instanceof Error ? error.message : String(error));
    });
    await cases(config, report, io, ticket, selections, signal);
    signal?.throwIfAborted();
    if (report.cases.every(result => result.status === "pass")) {
      report.sandboxRoot = config.target.mode === "live"
        ? await sandboxRoot(config, config.target.url, io, ticket, signal)
        : await io.persistence(config, nativeSignal => io.admission(config.thread, ticket, nativeSignal), signal);
      await save(report);
    }
    signal?.throwIfAborted();
    await io.verify(config, programs, source, io.fetch);
    signal?.throwIfAborted();
  } catch (error) {
    const phase = signal?.aborted ? "interruption" : error instanceof StepFailure ? error.phase : "prerequisite";
    report.failures.push({ phase, error: String(error) });
    report.cases = report.cases.map(result => result.status === "pending" ? blocked(result, String(error), phase === "interruption" ? "prerequisite" : phase) : result);
  } finally {
    // A cancellation that lands after the last step still keeps the final report red.
    if (signal?.aborted && !report.failures.some(failure => failure.phase === "interruption")) report.failures.push({ phase: "interruption", error: String(signal.reason) });
    report.finishedAt = new Date().toISOString();
    await save(report, signal);
  }
  return report;
}
/** Live mode: the site root as a visitor opens it, the default template on the default engine. */
async function sandboxRoot(config: SmokeOptions, site: string, io: SmokeIO, ticket: string, signal?: AbortSignal): Promise<SandboxRootOutcome> {
  const framework = frameworks.find(item => item.id === "vite-react")!;
  const result = await io.liveCase(config, { box: { framework: "vite-react", browser: "iphone-safari", engine: "browser" }, framework, url: site, root: true },
    nativeSignal => io.admission(config.thread, ticket, nativeSignal), signal);
  const failure = result.failures[0];
  const durationMs = result.phases.reduce((total, phase) => total + phase.durationMs, 0);
  return failure ? { url: site, status: "fail", error: `${failure.phase}: ${failure.error}` } : { url: site, status: "pass", initialMs: durationMs };
}
async function cases(config: SmokeOptions, report: SmokeReport, io: SmokeIO, ticket: string, selections: readonly Selection[], signal?: AbortSignal): Promise<void> {
  let stopped: string | undefined;
  for (const [index, selection] of selections.entries()) {
    const { box } = selection;
    const pending = pendingCase(box, report.source);
    if (signal?.aborted) stopped = String(signal.reason);
    const result = stopped ? blocked(pending, stopped) : await runCase(config, selection, report.source, io, ticket, signal);
    report.cases[index] = result;
    stopped ??= unsafeToContinue(result);
    if (result.status === "blocked") stopped ??= result.failures[0]?.error;
    await save(report);
  }
}
function blocked(result: SmokeCase, error: string, phase = "prerequisite"): SmokeCase {
  return { ...result, status: "blocked", failures: [{ phase, error }] };
}
async function runCase(config: SmokeOptions, selection: Selection, source: SmokeCase["source"], io: SmokeIO, ticket: string, signal?: AbortSignal): Promise<SmokeCase> {
  const { box, framework, profile } = selection;
  try { await io.admission(config.thread, ticket, signal); }
  catch (error) { return blocked(pendingCase(box, source), String(error), "mac-admission"); }
  if (config.target.mode === "live") {
    const result = await io.liveCase(config, { box, framework, url: sandboxCaseURL(config.target.url, framework, box.engine) }, nativeSignal => io.admission(config.thread, ticket, nativeSignal), signal);
    return { ...result, source };
  }
  const attempt = await executeAttempt({ box, framework, profile, url: playgroundURL(pageBase, framework, box.engine, profile),
    timeoutMs: phaseTimeoutMs, installTimeoutMs, signal, clearPersistentWorkspace: true,
    createTransport: () => io.transport(config, box, nativeSignal => io.admission(config.thread, ticket, nativeSignal)),
    saveLog: text => Bun.write(join(config.matrix.output, "logs", `${box.framework}-${box.engine}.log`), text).then(() => {}),
  }, "click");
  return completedCase(box, source, attempt);
}
export async function smoke(config: SmokeOptions): Promise<SmokeReport> {
  return withSignals(signal => runSmoke(config, {}, signal));
}
