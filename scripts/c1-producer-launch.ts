import { execFileSync } from "node:child_process";
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { C1_COPIES, C1_POLICY, assertIdentity, fail, git, inside, parseC1PreflightConfig, record, sourceIdentity, copyTreeIdentity, validateBunPatchSeries, validateC1Preflight,
  type C1Policy, type C1PreflightConfig, type C1PreflightResult } from "./c1-producer-preflight.ts";
import inventory from "./c1-producer-inputs.json";
import { inputCommand } from "./c1-producer-process.ts";
import { preparedController } from "./c1-producer-controller.ts";

export type PreclaimMode = "check" | "dry-run" | "launch";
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
  const args = name === "tools" ? ["-a", "--parents", "--reflink=auto", "--"].concat(inventory.copySelections.tools, [target])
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
    const expected = config.copies[name];
    if (!expected) fail(`missing staged inventory ${name}`);
    const actual = copyTreeIdentity(name, destination(config, name, path, productRoot));
    if (actual.sha256 !== expected.sha256 || actual.bytes !== expected.bytes || actual.files !== expected.files) fail(`staged copy differs: ${name}`);
  }
  validateBunPatchSeries(productRoot, join(productRoot, C1_COPIES.bun));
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
export async function prepareC1PrivateRoot(config: C1PreflightConfig, mode: "dry-run" | "claimed", onReady: (productRoot: string) => void | Promise<void>, signal = new AbortController().signal): Promise<void> {
  const created: string[] = [];
  // Teardown is installed before the first private write. A claimed report and
  // any producer artifact remain evidence on every outcome.
  try {
    signal.throwIfAborted();
    mkdirSync(config.privateRoot, { mode: 0o700 }); created.push(config.privateRoot);
    const productRoot = mode === "dry-run" ? join(config.privateRoot, "source-snapshot") : config.sourceRoot;
    if (mode === "dry-run") exportProduct(config, productRoot);
    for (const [name, path] of Object.entries(C1_COPIES)) {
      const value = config.copies[name];
      if (!value) fail(`missing copy ${name}`);
      const target = destination(config, name, path, productRoot);
      await copyInput(name, value.path, target, created, signal);
    }
    checkStaged(config, productRoot);
    signal.throwIfAborted();
    await onReady(productRoot);
  } finally {
    for (const path of created.reverse()) rmSync(path, { recursive: true, force: true });
    for (const path of created) if (existsSync(path)) fail(`cleanup failed: ${path}`);
  }
}
function preparedEnvironment(config: C1PreflightConfig): NodeJS.ProcessEnv {
  const root = config.privateRoot;
  const tools = join(root, C1_COPIES.tools);
  const env: NodeJS.ProcessEnv = { ...process.env, C1_PREPARED_INPUTS: "1", C1_SOURCE_ROOT: config.sourceRoot, C1_WORK_ROOT: root, C1_ARTIFACT_ROOT: config.artifactRoot,
    BUN_EXE: config.tools.find(tool => tool.name === "bun")?.path, NODE_EXE: config.tools.find(tool => tool.name === "node")?.path,
    BUN_WASM_PRODUCER_REPORT_ROOT: config.reportRoot, RUSTUP_HOME: join(root, C1_COPIES.rustup), CARGO_HOME: join(root, C1_COPIES.cargo), WASM_TOOLS: tools,
    WASI_SDK_PATH: config.native.sdk, BUN_WASM_SYSROOT: config.native.sysroot, JSC_BUILD_DIR: config.native.jsc, BASH_WEB_GUESTS_DIR: config.native.shell,
    BUN_INSTALL_CACHE_DIR: join(root, C1_COPIES.bunCache), BUN_WASM_CACHE_DIR: join(root, "wasmtime-cache"), CARGO_TARGET_DIR: join(root, "targets"),
    BUN_WASM_ENGINE_ROOT: join(config.artifactRoot, "split"), TMPDIR: join(root, "t"), TMP: join(root, "t"), TEMP: join(root, "t"),
    CC_wasm32_wasip1: join(config.native.sdk, "bin/clang"), CXX_wasm32_wasip1: join(config.native.sdk, "bin/clang++"), AR_wasm32_wasip1: join(config.native.sdk, "bin/llvm-ar"),
    CFLAGS_wasm32_wasip1: `--sysroot=${config.native.sysroot}`, CXXFLAGS_wasm32_wasip1: `--sysroot=${config.native.sysroot}`,
    CARGO_NET_OFFLINE: "true", WAFFLE_NETWORK_PREBUILT: "1", BASH_WEB_GUESTS: "required", CARGO_BUILD_JOBS: "2", JOBS: "2", CAGE: "" };
  for (const key of ["BUN_WASM_SHARED_SYSROOT", "BUN_WASM_PROGRAM_PROFILE", "QUICKJS_PROFILE", "RUSTFLAGS", "CARGO_ENCODED_RUSTFLAGS", "CARGO_TARGET_WASM32_WASIP1_RUSTFLAGS", "RUSTC", "GUEST_CARGO", "CARGO_TARGET_WASM32_WASIP1_LINKER"]) delete env[key];
  env.PATH = [join(tools, "cmake/bin"), join(tools, "ninja"), join(root, C1_COPIES.cargo, "bin"), join(tools, "wasmtime"), join(tools, "binaryen/bin"), join(tools, "wasm-tools-bin"), join(config.native.sdk, "bin"), process.env.PATH ?? ""].join(":");
  return env;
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

async function launchGuard(config: C1PreflightConfig, receipt: Uint8Array, signal: AbortSignal): Promise<void> {
  const authorityPath = process.env.C1_AUTHORITY_PATH;
  if (!authorityPath || !isAbsolute(authorityPath)) fail("launch requires the parent-provided fresh unit4 authority path");
  const authority: unknown = JSON.parse(readFileSync(authorityPath, "utf8"));
  if (!record(authority) || authority.producerAuthorized !== true || authority.authorizedUnits !== 1 || String(authority.unit) !== "4" || !record(authority.source)
    || authority.source.runnerFixCommit !== config.source.head || authority.source.runnerFixTree !== config.source.tree) fail("launch requires fresh unit4 authority for the exact product source");
  const control = sourceIdentity(controlRoot);
  if (inside(config.sourceRoot, controlRoot) || inside(controlRoot, config.sourceRoot)) fail("control tooling must be separate from the product checkout");
  const payload = Buffer.from(JSON.stringify({ config, control, receipt: Buffer.from(receipt).toString("base64") })).toString("base64");
  // This is the actual outer PR458 entry. Its command is an absolute executable,
  // not a PATH-resolved name. Only it may create the report claim.
  await inputCommand(config.guard.node.path, [config.guard.script.path, "--report-root", config.reportRoot, "--", process.execPath, entry, "after-claim", payload], { cwd: controlRoot, signal });
}
export async function runC1Preclaim(config: C1PreflightConfig, mode: PreclaimMode, options: {
  readonly policy?: C1Policy;
  readonly receipt?: Uint8Array;
  readonly guard?: (config: C1PreflightConfig, receipt: Uint8Array, signal: AbortSignal) => void | Promise<void>;
  readonly signal?: AbortSignal;
} = {}): Promise<C1PreflightResult> {
  const policy = options.policy ?? C1_POLICY;
  // No preparer imports, writes, report mkdir, guard or build before validation.
  const bytes = options.receipt ?? readFileSync(policy.network.receiptPath);
  const result = validateC1Preflight(config, bytes, policy);
  const signal = options.signal ?? new AbortController().signal;
  if (mode === "dry-run") await prepareC1PrivateRoot(config, "dry-run", () => {}, signal);
  if (mode === "launch") await (options.guard ?? launchGuard)(config, bytes, signal);
  return result;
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
  const config = parseC1PreflightConfig(JSON.parse(readFileSync(arg, "utf8")));
  const result = await runC1Preclaim(config, mode, { signal });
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
