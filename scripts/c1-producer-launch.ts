import { execFileSync } from "node:child_process";
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { C1_COPIES, C1_POLICY, assertIdentity, fail, git, inside, parseC1PreflightConfig, record, sha256, sourceIdentity, stagedSelection, stagedTreeIdentity, validateBunPatchSeries, validateC1Preflight,
  type C1Policy, type C1PreflightConfig, type C1PreflightResult, type SourceIdentity } from "./c1-producer-preflight.ts";
import inventory from "./c1-producer-inputs.json";
import { inputCommand } from "./c1-producer-process.ts";
import { preparedController } from "./c1-producer-controller.ts";
import { preparedEnvironment } from "./c1-producer-environment.ts";
import { proveSourcedEntry, type SourcedEntryProof } from "./c1-producer-entry.ts";

export type PreclaimMode = "check" | "dry-run" | "launch";
/** The one producer unit the launcher may start. Units 4 and 5 are exhausted. */
export const C1_UNIT = "6";
const EXHAUSTED_UNITS = ["4", "5"];
const controlRoot = resolve(import.meta.dir, "..");
const entry = join(import.meta.dir, "c1-producer-launch.ts");

function destination(config: C1PreflightConfig, name: string, path: string, productRoot: string): string {
  return join(inventory.privateCopies.includes(name) ? config.privateRoot : productRoot, path);
}
async function copyInput(name: string, source: string, target: string, created: string[], signal: AbortSignal): Promise<void> {
  if (lstatSync(target, { throwIfNoEntry: false })) fail(`copy destination exists: ${target}`);
  mkdirSync(dirname(target), { recursive: true });
  mkdirSync(target);
  created.push(target);
  // Reflinks are private inodes. Never hard-link a writable cache to its seed.
  const selection = stagedSelection(name);
  const args = selection ? ["-a", "--parents", "--reflink=auto", "--"].concat(selection, [target])
    : ["-a", "--reflink=auto", "--", `${source}/.`, `${target}/`];
  await inputCommand("/usr/bin/cp", args, { cwd: source, signal });
  rebaseInternalLinks(source, target, target);
}
function rebaseInternalLinks(source: string, target: string, directory: string): void {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) { rebaseInternalLinks(source, target, path); continue; }
    if (entry.isSymbolicLink()) rebaseLink(source, target, path);
  }
}
function rebaseLink(source: string, target: string, path: string): void {
  const link = readlinkSync(path);
  if (!isAbsolute(link)) return;
  if (!inside(source, link)) fail(`staged symlink points outside copy source: ${path}`);
  const privateLink = relative(dirname(path), join(target, relative(source, link)));
  unlinkSync(path); symlinkSync(privateLink, path);
}

function checkStaged(config: C1PreflightConfig, productRoot: string): void {
  for (const [name, path] of Object.entries(C1_COPIES)) {
    const input = config.copies[name];
    if (!input) fail(`missing staged inventory ${name}`);
    // The donor itself was authenticated against the full copy identity.
    const expected = stagedSelection(name) ? stagedTreeIdentity(name, input.path) : input;
    const actual = stagedTreeIdentity(name, destination(config, name, path, productRoot));
    if (actual.sha256 !== expected.sha256 || actual.bytes !== expected.bytes || actual.files !== expected.files) fail(`staged copy differs: ${name}`);
  }
}
function exportProduct(config: C1PreflightConfig, target: string): void {
  mkdirSync(target);
  // This is an input snapshot, not a new Git checkout. Archive preserves tracked
  // nested node_modules test fixtures and never includes the control checkout.
  const archive = execFileSync("git", ["-C", config.sourceRoot, "archive", config.source.head], { maxBuffer: 256 * 1024 * 1024 });
  execFileSync("/usr/bin/tar", ["xf", "-", "-C", target], { input: archive });
  for (const path of git(config.sourceRoot, "ls-files", "-z").split("\0").filter(Boolean)) {
    if (!lstatSync(join(target, path), { throwIfNoEntry: false })) fail(`product snapshot omitted ${path}`);
  }
}
function removePreparedPaths(created: string[]): void {
  for (const path of created.reverse()) rmSync(path, { recursive: true, force: true });
  for (const path of created) assertRemoved(path);
}
function assertRemoved(path: string): void {
  if (existsSync(path)) fail(`cleanup failed: ${path}`);
}
/**
 * `proof` stages every copy at its producer location without touching the
 * product: product copies go under the private root for read-only mounting.
 * `dry-run` also exports the tracked product as an input snapshot.
 */
export async function prepareC1PrivateRoot<T>(config: C1PreflightConfig, mode: "proof" | "dry-run" | "claimed", onReady: (productRoot: string) => T | Promise<T>, signal = new AbortController().signal): Promise<T> {
  const created: string[] = [];
  // Teardown is installed before the first private write. A claimed report and
  // any producer artifact remain evidence on every outcome.
  try {
    signal.throwIfAborted();
    mkdirSync(config.privateRoot, { mode: 0o700 }); created.push(config.privateRoot);
    // Removed with the private root, after the owner drained every browser.
    mkdirSync(config.browserTmpRoot, { mode: 0o700 }); created.push(config.browserTmpRoot);
    const productRoot = mode === "claimed" ? config.sourceRoot : join(config.privateRoot, mode === "dry-run" ? "source-snapshot" : "product-inputs");
    if (mode === "dry-run") exportProduct(config, productRoot);
    for (const [name, path] of Object.entries(C1_COPIES)) {
      const value = config.copies[name];
      if (!value) fail(`missing copy ${name}`);
      const target = destination(config, name, path, productRoot);
      await copyInput(name, value.path, target, created, signal);
    }
    checkStaged(config, productRoot);
    validateBunPatchSeries(mode === "proof" ? config.sourceRoot : productRoot, join(productRoot, C1_COPIES.bun));
    signal.throwIfAborted();
    for (const path of ["dist", "web/dist"]) {
      const output = join(productRoot, path);
      if (lstatSync(output, { throwIfNoEntry: false })) fail(`product output already exists: ${path}`);
      created.push(output);
    }
    return await onReady(productRoot);
  } finally {
    removePreparedPaths(created);
    if (mode === "claimed") writeCleanupReceipt(config, created);
  }
}
function writeCleanupReceipt(config: C1PreflightConfig, removed: readonly string[]): void {
  writeFileSync(join(config.reportRoot, "cleanup.json"), JSON.stringify({
    sourceClean: git(config.sourceRoot, "status", "--porcelain", "--untracked-files=normal") === "", removed,
    artifactRetained: existsSync(config.artifactRoot), deliveryRetained: existsSync(join(config.artifactRoot, "delivery")),
    scratchAbsent: !existsSync(config.privateRoot), reportRetained: existsSync(config.reportRoot),
  }, null, 2) + "\n");
}

function stageAdmittedArchives(config: C1PreflightConfig) {
  const root = join(config.privateRoot, "admitted-inputs"); mkdirSync(root);
  const copy = (name: string, value: Parameters<typeof assertIdentity>[0]) => {
    assertIdentity(value, `admitted ${name}`);
    const target = join(root, name); copyFileSync(value.path, target, constants.COPYFILE_FICLONE);
    const staged = { ...value, path: target }; assertIdentity(staged, `staged ${name}`); return staged;
  };
  return { runtime: copy("runtime.tgz", config.runtime), relay: copy("relay.tgz", config.relay), programs: copy("program-release.json", config.programs), programChecksums: copy("SHA256SUMS", config.programChecksums),
    programArchives: config.programArchives.map((value, index) => copy(`program-${index}.tgz`, value)) };
}
async function runController(config: C1PreflightConfig, result: C1PreflightResult, signal: AbortSignal): Promise<void> {
  for (const path of ["t", "targets", "wasmtime-cache"]) mkdirSync(join(config.privateRoot, path));
  const archives = stageAdmittedArchives(config);
  const inputs = join(config.reportRoot, "prepared-inputs.json");
  writeFileSync(inputs, JSON.stringify({ source: config.source, control: sourceIdentity(controlRoot), copies: config.copies, native: config.native,
    archives, network: { receipt: result.receipt, artifact: result.artifact } }, null, 2) + "\n");
  assertIdentity(config.command.executable, "external controller executable");
  const template = config.command.files[0]; if (!template) fail("controller template missing");
  assertIdentity(template, "external controller input");
  const controller = join(config.reportRoot, "controller.prepared.py");
  writeFileSync(controller, preparedController(readFileSync(template.path, "utf8")));
  const env = preparedEnvironment(config); env.C1_PREPARED_INPUTS_JSON = inputs;
  await inputCommand(config.command.executable.path, [controller], { cwd: config.sourceRoot, env, signal });
}

/**
 * The parent-issued record must authorize exactly one unit 6 for this product,
 * these configuration bytes, their fresh roots and this control checkout.
 */
export function validateUnitAuthority(authority: unknown, config: C1PreflightConfig, configSha256: string, control: SourceIdentity): void {
  if (!record(authority)) fail("unit authority is not a JSON object");
  const unit = String(authority.unit);
  if (EXHAUSTED_UNITS.includes(unit)) fail(`unit ${unit} authority is exhausted; launch requires the fresh unit ${C1_UNIT} record`);
  if (unit !== C1_UNIT || authority.producerAuthorized !== true || authority.authorizedUnits !== 1) fail(`launch requires exactly one authorized unit ${C1_UNIT} producer`);
  const { source, freshRoots, control: pinned, candidateConfig } = authority;
  if (!record(source) || source.runnerFixCommit !== config.source.head || source.runnerFixTree !== config.source.tree) fail(`unit ${C1_UNIT} authority does not name the exact product source`);
  if (!record(freshRoots) || freshRoots.reportRoot !== config.reportRoot || freshRoots.artifactRoot !== config.artifactRoot || freshRoots.privateRoot !== config.privateRoot
    || freshRoots.browserTmpRoot !== config.browserTmpRoot) fail(`unit ${C1_UNIT} authority does not bind this configuration's fresh roots`);
  if (!record(pinned) || pinned.head !== control.head || pinned.tree !== control.tree) fail(`unit ${C1_UNIT} authority does not pin this control checkout`);
  if (!record(candidateConfig) || candidateConfig.sha256 !== configSha256) fail(`unit ${C1_UNIT} authority does not bind these configuration bytes`);
}
function authorizeFromEnvironment(configBytes: Uint8Array): (config: C1PreflightConfig) => void {
  return config => {
    const path = process.env.C1_AUTHORITY_PATH;
    if (!path || !isAbsolute(path)) fail(`launch requires the parent-issued unit ${C1_UNIT} authority path in C1_AUTHORITY_PATH`);
    validateUnitAuthority(JSON.parse(readFileSync(path, "utf8")), config, sha256(configBytes), sourceIdentity(controlRoot));
  };
}
async function launchGuard(config: C1PreflightConfig, receipt: Uint8Array, signal: AbortSignal): Promise<void> {
  const control = sourceIdentity(controlRoot);
  if (inside(config.sourceRoot, controlRoot) || inside(controlRoot, config.sourceRoot)) fail("control tooling must be separate from the product checkout");
  const payload = Buffer.from(JSON.stringify({ config, control, receipt: Buffer.from(receipt).toString("base64") })).toString("base64");
  // This is the actual outer PR458 entry. Its command is an absolute executable,
  // not a PATH-resolved name. Only it may create the report claim.
  // The guarded child owns a controller with its own 30-second group drain.
  // Keep its parent alive until that cleanup has finished.
  await inputCommand(config.guard.node.path, [config.guard.script.path, "--report-root", config.reportRoot, "--", process.execPath, entry, "after-claim", payload], { cwd: controlRoot, signal, terminationGraceMs: 65000 });
}
export type SourcedEntry<T = SourcedEntryProof> = (config: C1PreflightConfig, productInputs: string, signal: AbortSignal) => T | Promise<T>;
export async function runC1Preclaim<T = SourcedEntryProof>(config: C1PreflightConfig, mode: PreclaimMode, options: {
  readonly policy?: C1Policy;
  readonly receipt?: Uint8Array;
  readonly authorize?: (config: C1PreflightConfig) => void;
  readonly entry?: SourcedEntry<T>;
  readonly guard?: (config: C1PreflightConfig, receipt: Uint8Array, signal: AbortSignal) => void | Promise<void>;
  readonly signal?: AbortSignal;
} = {}): Promise<C1PreflightResult & { readonly sourcedEntry: T }> {
  const policy = options.policy ?? C1_POLICY;
  // No preparer imports, writes, report mkdir, guard or build before validation.
  const bytes = options.receipt ?? readFileSync(policy.network.receiptPath);
  const result = validateC1Preflight(config, bytes, policy);
  if (mode === "launch" && !options.authorize) fail(`launch requires the parent-issued unit ${C1_UNIT} authority`);
  if (mode === "launch") options.authorize?.(config);
  const signal = options.signal ?? new AbortController().signal;
  // Every mode runs the exact recipe entry read-only, in the environment staged
  // copies produce, before any claim. The private root is removed again first.
  const entry = options.entry ?? (proveSourcedEntry as SourcedEntry<T>);
  const sourcedEntry = await prepareC1PrivateRoot(config, mode === "dry-run" ? "dry-run" : "proof", productInputs => entry(config, productInputs, signal), signal);
  if (mode === "launch") await (options.guard ?? launchGuard)(config, bytes, signal);
  return { ...result, sourcedEntry };
}
async function afterClaim(payload: string, signal: AbortSignal): Promise<void> {
  const value: unknown = JSON.parse(Buffer.from(payload, "base64").toString("utf8"));
  if (!record(value) || !record(value.control) || typeof value.receipt !== "string") fail("invalid guarded preparation payload");
  const config = parseC1PreflightConfig(value.config);
  const actual = sourceIdentity(controlRoot);
  if (actual.head !== value.control.head || actual.tree !== value.control.tree) fail("control tooling changed across report claim");
  // Recheck sources and all staged identities. The Network receipt is carried
  // from its single authorized read, never reconstructed from size/hash env vars.
  const result = validateC1Preflight(config, Buffer.from(value.receipt, "base64"), C1_POLICY, true);
  await prepareC1PrivateRoot(config, "claimed", () => runController(config, result, signal), signal);
}
async function main(signal: AbortSignal): Promise<void> {
  const [arg, mode = "check", ...extra] = process.argv.slice(2);
  if (extra.length || !arg) fail("Usage: bun /pinned/control/scripts/c1-producer-launch.ts CONFIG.json [check|dry-run|launch]");
  if (arg === "after-claim") { await afterClaim(mode, signal); return; }
  if (mode !== "check" && mode !== "dry-run" && mode !== "launch") fail("invalid mode");
  const bytes = readFileSync(arg);
  const config = parseC1PreflightConfig(JSON.parse(bytes.toString("utf8")));
  const result = await runC1Preclaim(config, mode, { signal, authorize: authorizeFromEnvironment(bytes) });
  process.stdout.write(JSON.stringify({ status: "preflight-passed", mode, control: sourceIdentity(controlRoot), ...result, reportRootCreated: existsSync(config.reportRoot), guardInvoked: mode === "launch", producerStarted: mode === "launch" ? null : false }, null, 2) + "\n");
}
if (import.meta.main) {
  const abort = new AbortController();
  const stop = () => abort.abort(new Error("C1 input preparation interrupted"));
  process.on("SIGINT", stop); process.on("SIGTERM", stop);
  try { await main(abort.signal); }
  catch (error) { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; }
  finally { process.off("SIGINT", stop); process.off("SIGTERM", stop); }
}
