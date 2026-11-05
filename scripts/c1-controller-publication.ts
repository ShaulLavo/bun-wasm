import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, closeSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { C1PreflightConfig, FileIdentity } from "./c1-producer-preflight.ts";
import type { GuestBuild } from "./guest-source-manifest.ts";
import type { GuestBuildInputs } from "./guest-build-receipt.ts";
import type { ProgramInputSnapshot } from "./guest-core-receipt.ts";
import inputs from "./c1-producer-inputs.json";

const sidecars = ["SHA256SUMS", "cli-source.txt", "cli-sha256.txt", "inputs", "THIRD_PARTY_NOTICES.txt"];
const phases = ["before", "after", "preseal"];
const nativeGroups = ["jsc-prebuild", "sdk", "sysroot", "jsc-helper-sdk-headers", "jsc-helper-sysroot-headers"];
const nativeCopies = [".bunwasm-artifacts", "build/jsc/.bunwasm-inputs", "build/jsc/CMakeCache.txt", "build/jsc/cmakeconfig.h", "build/jsc/compile_commands.json", "inputs/wasi-jsc.cmake", "inputs/shim/wasi-compat.h", "inputs/shim/wasi-compat.c", "inputs/shim/madvise.c"];
const requiredGates = ["browser-producer.log", "source-cache-browser-producer.log", "tools-producer.log", "split-producer.log", "jsc-embedding.log", "web-guests.log", "source-cache-web-guests.log", "publication-inputs.log", "publication-matrix.log", "split-verify.log", "native-before.log", "native-after.log", "native-preseal.log"];
const retainedArchivePaths = [["runtime", "inputs/runtime107-release.tgz"], ["programs", "inputs/programs-release/program-release.json"], ["programChecksums", "inputs/programs-release/SHA256SUMS"]] as const;
type Native = Pick<C1PreflightConfig["native"], "jsc" | "shell">;
type Prepared = Pick<C1PreflightConfig, "source" | "native"> & {
  readonly archives: { readonly runtime: FileIdentity; readonly relay: FileIdentity; readonly programs: FileIdentity; readonly programChecksums: FileIdentity };
  readonly network: { readonly artifact: FileIdentity; readonly receipt: FileIdentity };
};
interface Closure {
  readonly publicationGuestPaths: Readonly<Record<"browser" | "source-cache-browser" | "tools", string>>;
  readonly publicationAssets: readonly string[];
  producerArtifactPaths(profile: "split"): string[];
  producerScopes(profile: "split"): ("core" | "quickjs" | "jsc")[];
  producerSelection(profile: "split"): { features: string[] };
  requireCompletePublicationFiles(files: readonly { readonly path: string }[]): void;
  verifyPublicationBuilds(value: unknown): void;
  verifyPublicationNativeBacking(value: unknown): void;
}
interface Context {
  readonly source: string;
  readonly root: string;
  readonly artifact: string;
  readonly report: string;
  readonly prepared: Prepared;
  readonly closure: Closure;
  readonly guest: typeof import("./guest-build-receipt.ts");
  readonly sourceTools: typeof import("./guest-source-manifest.ts");
  readonly programs: typeof import("./guest-core-receipt.ts");
  readonly bash: typeof import("./bash-web-guests.ts");
}

/** Absolute original evidence files. No reads, imports, or writes at call time. */
export function publicationEvidencePaths(native: Native): string[] {
  const shell = dirname(dirname(native.shell));
  return [join(dirname(native.jsc), "delivery/native/inputs/native-header-manifest.json"), join(shell, "ORIGIN.json"), join(shell, "original-native.zip")]
    .concat(sidecars.map(name => join(shell, "original-sidecars", name)));
}
function json(path: string): unknown { return JSON.parse(readFileSync(path, "utf8")); }
function isObject(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function object(value: unknown): Record<string, unknown> {
  assert(isObject(value), "Expected publication evidence object");
  return value;
}
function save(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n", { flag: "wx" });
}
function identity(path: string) {
  const fd = openSync(path, "r"); const hash = createHash("sha256"); const buffer = Buffer.allocUnsafe(1024 * 1024); let bytes = 0;
  try {
    let count: number;
    while ((count = readSync(fd, buffer)) > 0) { hash.update(buffer.subarray(0, count)); bytes += count; }
  } finally { closeSync(fd); }
  return { bytes, sha256: hash.digest("hex") };
}
function authenticated(value: FileIdentity): void { assert.deepEqual(identity(value.path), { bytes: value.bytes, sha256: value.sha256 }, `Input changed: ${value.path}`); }
function copy(from: string, to: string): void {
  assert(!existsSync(to), `Publication destination exists: ${to}`);
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
  assert.deepEqual(identity(to), identity(from), `Publication copy differs: ${to}`);
}
/**
 * Replace a task-owned staged file. Admitted originals can be mode 0444 and
 * copyFileSync carries that mode into every copy, so a later stage cannot open
 * the earlier copy for writing. Only the destination's directory entry changes;
 * the source keeps its bytes, mode and inode.
 */
function restage(from: string, to: string): void {
  const existing = lstatSync(to, { throwIfNoEntry: false });
  assert(!existing || existing.isFile(), `Staged destination is not a regular file: ${to}`);
  const temporary = join(dirname(to), `.${basename(to)}.c1-staging`);
  copyFileSync(from, temporary, constants.COPYFILE_EXCL);
  chmodSync(temporary, 0o644);
  renameSync(temporary, to);
  assert.deepEqual(identity(to), identity(from), `Staged copy differs: ${to}`);
}
function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root].concat(args), { encoding: "utf8", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } }).trim();
}
function clean(context: Context): void {
  assert.deepEqual({ head: git(context.source, "rev-parse", "HEAD"), tree: git(context.source, "rev-parse", "HEAD^{tree}") }, { head: inputs.source.head, tree: inputs.source.tree }, "Wrong approved product source");
  assert.equal(git(context.source, "status", "--porcelain", "--untracked-files=normal"), "", "Product source changed");
}
export function publicationFiles(root: string, path = ""): { path: string; bytes: number; sha256: string }[] {
  return readdirSync(join(root, path)).sort().flatMap(name => {
    const rel = join(path, name); const full = join(root, rel); const stat = lstatSync(full);
    assert(!stat.isSymbolicLink(), `Publication payload contains a symlink: ${rel}`);
    if (stat.isDirectory()) return publicationFiles(root, rel);
    assert(stat.isFile(), `Publication payload is not a regular file: ${rel}`);
    return [{ path: rel, ...identity(full) }];
  });
}
export function requirePublicationPayload(root: string, closure: Pick<Closure, "requireCompletePublicationFiles">): void {
  closure.requireCompletePublicationFiles(publicationFiles(root));
}
export function verifyPhaseCustody(root: string): void {
  for (const prefix of ["", "vendor-custody-", "native-custody-"]) {
    const before = json(join(root, `inputs/${prefix}before.json`));
    for (const phase of phases.slice(1)) assert.deepEqual(json(join(root, `inputs/${prefix}${phase}.json`)), before, `${prefix}${phase} custody changed`);
  }
}
export function verifyGateEvidence(root: string, stagesValue: unknown): void {
  const stages = object(stagesValue);
  for (const name of requiredGates) {
    assert.equal(object(stages[name]).exit, 0, `Required publication gate failed or missing: ${name}`);
    identity(join(root, "proof", name));
  }
  const matrix = object(json(join(root, "inputs/publication-matrix.json")));
  assert.equal(matrix.ok, true, "Publication matrix did not pass");
  assert.equal(object(matrix.cleanup).safe, true, "Publication matrix cleanup failed");
  assert(Array.isArray(matrix.reports));
  assert.deepEqual(matrix.reports.map(value => object(value).browser).sort(), ["chromium", "firefox", "webkit"]);
  for (const report of matrix.reports) { assert.equal(object(report).ok, true); assert.equal(object(object(report).cleanup).safe, true); }
  const cleanup = object(json(join(root, "split/hook-cleanup.json")));
  assert.equal(cleanup.serverExited, true); assert.equal(cleanup.browserClosed, true);
}
function vendorCustody(context: Context) {
  const vendor = join(context.source, "vendor/bun");
  const status = git(vendor, "status", "--porcelain", "--untracked-files=normal"); assert.equal(status, "");
  return { head: git(vendor, "rev-parse", "HEAD"), tree: git(vendor, "rev-parse", "HEAD^{tree}"), status,
    bundle: identity(join(context.root, "inputs/vendor-bun.bundle")), generated: publicationFiles(join(vendor, "build/debug/codegen")) };
}
function nativeCustody(context: Context) {
  const { jsc, sysroot, files } = context.prepared.native;
  for (const file of files) authenticated(file);
  const artifactList = readFileSync(join(jsc, ".bunwasm-artifacts"), "utf8").trim().split("\n");
  const originals = artifactList.map(line => {
    assert(/^[a-f0-9]{64}  .+/.test(line), "Invalid original native artifact list");
    const path = line.slice(66); const actual = identity(path);
    assert.equal(actual.sha256, line.slice(0, 64), `Native artifact changed: ${path}`);
    return { path, ...actual };
  });
  const paths = nativeCopies.map(path => join(jsc, path)).concat([join(jsc, "jsc.wasm"), join(sysroot, "bun-wasm-sysroot.json")], publicationEvidencePaths(context.prepared.native));
  context.closure.verifyPublicationNativeBacking({ jsc, sysroot });
  return { backing: { jsc, sysroot }, files: paths.map(path => ({ path, ...identity(path) })), originals };
}
function browserCustody(context: Context) {
  const installed = dirname(Bun.resolveSync("waffle/package.json", join(context.source, "web")));
  const metadata = object(json(join(installed, "package.json")));
  assert.equal(metadata.version, inputs.tuple.runtime); assert.equal(metadata.waffleHostInterface, inputs.tuple.hostInterface);
  const pin = object(json(join(context.source, "scripts/waffle-release-inputs.json")));
  const runtime = context.prepared.archives.runtime; authenticated(runtime);
  assert.equal(pin.sha256, runtime.sha256); assert.equal(pin.bytes, runtime.bytes);
  return { installed, metadata, release: pin, files: dependencyFiles(installed) };
}
function dependencyFiles(root: string): { path: string; bytes: number; sha256: string }[] {
  // Package trees may have directory aliases; the physical package is captured once.
  return readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap(entry => {
    const path = join(root, entry.name);
    if (entry.isDirectory()) return dependencyFiles(path).map(file => ({ ...file, path: join(entry.name, file.path) }));
    assert(!entry.isSymbolicLink(), `Unexpected package alias: ${path}`);
    return [{ path: entry.name, ...identity(path) }];
  });
}
async function sourceCapture(context: Context) {
  clean(context);
  const guests: Partial<Record<GuestBuild, GuestBuildInputs>> = {};
  for (const build of ["browser", "source-cache-browser", "tools"] as const) guests[build] = await context.guest.prepareGuestBuildInputs(context.sourceTools.sourceOptions(context.source, context.prepared.native.sysroot, build));
  const components: ProgramInputSnapshot[] = [];
  for (const scope of context.closure.producerScopes("split")) components.push(await context.programs.captureProgramInputs(context.sourceTools.sourceOptions(context.source, context.prepared.native.sysroot, scope === "core" ? "browser" : scope), scope, scope === "core" ? context.closure.producerSelection("split") : undefined));
  return { source: context.prepared.source, guests, components };
}
async function capture(context: Context, phase: string): Promise<void> {
  assert(phases.includes(phase), "Unknown custody phase");
  const captured = await sourceCapture(context);
  const values = { [`${phase}.json`]: captured, [`vendor-custody-${phase}.json`]: vendorCustody(context), [`native-custody-${phase}.json`]: nativeCustody(context) };
  for (const [name, value] of Object.entries(values)) {
    if (phase !== "before") assert.deepEqual(value, json(join(context.root, "inputs", name.replace(phase, "before"))), `${name} differs from original inputs`);
    save(join(context.root, "inputs", name), value);
  }
  const browser = browserCustody(context);
  if (phase === "before") save(join(context.root, "inputs/browser-consumer.json"), browser);
  else assert.deepEqual(browser, json(join(context.root, "inputs/browser-consumer.json")), "Browser consumer changed");
  if (phase === "before") nativeHeaderAdmission(context, captured.components);
}
function nativeHeaderAdmission(context: Context, components: readonly ProgramInputSnapshot[]): void {
  const path = publicationEvidencePaths(context.prepared.native)[0]; assert(path);
  const header = object(json(path)); assert(Array.isArray(header.groups));
  const current = object(components.find(component => component.scope === "jsc")?.content); assert(Array.isArray(current.groups));
  for (const name of nativeGroups) {
    const origin: unknown = header.groups.find(group => object(group).name === name);
    const selected: unknown = current.groups.find(group => object(group).name === name);
    if (["jsc-prebuild", "sdk", "sysroot"].includes(name)) assert(origin && selected, `Missing native group: ${name}`);
    assert.deepEqual(selected, origin, `Original native/header group differs: ${name}`);
  }
  save(join(context.root, "inputs/NATIVE-CANDIDATE-ADMISSION.json"), { status: "Current native and header groups match the original candidate", nativeRoot: context.prepared.native.jsc, originalHeaderManifest: { path, ...identity(path) }, groupsCompared: nativeGroups, newNativeGenerated: false });
}
function stageOriginals(context: Context): void {
  const header = publicationEvidencePaths(context.prepared.native)[0]; assert(header);
  for (const path of nativeCopies) copy(join(context.prepared.native.jsc, path), join(context.root, "native/jsc", path === "build/jsc/.bunwasm-inputs" ? ".bunwasm-inputs" : path));
  copy(header, join(context.root, "native/jsc/native-header-manifest.json"));
  const shell = dirname(dirname(context.prepared.native.shell));
  for (const path of ["ORIGIN.json", "original-native.zip"].concat(sidecars.map(name => `original-sidecars/${name}`))) copy(join(shell, path), join(context.root, "bash", path));
  verifyShellOrigin(join(context.root, "bash"));
  const pin = context.bash.pinnedBashWeb(join(context.source, "web"));
  assert.equal(object(json(join(shell, "ORIGIN.json"))).source, pin, "Original shell source differs from product pin");
  const guests = context.bash.verifiedGuests(context.prepared.native.shell, pin); assert(guests);
  for (const path of ["bash-web-shell.wasm", "bash-web-env.wasm", "bash-web-guests.json"]) copy(join(context.prepared.native.shell, path), join(context.root, "bash/native-consumer/dist", path));
}
export function verifyShellOrigin(root: string): void {
  const origin = object(json(join(root, "ORIGIN.json")));
  assert.deepEqual(identity(join(root, "original-native.zip")), { bytes: origin.zipBytes, sha256: origin.zipSha256 }, "Original shell ZIP changed");
  assert.equal(identity(join(root, "original-sidecars/SHA256SUMS")).sha256, origin.checksumsSha256);
  assert.equal(readFileSync(join(root, "original-sidecars/inputs"), "utf8").trim(), origin.inputsSha256);
  assert.equal(readFileSync(join(root, "original-sidecars/cli-source.txt"), "utf8").trim(), origin.source);
  for (const name of sidecars) assert(identity(join(root, "original-sidecars", name)).bytes > 0);
  execFileSync("/usr/bin/python3", ["-c", `
import pathlib, sys, zipfile
root = pathlib.Path(sys.argv[1])
with zipfile.ZipFile(root/'original-native.zip') as archive:
    for name in sys.argv[2:]:
        assert archive.read(name) == (root/'original-sidecars'/name).read_bytes(), 'Original shell sidecar differs from ZIP: '+name
`, root].concat(sidecars), { stdio: "pipe" });
}
/** Read-only authentication shared with the parent's pre-claim check. */
export function validatePublicationEvidence(native: Native): void {
  const header = publicationEvidencePaths(native)[0]; assert(header);
  assert.deepEqual(identity(header), { bytes: 4665455, sha256: "b77b9201de1fb81e2b10275e39276ff930dfbc2b9408bca9f18f07d014470d57" }, "Original JSC header manifest identity differs");
  const parsed = object(json(header)); assert(Array.isArray(parsed.groups));
  for (const name of ["jsc-prebuild", "sdk", "sysroot"]) assert(parsed.groups.some(group => object(group).name === name), `Missing original native group: ${name}`);
  verifyShellOrigin(dirname(dirname(native.shell)));
}
function initialize(context: Context): void {
  clean(context);
  validatePublicationEvidence(context.prepared.native);
  for (const path of ["browser/default", "browser/source-cache", "tools", "inputs", "native/jsc", "bash"]) mkdirSync(join(context.root, path), { recursive: true });
  for (const file of publicationEvidencePaths(context.prepared.native)) assert(context.prepared.native.files.some(value => value.path === file), `Original evidence not admitted before guard: ${file}`);
  const vendor = join(context.source, "vendor/bun");
  const upstream = /\nBUN_COMMIT=([a-f0-9]{40})\n/.exec(readFileSync(join(context.source, "scripts/sync-bun.sh"), "utf8"))?.[1]; assert(upstream);
  const bundle = join(context.root, "inputs/vendor-bun.bundle");
  git(vendor, "bundle", "create", bundle, "HEAD", `^${upstream}`); git(vendor, "bundle", "verify", bundle);
  assert.equal(git(vendor, "bundle", "list-heads", bundle), `${git(vendor, "rev-parse", "HEAD")} HEAD`);
  save(join(context.root, "inputs/vendor-bundle-proof.json"), { head: git(vendor, "rev-parse", "HEAD"), tree: git(vendor, "rev-parse", "HEAD^{tree}"), upstreamPrerequisite: upstream, bundle: identity(bundle) });
  stageOriginals(context);
  const generated = join(vendor, "build/debug/codegen");
  for (const file of publicationFiles(generated)) copy(join(generated, file.path), join(context.root, "inputs/vendor-generated-codegen", file.path));
  for (const [name, path] of retainedArchivePaths) {
    const value = context.prepared.archives[name]; authenticated(value); copy(value.path, join(context.root, path));
  }
  for (const name of ["artifact", "receipt"] as const) { const value = context.prepared.network[name]; authenticated(value); copy(value.path, join(context.root, "inputs/network", name === "artifact" ? "preview1-relay.fd3.wasm" : "RECEIPT.json")); }
  save(join(context.root, "inputs/CANONICAL-REUSE.json"), { status: "Fresh publication, no previous guest or component candidate selected", nativeBacking: { jsc: context.prepared.native.jsc, sysroot: context.prepared.native.sysroot }, decisions: [], reusedGuestOrComponent: false });
}
function stageGuest(context: Context, build: string): void {
  assert(build === "browser" || build === "tools", "Unknown staged outer guest");
  const path = context.closure.publicationGuestPaths[build];
  const name = path.split("/").at(-1); assert(name);
  for (const suffix of ["", ".build.json"]) copy(join(context.source, "dist", name + suffix), join(context.root, path + suffix));
}
/** Stage the product dist a smoke variant consumes. Repeats for every variant. */
export function smokeInputs(context: Pick<Context, "source" | "artifact" | "root">, variant: string): void {
  assert(["default", "source-cache", "matrix"].includes(variant));
  const output = join(context.source, "dist"); mkdirSync(output, { recursive: true });
  const split = join(context.artifact, "split/dist");
  for (const file of readdirSync(split)) { const from = join(split, file); if (lstatSync(from).isFile()) restage(from, join(output, file)); }
  const browser = join(context.root, variant === "source-cache" ? "browser/source-cache/bun-browser.wasm" : "browser/default/bun-browser.wasm");
  for (const suffix of ["", ".build.json"]) restage(browser + suffix, join(output, "bun-browser.wasm" + suffix));
  for (const suffix of ["", ".build.json"]) restage(join(context.root, "tools/bun-tools.wasm" + suffix), join(output, "bun-tools.wasm" + suffix));
  if (variant !== "matrix") return;
  const matrix = join(context.artifact, "publication-matrix"); mkdirSync(matrix);
  for (const name of ["bun.wasm", "bun.wasm.build.json", "quickjs.wasm", "bun-jsc.wasm", "bun-jsc.wasm.build.json", "jsc-engine.wasm", "bun-browser.wasm", "bun-browser.wasm.build.json"]) copy(join(output, name), join(matrix, name));
}
/** Product web/tests/browser-engine-interruption.ts nests its scratch under TMPDIR with this prefix. */
const MATRIX_SCRATCH_PREFIX = "bun-wasm-engine-interruption-";
const MATRIX_SCRATCH_CONTRACT = ["mkdtemp(join(scratchRoot, \"bun-wasm-engine-interruption-\"))", "process.env.TMPDIR = scratch;"];
/** machine-fleet: Chromium appends about 45 bytes for its singleton socket. */
export const BROWSER_TMPDIR_LIMIT = 48;
/** Bytes of the effective TMPDIR the product matrix derives from this root. */
export function matrixScratchBytes(root: string): number { return Buffer.byteLength(join(root, `${MATRIX_SCRATCH_PREFIX}XXXXXX`)); }
/** The exact product must still derive its browser TMPDIR as measured above. */
export function validateMatrixScratchContract(source: string): void {
  const runner = readFileSync(join(source, "web/tests/browser-engine-interruption.ts"), "utf8");
  for (const line of MATRIX_SCRATCH_CONTRACT) assert(runner.includes(line), `Product matrix scratch derivation changed: ${line}`);
}
export function checkBrowserTmpRoot(root: string): void {
  assert(isAbsolute(root) && resolve(root) === root, `Browser scratch root is not canonical: ${root}`);
  assert(matrixScratchBytes(root) <= BROWSER_TMPDIR_LIMIT, `Browser scratch root expands past ${BROWSER_TMPDIR_LIMIT} bytes: ${root}`);
  assert.equal(realpathSync(root), root, `Browser scratch root is not a physical path: ${root}`);
}
/** Checks the real directory the product runner created, while it exists. */
export function verifyMatrixScratch(root: string, scratch: string) {
  assert.equal(dirname(scratch), root, `Matrix TMPDIR is outside the browser scratch root: ${scratch}`);
  assert(/^bun-wasm-engine-interruption-[A-Za-z0-9]{6}$/.test(basename(scratch)), `Unexpected matrix TMPDIR: ${scratch}`);
  const bytes = Buffer.byteLength(scratch);
  assert(bytes <= BROWSER_TMPDIR_LIMIT, `Matrix TMPDIR has ${bytes} bytes: ${scratch}`);
  assert.equal(realpathSync(scratch), scratch, `Matrix TMPDIR is not a physical path: ${scratch}`);
  return { root, scratch, bytes, limit: BROWSER_TMPDIR_LIMIT, realpath: scratch };
}
function scratchLine(line: string): string | undefined {
  if (!line.startsWith("{\"resources\":")) return;
  const resources = object(object(JSON.parse(line)).resources);
  return typeof resources.scratch === "string" ? resources.scratch : undefined;
}
function observeMatrixScratch(root: string, scratch: string, child: Pick<ReturnType<typeof spawn>, "kill">) {
  try { return { observed: verifyMatrixScratch(root, scratch), refused: undefined }; }
  catch (refused) { child.kill("SIGTERM"); return { observed: undefined, refused }; }
}
/** The full Chromium/Firefox/WebKit matrix, run with a physically short TMPDIR. */
export async function publicationMatrix(context: Pick<Context, "source" | "artifact" | "root" | "report">, root = process.env.C1_BROWSER_TMPDIR): Promise<void> {
  assert(root, "Missing prepared browser scratch root");
  checkBrowserTmpRoot(root); validateMatrixScratchContract(context.source);
  assert.deepEqual(readdirSync(root), [], "Browser scratch root is not empty");
  const env = { ...process.env, TMPDIR: root, TMP: root, TEMP: root, BUN_WASM_INTERRUPTION_DIST: join(context.artifact, "publication-matrix"),
    ENGINE_INTERRUPTION_OUTPUT: join(context.root, "inputs/publication-matrix.json") };
  const child = spawn(process.execPath, [join(context.source, "web/tests/browser-engine-interruption.ts"), "chromium", "firefox", "webkit"], { cwd: context.source, env, stdio: ["ignore", "pipe", "inherit"] });
  // A recipe stop may signal only this wrapper; the runner owns browser cleanup.
  const terminate = () => { child.kill("SIGTERM"); }; const interrupt = () => { child.kill("SIGINT"); };
  process.on("SIGTERM", terminate); process.on("SIGINT", interrupt);
  const exited = new Promise<number | null>((done, failed) => { child.once("error", failed); child.once("exit", code => done(code)); });
  let observed: ReturnType<typeof verifyMatrixScratch> | undefined; let refused: unknown;
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      process.stdout.write(line + "\n");
      const scratch = observed || refused ? undefined : scratchLine(line);
      if (!scratch) continue;
      ({ observed, refused } = observeMatrixScratch(root, scratch, child));
    }
  } finally { await exited.catch(() => null); process.off("SIGTERM", terminate); process.off("SIGINT", interrupt); }
  const code = await exited;
  if (refused) throw refused;
  assert(observed, "Matrix runner never reported its TMPDIR");
  assert.equal(code, 0, `Publication matrix exited ${code}`);
  const leftovers = readdirSync(root);
  save(join(context.report, "publication-matrix-tmpdir.json"), { ...observed, removedByRunner: !existsSync(observed.scratch), leftovers });
  assert.deepEqual(leftovers, [], "Publication matrix left browser scratch");
}
async function matrixInputs(context: Context): Promise<void> {
  const { prepareGuest }: typeof import("./guest-artifact.ts") = await import(join(context.source, "scripts/guest-artifact.ts"));
  const { verifyPublicationInputs }: typeof import("./guest-acceptance.ts") = await import(join(context.source, "scripts/guest-acceptance.ts"));
  const matrix = join(context.artifact, "publication-matrix");
  const guest = prepareGuest({ kind: "single", core: readFileSync(join(matrix, "bun-browser.wasm")) }, "https://bun-artifacts.shaulavo.dev");
  await verifyPublicationInputs(matrix, guest.descriptor);
}
async function verifyGuests(context: Context, delivery: string): Promise<void> {
  const before = object(json(join(delivery, "inputs/before.json"))); const guests = object(before.guests);
  for (const [build, path] of Object.entries(context.closure.publicationGuestPaths)) {
    const candidate = join(delivery, path); const receipt: unknown = json(candidate + ".build.json");
    context.guest.verifyGuestBuildReceipt(readFileSync(candidate), receipt);
    assert.equal(receipt.sourceManifest.build, build); assert.deepEqual(receipt.sourceManifest.source, context.prepared.source);
    assert.equal(receipt.sourceManifestSha256, object(guests[build]).sourceManifestSha256);
    await context.guest.verifyGuestCompanions(receipt, dirname(candidate));
  }
  const split = object(json(join(delivery, "split/manifest.json"))); const builds = object(json(join(delivery, "split/web/engine-builds.json")));
  context.closure.verifyPublicationBuilds(builds); assert.deepEqual(builds, split.engineBuilds);
  for (const name of context.closure.publicationAssets) {
    const path = name === "bun-browser.wasm" ? context.closure.publicationGuestPaths.browser : name === "bun-tools.wasm" ? context.closure.publicationGuestPaths.tools : `split/dist/${name}`;
    const bytes = readFileSync(join(delivery, path)); assert.equal(identity(join(delivery, path)).sha256, builds[name]);
    assert.deepEqual(Buffer.from(Bun.gunzipSync(readFileSync(join(delivery, "split/web", name + ".gz")))), bytes, `Served gzip differs: ${name}`);
  }
}
export function verifyRetainedBacking(root: string): void {
  const vendor = object(json(join(root, "inputs/vendor-custody-before.json")));
  assert.deepEqual(identity(join(root, "inputs/vendor-bun.bundle")), vendor.bundle, "Retained vendor bundle differs");
  const proof = object(json(join(root, "inputs/vendor-bundle-proof.json")));
  for (const key of ["head", "tree", "bundle"]) assert.deepEqual(proof[key], vendor[key], `Vendor bundle proof differs: ${key}`);
  assert(Array.isArray(vendor.generated));
  for (const entry of vendor.generated) {
    const file = object(entry); assert(typeof file.path === "string" && !isAbsolute(file.path) && !file.path.split("/").includes(".."));
    assert.deepEqual(identity(join(root, "inputs/vendor-generated-codegen", file.path)), { bytes: file.bytes, sha256: file.sha256 }, `Retained vendor codegen differs: ${file.path}`);
  }
  const native = object(json(join(root, "inputs/native-custody-before.json"))); const backing = object(native.backing);
  assert(typeof backing.jsc === "string"); const jsc = backing.jsc; assert(Array.isArray(native.files));
  for (const path of nativeCopies) {
    const original: unknown = native.files.find(value => object(value).path === join(jsc, path)); assert(original, `Missing native custody: ${path}`);
    const target = path === "build/jsc/.bunwasm-inputs" ? ".bunwasm-inputs" : path;
    const file = object(original); assert.deepEqual(identity(join(root, "native/jsc", target)), { bytes: file.bytes, sha256: file.sha256 }, `Retained native evidence differs: ${path}`);
  }
  const admission = object(json(join(root, "inputs/NATIVE-CANDIDATE-ADMISSION.json")));
  const header = object(admission.originalHeaderManifest); assert.equal(admission.newNativeGenerated, false);
  const retainedHeader = identity(join(root, "native/jsc/native-header-manifest.json"));
  assert.deepEqual(retainedHeader, { bytes: header.bytes, sha256: header.sha256 }, "Retained original native header differs");
  const originalHeader = native.files.find(value => object(value).path === header.path); assert(originalHeader);
  assert.deepEqual(retainedHeader, { bytes: object(originalHeader).bytes, sha256: object(originalHeader).sha256 });
}
export function verifyRetainedNetwork(root: string, network: Prepared["network"]): void {
  for (const name of ["artifact", "receipt"] as const) {
    const value = network[name]; authenticated(value);
    assert.deepEqual(identity(join(root, "inputs/network", name === "artifact" ? "preview1-relay.fd3.wasm" : "RECEIPT.json")), { bytes: value.bytes, sha256: value.sha256 }, `Retained fd3 ${name} differs`);
  }
}
function stage(context: Context): void {
  const delivery = join(context.artifact, "delivery"); assert(!existsSync(delivery)); mkdirSync(delivery);
  for (const file of publicationFiles(context.root)) copy(join(context.root, file.path), join(delivery, file.path));
  const split = join(context.artifact, "split"); const manifest = object(json(join(split, "manifest.json"))); assert(Array.isArray(manifest.files));
  const paths = new Set(context.closure.producerArtifactPaths("split").concat(["manifest.json", "hook-cleanup.json"], manifest.files.map(value => {
    const file = object(value); assert(typeof file.path === "string" && !isAbsolute(file.path) && !file.path.split("/").includes(".."));
    assert.deepEqual(identity(join(split, file.path)), { bytes: file.bytes, sha256: file.sha256 }, `Split artifact changed: ${file.path}`); return file.path;
  })));
  for (const path of paths) copy(join(split, path), join(delivery, "split", path));
  for (const name of requiredGates.concat(["stages.json"])) copy(join(context.report, name), join(delivery, "proof", name));
}
async function verify(context: Context): Promise<void> {
  const delivery = join(context.artifact, "delivery");
  verifyPhaseCustody(delivery); verifyGateEvidence(delivery, json(join(delivery, "proof/stages.json"))); verifyShellOrigin(join(delivery, "bash"));
  await verifyGuests(context, delivery);
  assert.deepEqual(vendorCustody(context), json(join(delivery, "inputs/vendor-custody-before.json")));
  assert.deepEqual(nativeCustody(context), json(join(delivery, "inputs/native-custody-before.json")));
  assert.deepEqual(browserCustody(context), json(join(delivery, "inputs/browser-consumer.json")));
  verifyRetainedBacking(delivery);
  verifyRetainedNetwork(delivery, context.prepared.network);
  for (const [name, path] of retainedArchivePaths) {
    const value = context.prepared.archives[name]; authenticated(value);
    assert.deepEqual(identity(join(delivery, path)), { bytes: value.bytes, sha256: value.sha256 }, `Retained release input differs: ${path}`);
  }
  const pinnedShell = context.bash.pinnedBashWeb(join(context.source, "web"));
  const shellGuests = context.bash.verifiedGuests(join(delivery, "bash/native-consumer/dist"), pinnedShell); assert(shellGuests);
  for (const guest of shellGuests) assert.deepEqual(readFileSync(guest.path), readFileSync(join(delivery, "split/web/programs", guest.program)), "Served shell differs from original admitted consumer");
  requirePublicationPayload(delivery, context.closure);
  clean(context);
  const admissionPath = join(delivery, "inputs/ADMISSION.json"); const admission = object(json(admissionPath));
  assert.deepEqual(admission.source, context.prepared.source); assert.equal(admission.parentByteIntake, null);
  writeFileSync(admissionPath, JSON.stringify({ ...admission, builds: json(join(delivery, "split/web/engine-builds.json")), nativeBacking: { jsc: context.prepared.native.jsc, sysroot: context.prepared.native.sysroot }, hook: identity(join(delivery, "split/hook-smoke.json")), publication: identity(join(delivery, "inputs/publication-matrix.json")), producerManifest: identity(join(delivery, "split/manifest.json")) }, null, 2) + "\n");
}
async function context(): Promise<Context> {
  const source = process.env.C1_SOURCE_ROOT; const artifact = process.env.C1_ARTIFACT_ROOT; const report = process.env.BUN_WASM_PRODUCER_REPORT_ROOT; const preparedPath = process.env.C1_PREPARED_INPUTS_JSON;
  assert(source && artifact && report && preparedPath, "Missing prepared publication environment");
  const prepared: Prepared = JSON.parse(readFileSync(preparedPath, "utf8"));
  assert.deepEqual(prepared.source, { head: inputs.source.head, tree: inputs.source.tree }, "Wrong product input tuple");
  assert.equal(git(source, "rev-parse", "HEAD"), inputs.source.head); assert.equal(git(source, "rev-parse", "HEAD^{tree}"), inputs.source.tree);
  // Only the separately pinned product owns these validators. The control tree's
  // older registry must never substitute for the approved product's contract.
  const closure: Closure = await import(join(source, "scripts/producer-closure.ts"));
  const guest: Context["guest"] = await import(join(source, "scripts/guest-build-receipt.ts"));
  const sourceTools: Context["sourceTools"] = await import(join(source, "scripts/guest-source-manifest.ts"));
  const programs: Context["programs"] = await import(join(source, "scripts/guest-core-receipt.ts"));
  const bash: Context["bash"] = await import(join(source, "scripts/bash-web-guests.ts"));
  return { source, artifact, report, root: join(artifact, "publication"), prepared, closure, guest, sourceTools, programs, bash };
}
if (import.meta.main) {
  const current = await context(); const [command, argument] = process.argv.slice(2);
  if (command === "initialize") initialize(current);
  else if (command === "capture" && argument) await capture(current, argument);
  else if (command === "stage-guest" && argument) stageGuest(current, argument);
  else if (command === "smoke-inputs" && argument) smokeInputs(current, argument);
  else if (command === "matrix-inputs") await matrixInputs(current);
  else if (command === "publication-matrix") await publicationMatrix(current);
  else if (command === "stage") stage(current);
  else if (command === "verify") await verify(current);
  else throw new Error("Unknown C1 publication command");
}
