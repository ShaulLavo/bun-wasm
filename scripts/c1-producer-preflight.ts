import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { accessSync, closeSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import inventory from "./c1-producer-inputs.json";
import { preparedEnvironment, sysrootBuildTools } from "./c1-producer-environment.ts";
import { publicationEvidencePaths, validatePublicationEvidence } from "./c1-controller-publication.ts";

export const C1_SOURCE = inventory.source;
export const C1_FD3 = inventory.networkReceipt;
export const C1_TUPLE = inventory.tuple;
export const C1_REQUIRED_SOURCE_PATHS = inventory.requiredSourcePaths;
export const C1_COPIES = inventory.copies;
export interface SourceIdentity { readonly head: string; readonly tree: string }
export interface FileIdentity { readonly path: string; readonly bytes: number; readonly sha256: string }
export interface TreeIdentity extends FileIdentity { readonly files: number }
export interface ToolIdentity extends FileIdentity { readonly name: string }
export interface C1PreflightConfig {
  readonly sourceRoot: string;
  readonly source: SourceIdentity;
  readonly privateRoot: string;
  readonly reportRoot: string;
  readonly artifactRoot: string;
  readonly copies: Readonly<Record<string, TreeIdentity>>;
  readonly runtime: FileIdentity;
  readonly relay: FileIdentity;
  readonly programs: FileIdentity;
  readonly programChecksums: FileIdentity;
  readonly programArchives: readonly FileIdentity[];
  readonly tools: readonly ToolIdentity[];
  readonly helpers: readonly FileIdentity[];
  readonly native: { readonly jsc: string; readonly sdk: string; readonly sysroot: string; readonly shell: string; readonly files: readonly FileIdentity[] };
  readonly guard: { readonly node: FileIdentity; readonly script: FileIdentity };
  readonly command: { readonly executable: FileIdentity; readonly args: readonly string[]; readonly files: readonly FileIdentity[] };
}
export interface C1Policy {
  readonly source: SourceIdentity;
  readonly network: typeof C1_FD3;
  readonly archives: typeof inventory.archives;
  readonly manifest: { readonly bytes: number; readonly sha256: string };
  readonly guardSha256: string;
  readonly controllerTemplateSha256: string;
  readonly toolPaths: (config: C1PreflightConfig) => Readonly<Record<string, string>>;
  readonly publicationEvidence: (native: C1PreflightConfig["native"]) => void;
}
// Tests inject synthetic identities through the typed API. The CLI never reads
// a policy from JSON or environment.
export const C1_POLICY: C1Policy = { source: C1_SOURCE, network: C1_FD3, archives: inventory.archives,
  manifest: { bytes: C1_TUPLE.programManifestBytes, sha256: C1_TUPLE.programManifestSha256 }, guardSha256: inventory.guardSha256, toolPaths: effectiveToolPaths, controllerTemplateSha256: inventory.controllerTemplateSha256, publicationEvidence: validatePublicationEvidence };

export interface C1PreflightResult {
  readonly source: SourceIdentity;
  readonly receipt: FileIdentity;
  readonly artifact: FileIdentity;
  readonly copies: Readonly<Record<string, TreeIdentity>>;
  readonly tools: readonly ToolIdentity[];
}
export function fail(message: string): never { throw new Error(`C1 producer preflight failed: ${message}`); }
export function record(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
export function sha256(bytes: Uint8Array | string): string { return createHash("sha256").update(bytes).digest("hex"); }
const fingerprintBuffer = Buffer.allocUnsafe(1024 * 1024);
export function fileIdentity(path: string): FileIdentity {
  if (!isAbsolute(path) || !existsSync(path) || !statSync(path).isFile()) fail(`missing absolute file ${path}`);
  const fd = openSync(path, "r"); const hash = createHash("sha256"); let bytes = 0;
  try {
    let count: number;
    while ((count = readSync(fd, fingerprintBuffer)) > 0) { hash.update(fingerprintBuffer.subarray(0, count)); bytes += count; }
  } finally { closeSync(fd); }
  return { path, bytes, sha256: hash.digest("hex") };
}

export function assertIdentity(spec: FileIdentity, label: string): FileIdentity {
  const actual = fileIdentity(spec.path);
  if (actual.bytes !== spec.bytes || actual.sha256 !== spec.sha256) fail(`${label} identity mismatch: ${spec.path}`);
  return actual;
}
export function inside(root: string, path: string): boolean {
  const part = relative(root, path);
  return part !== ".." && !part.startsWith("../") && !isAbsolute(part);
}
export function required(root: string, paths: readonly string[]): void {
  for (const path of paths) if (!existsSync(join(root, path))) fail(`missing required input ${join(root, path)}`);
}
export function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root].concat(args), { encoding: "utf8", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" }, maxBuffer: 64 * 1024 * 1024 }).trim();
}
export function validateSourceIdentity(actual: SourceIdentity, expected: SourceIdentity = C1_SOURCE): SourceIdentity {
  if (actual.head !== expected.head || actual.tree !== expected.tree) fail(`source is ${actual.head}/${actual.tree}, expected ${expected.head}/${expected.tree}`);
  return actual;
}
export function sourceIdentity(root: string): SourceIdentity {
  if (git(root, "status", "--porcelain", "--untracked-files=normal")) fail(`source checkout is dirty: ${root}`);
  if (git(root, "submodule", "status", "--recursive").split("\n").some(line => /^[+-U]/.test(line))) fail(`unprepared submodule: ${root}`);
  return { head: git(root, "rev-parse", "HEAD"), tree: git(root, "rev-parse", "HEAD^{tree}") };
}

// Include every file, including nested node_modules fixtures. Git metadata is
// checked separately; build output in a donor is never silently copied.
function treeEntries(root: string, path = ""): string[] {
  return readdirSync(join(root, path)).sort().flatMap(name => treeEntry(root, join(path, name)));
}
function treeEntry(root: string, path: string): string[] {
  if (path.split("/").includes(".git")) return [];
  const full = join(root, path);
  const stat = lstatSync(full);
  if (stat.isSymbolicLink()) {
    const target = readlinkSync(full);
    const resolved = resolve(dirname(full), target);
    if (!inside(root, resolved) || !inside(realpathSync(root), canonicalPath(resolved))) fail(`copy symlink escapes private tree: ${full} -> ${target}`);
    const privateTarget = isAbsolute(target) ? relative(dirname(full), resolved) : target;
    return [`link\0${path}\0${privateTarget}\n`];
  }
  if (stat.isDirectory()) return [`directory\0${path}\n`].concat(treeEntries(root, path));
  if (!stat.isFile()) fail(`unsupported copy input ${full}`);
  const value = fileIdentity(full);
  return [`file\0${path}\0${stat.mode & 0o777}\0${value.bytes}\0${value.sha256}\n`];
}
export function treeIdentity(path: string, selection?: readonly string[]): TreeIdentity {
  if (!isAbsolute(path) || !existsSync(path) || !lstatSync(path).isDirectory()) fail(`missing absolute dependency directory ${path}`);
  const entries = selection ? selection.flatMap(entry => treeEntry(path, entry)) : treeEntries(path);
  return { path, files: entries.filter(line => line.startsWith("file\0") || line.startsWith("link\0")).length,
    bytes: entries.reduce((total, line) => total + (line.startsWith("file\0") ? Number(line.split("\0")[3]) : 0), 0), sha256: sha256(entries.join("")) };
}
export function copyTreeIdentity(name: string, path: string): TreeIdentity {
  return treeIdentity(path, name === "tools" ? inventory.copySelections.tools : undefined);
}
function validateTree(value: TreeIdentity, label: string): TreeIdentity {
  const actual = copyTreeIdentity(label, value.path);
  if (actual.sha256 !== value.sha256 || actual.bytes !== value.bytes || actual.files !== value.files) fail(`${label} tree identity mismatch: ${value.path}`);
  return actual;
}
export function validateTools(label: string, values: readonly ToolIdentity[]): void {
  if (!values.length) fail(`${label} inventory is missing`);
  for (const value of values) { assertIdentity(value, `${label} ${value.name}`); executable(value.path); }
}
export function executable(path: string): void {
  if (!isAbsolute(path)) fail(`command must be absolute: ${path}`);
  try { accessSync(path, constants.X_OK); } catch { fail(`command is not executable: ${path}`); }
}
function exactNames(actual: readonly string[], expected: readonly string[], label: string): void {
  if (new Set(actual).size !== actual.length || actual.toSorted().join("\0") !== expected.toSorted().join("\0")) fail(`${label} inventory must contain exactly: ${expected.join(", ")}`);
}

export function authenticateReceipt(bytes: Uint8Array, policy = C1_POLICY): { receipt: FileIdentity; artifact: FileIdentity } {
  const pin = policy.network;
  const receipt = { path: pin.receiptPath, bytes: bytes.byteLength, sha256: sha256(bytes) };
  if (receipt.bytes !== pin.receiptBytes || receipt.sha256 !== pin.receiptSha256) fail("Network receipt identity mismatch");
  const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (!record(value) || value.owner !== pin.owner || value.kind !== pin.kind || !record(value.artifact) || !record(value.fd3Contract)) fail("Network receipt owner, kind or contract mismatch");
  const contract = value.fd3Contract;
  if (contract.fd !== 3 || contract.stdin !== "unused" || JSON.stringify(contract.argv) !== "[]" || JSON.stringify(contract.env) !== "{}"
    || contract.guestSendsAndExpects !== "waffle echo\\n" || contract.stdoutBytes !== 12 || contract.observesEof !== true || contract.exitCode !== 0
    || contract.guestDialHost !== null || contract.guestDialPort !== null || contract.launcher !== "page-owned launcher already connects fd 3") fail("Network fd3 contract mismatch");
  const artifact = value.artifact;
  if (artifact.path !== pin.artifactPath || artifact.bytes !== pin.artifactBytes || artifact.sha256 !== pin.artifactSha256
    || artifact.validWebAssembly !== true || artifact.embeddedContractBytes !== 12 || artifact.embeddedContractUtf8 !== "waffle echo\\n") fail("Network artifact contract mismatch");
  return { receipt, artifact: { path: artifact.path, bytes: artifact.bytes, sha256: artifact.sha256 } };
}
export function validateReceipt(bytes: Uint8Array = readFileSync(C1_FD3.receiptPath), policy = C1_POLICY): { receipt: FileIdentity; artifact: FileIdentity } {
  const result = authenticateReceipt(bytes, policy);
  assertIdentity(result.artifact, "Network fd3 artifact");
  return result;
}

export function validateBunPatchSeries(product: string, bun: string): void {
  const script = readFileSync(join(product, "scripts/sync-bun.sh"), "utf8");
  const base = /^BUN_COMMIT=([a-f0-9]{40})$/m.exec(script)?.[1];
  if (!base) fail("Bun base pin missing from maintained sync contract");
  sourceIdentity(bun);
  const scratch = mkdtempSync(join(tmpdir(), "bun-wasm-c1-patch-check-"));
  try { checkPatchedTree(product, bun, base, scratch); }
  finally { rmSync(scratch, { recursive: true, force: true }); }
}
function checkPatchedTree(product: string, bun: string, base: string, scratch: string): void {
  const objects = join(scratch, "objects"); mkdirSync(objects);
  const sharedObjects = resolve(bun, git(bun, "rev-parse", "--git-path", "objects"));
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_INDEX_FILE: join(scratch, "index"), GIT_OBJECT_DIRECTORY: objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: sharedObjects };
  const command = (args: string[]) => execFileSync("git", ["-C", bun].concat(args), { env, encoding: "utf8" }).trim();
  command(["read-tree", base]);
  for (const patch of readdirSync(join(product, "patches/bun")).filter(name => name.endsWith(".patch")).sort()) {
    command(["apply", "--cached", "--whitespace=nowarn", join(product, "patches/bun", patch)]);
  }
  if (command(["write-tree"]) !== git(bun, "rev-parse", "HEAD^{tree}")) fail("Bun tree differs from the product patch series");
}
function validateDependencies(config: C1PreflightConfig): void {
  exactNames(Object.keys(config.copies), Object.keys(C1_COPIES), "copy");
  const bun = config.copies.bun; const boring = config.copies.boringssl;
  if (!bun || !boring) fail("Bun or BoringSSL copy source missing");
  required(bun.path, inventory.bunPaths); required(boring.path, inventory.boringsslPaths);
  if (!lstatSync(join(bun.path, ".git")).isDirectory() || existsSync(join(bun.path, ".git/commondir"))
    || existsSync(join(bun.path, ".git/objects/info/alternates")) || existsSync(join(bun.path, ".git/gitdir"))) fail("Bun donor must have independent Git metadata");
  validateBunPatchSeries(config.sourceRoot, bun.path);
  const map = (path: string) => inside(join(config.sourceRoot, "vendor/bun"), path) ? join(bun.path, relative(join(config.sourceRoot, "vendor/bun"), path)) : path;
  cargoPathDependencies(join(bun.path, "Cargo.toml"), new Set(), map);
  cargoPathDependencies(join(config.sourceRoot, "Cargo.toml"), new Set(), map);
  for (const [name, value] of Object.entries(config.copies)) validateTree(value, name);
  const dependencies: readonly (readonly [string, string])[] = [["rootDependencies", ""], ["webDependencies", "web"], ["sandboxDependencies", "sandbox"]];
  for (const [name, directory] of dependencies) validateDependencyManifest(config, name, directory);
}
function validateDependencyManifest(config: C1PreflightConfig, name: string, directory: string): void {
  const copy = config.copies[name];
  if (!copy) fail(`missing ${name}`);
  for (const file of ["package.json", "bun.lock"]) {
    if (fileIdentity(join(dirname(copy.path), file)).sha256 !== fileIdentity(join(config.sourceRoot, directory, file)).sha256) fail(`${name} frozen dependency source differs from product ${file}`);
  }
}
function validateArchives(config: C1PreflightConfig, policy: C1Policy): void {
  assertIdentity(config.runtime, "runtime"); assertIdentity(config.relay, "relay"); assertIdentity(config.programs, "program manifest");
  assertIdentity(config.programChecksums, "program checksums");
  if (config.runtime.bytes !== policy.archives.runtimeBytes || config.runtime.sha256 !== policy.archives.runtimeSha256
    || config.relay.bytes !== policy.archives.relayBytes || config.relay.sha256 !== policy.archives.relaySha256
    || config.programs.bytes !== policy.manifest.bytes || config.programs.sha256 !== policy.manifest.sha256) fail("archives differ from admitted C1 tuple");
  const programs: unknown = JSON.parse(readFileSync(config.programs.path, "utf8"));
  if (!record(programs) || programs.schema !== C1_TUPLE.programManifestSchema || programs.tag !== C1_TUPLE.programs
    || !record(programs.runtime) || programs.runtime.waffleHostInterface !== C1_TUPLE.hostInterface || !Array.isArray(programs.packages)) fail("program manifest contract mismatch");
  const expectedChecksums = programs.packages.map(pkg => {
    if (!record(pkg) || typeof pkg.filename !== "string" || typeof pkg.sha256 !== "string") fail("invalid program checksum entry");
    return `${pkg.sha256}  ${pkg.filename}\n`;
  }).join("");
  if (readFileSync(config.programChecksums.path, "utf8") !== expectedChecksums) fail("program checksum receipt differs from admitted manifest");
  const files = new Map(config.programArchives.map(value => [value.path.split("/").at(-1), value]));
  for (const pkg of programs.packages) validateProgramArchive(pkg, files);
  if (files.size !== programs.packages.length || config.programArchives.length !== files.size) fail("program archive inventory differs from manifest");
}
function validateProgramArchive(pkg: unknown, files: ReadonlyMap<string | undefined, FileIdentity>): void {
  if (!record(pkg) || typeof pkg.filename !== "string" || typeof pkg.bytes !== "number" || typeof pkg.sha256 !== "string") fail("malformed program archive contract");
  const file = files.get(pkg.filename);
  if (!file || file.bytes !== pkg.bytes || file.sha256 !== pkg.sha256) fail(`missing or mismatched program archive ${pkg.filename}`);
  assertIdentity(file, `program archive ${pkg.filename}`);
}
function validateHelpers(config: C1PreflightConfig): void {
  exactNames(config.helpers.map(value => relative(config.sourceRoot, value.path)), inventory.requiredHelpers, "source helper");
  for (const value of config.helpers) assertIdentity(value, "source helper");
}
function unclaimed(config: C1PreflightConfig, claimed: boolean): void {
  const roots = [config.artifactRoot, config.privateRoot].concat(claimed ? [] : [config.reportRoot]);
  if (claimed && process.env.BUN_WASM_PRODUCER_REPORT_ROOT !== config.reportRoot) fail("outer guard report does not match the configuration");
  for (const root of roots) {
    if (!isAbsolute(root) || root === "/" || lstatSync(root, { throwIfNoEntry: false })) fail(`fresh root already exists or is invalid: ${root}`);
    if (!existsSync(dirname(root))) fail(`fresh root parent missing: ${dirname(root)}`);
    if (inside(root, config.sourceRoot) || inside(config.sourceRoot, root)) fail(`fresh root overlaps product checkout: ${root}`);
  }
  for (const root of roots) if (roots.some(other => root !== other && inside(root, other))) fail("fresh roots overlap");
  const protectedRoots = [config.sourceRoot, config.native.jsc, config.native.sdk, config.native.sysroot, config.native.shell, dirname(C1_FD3.receiptPath)].concat(Object.values(config.copies).map(value => value.path));
  for (const root of roots) if (protectedRoots.some(input => inside(input, root) || inside(root, input))) fail(`fresh root overlaps an input: ${root}`);
  for (const path of ["dist", "web/dist"]) if (lstatSync(join(config.sourceRoot, path), { throwIfNoEntry: false })) fail(`product output already exists: ${path}`);
  for (const [name, path] of Object.entries(C1_COPIES)) {
    if (!inventory.privateCopies.includes(name) && lstatSync(join(config.sourceRoot, path), { throwIfNoEntry: false })) fail(`product private destination already exists: ${path}`);
  }
}
export function validateLaunchCommands(config: C1PreflightConfig, policy = C1_POLICY): void {
  assertIdentity(config.guard.node, "guard Node"); executable(config.guard.node.path);
  const ready = execFileSync(config.guard.node.path, ["--input-type=module", "-e", 'if(Number(process.versions.node?.split(".")[0]??0)<24||typeof process.execve!=="function")process.exit(1);process.stdout.write("node-execve-ready")'], { encoding: "utf8" });
  if (ready !== "node-execve-ready") fail("guard needs Node 24 or later with POSIX execve");
  assertIdentity(config.guard.script, "PR458 guard");
  if (config.guard.script.sha256 !== policy.guardSha256) fail("guard is not the preserved PR458 implementation");
  assertIdentity(config.command.executable, "guard absolute command"); executable(config.command.executable.path);
  if (config.command.files.length !== 1 || config.command.args.length !== 1 || config.command.files[0]?.path !== config.command.args[0]
    || config.command.files[0]?.sha256 !== policy.controllerTemplateSha256) fail("external controller must be the pinned unit3 template; guarded preparation adapts its setup");
  for (const value of config.command.files) assertIdentity(value, "external controller/preparer");
}

// Policy does not come from JSON or environment. The source and release cohort
// are fixed here; the JSON config only supplies locations and pinned identities.
export function validateC1Preflight(config: C1PreflightConfig, bytes: Uint8Array = readFileSync(C1_FD3.receiptPath), policy = C1_POLICY, claimed = false): C1PreflightResult {
  validateSourceIdentity(config.source, policy.source); validateSourceIdentity(sourceIdentity(config.sourceRoot), policy.source);
  unclaimed(config, claimed);
  required(config.sourceRoot, C1_REQUIRED_SOURCE_PATHS);
  validateHelpers(config);
  exactNames(config.tools.map(value => value.name), inventory.requiredToolchain, "toolchain");
  validateTools("toolchain", config.tools);
  const effective = policy.toolPaths(config);
  for (const tool of config.tools) if (!effective[tool.name] || realpathSync(tool.path) !== realpathSync(effective[tool.name]!)) fail(`tool does not match the producer selection: ${tool.name}`);
  validateLaunchCommands(config, policy);
  const network = validateReceipt(bytes, policy);
  validateArchives(config, policy);
  validateDependencies(config);
  validateNative(config, policy);
  validateNativeContract(config);
  return { source: config.source, ...network, copies: config.copies, tools: config.tools };
}

function parseFile(value: unknown): FileIdentity {
  if (!record(value) || typeof value.path !== "string" || !isAbsolute(value.path) || typeof value.bytes !== "number" || !Number.isSafeInteger(value.bytes) || value.bytes < 1
    || typeof value.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(value.sha256)) fail("invalid pinned file identity");
  return { path: value.path, bytes: value.bytes, sha256: value.sha256 };
}
function parseFiles(value: unknown): FileIdentity[] {
  if (!Array.isArray(value)) fail("file inventory missing");
  return value.map(parseFile);
}
function parseTree(value: unknown): TreeIdentity {
  const file = parseFile(value);
  if (!record(value) || typeof value.files !== "number" || !Number.isSafeInteger(value.files) || value.files < 1) fail("invalid dependency tree inventory");
  return { ...file, files: value.files };
}
function absolute(value: unknown): string {
  if (typeof value !== "string" || !isAbsolute(value) || resolve(value) !== value) fail("expected canonical absolute path");
  return value;
}
export function parseC1PreflightConfig(value: unknown): C1PreflightConfig {
  if (!record(value) || !record(value.source) || typeof value.source.head !== "string" || typeof value.source.tree !== "string"
    || !record(value.copies) || !Array.isArray(value.tools) || !record(value.native) || !record(value.guard) || !record(value.command)
    || !Array.isArray(value.command.args) || !value.command.args.every(arg => typeof arg === "string")) fail("incomplete C1 pre-claim configuration");
  const tools = value.tools.map(item => {
    if (!record(item) || typeof item.name !== "string") fail("invalid tool inventory");
    return { ...parseFile(item), name: item.name };
  });
  return { sourceRoot: absolute(value.sourceRoot), source: { head: value.source.head, tree: value.source.tree },
    privateRoot: absolute(value.privateRoot), reportRoot: absolute(value.reportRoot), artifactRoot: absolute(value.artifactRoot),
    copies: Object.fromEntries(Object.entries(value.copies).map(([name, copy]) => [name, parseTree(copy)])),
    runtime: parseFile(value.runtime), relay: parseFile(value.relay), programs: parseFile(value.programs), programChecksums: parseFile(value.programChecksums), programArchives: parseFiles(value.programArchives), tools, helpers: parseFiles(value.helpers),
    native: { jsc: absolute(value.native.jsc), sdk: absolute(value.native.sdk), sysroot: absolute(value.native.sysroot), shell: absolute(value.native.shell), files: parseFiles(value.native.files) },
    guard: { node: parseFile(value.guard.node), script: parseFile(value.guard.script) },
    command: { executable: parseFile(value.command.executable), args: value.command.args, files: parseFiles(value.command.files) } };
}

// Native validation uses the same required paths and original receipts as the
// maintained producer. It does not regenerate, repair or relabel any receipt.
function validateNative(config: C1PreflightConfig, policy: C1Policy): void {
  const n = config.native;
  required(n.jsc, inventory.jscPaths); required(n.sdk, inventory.sdkPaths); required(n.sysroot, inventory.sysrootPaths);
  required(n.shell, ["bash-web-guests.json", "bash-web-shell.wasm", "bash-web-env.wasm"]);
  for (const value of n.files) assertIdentity(value, "native backing");
  const covered = new Set(n.files.map(value => value.path));
  const requiredFiles = inventory.jscPaths.filter(path => path !== "webkit/.git").map(path => join(n.jsc, path))
    .concat([join(n.sdk, "VERSION"), join(n.sysroot, "bun-wasm-sysroot.json"), join(n.sysroot, "lib/wasm32-wasip1/libc.a"), join(n.shell, "bash-web-guests.json")], publicationEvidencePaths(n));
  for (const path of requiredFiles) if (!covered.has(path)) fail(`native backing identity omitted: ${path}`);
  validateJscArtifacts(n.jsc);
  validateJscCompilerPaths(config);
  validateSysroot(config);
  validateShell(n.shell, config.sourceRoot);
  policy.publicationEvidence(n);
}
function validateJscArtifacts(root: string): void {
  const rows = readFileSync(join(root, ".bunwasm-artifacts"), "utf8").trim().split("\n");
  const requiredArchives = inventory.jscPaths.filter(path => path.endsWith(".a") || ["jsc.wasm", "build/jsc/CMakeCache.txt", "build/jsc/compile_commands.json", "build/jsc/cmakeconfig.h"].includes(path));
  const paths = new Set<string>();
  for (const row of rows) {
    const match = /^([a-f0-9]{64})  (\/.*)$/.exec(row);
    if (!match?.[1] || !match[2] || !inside(root, match[2])) fail("invalid original JSC artifact receipt");
    if (fileIdentity(match[2]).sha256 !== match[1]) fail(`JSC archive receipt mismatch: ${match[2]}`);
    paths.add(relative(root, match[2]));
  }
  exactNames(Array.from(paths), requiredArchives, "JSC original artifact");
  if (!readFileSync(join(root, "build/jsc/lib/libWTF.a")).includes(Buffer.from("BUN_WASM_STACK_KIB"))) fail("JSC StackBounds budget missing");
}
function validateSysroot(config: C1PreflightConfig): void {
  const receipt: unknown = JSON.parse(readFileSync(join(config.native.sysroot, "bun-wasm-sysroot.json"), "utf8"));
  const pin: unknown = JSON.parse(readFileSync(join(config.sourceRoot, "scripts/waffle-release-inputs.json"), "utf8"));
  if (!record(receipt) || "profile" in receipt || !record(pin) || !record(pin.files)) fail("invalid split sysroot or runtime input receipt");
  const runtimeFiles = pin.files;
  if (!Array.isArray(receipt.tools)) fail("sysroot original toolchain receipts missing");
  for (const value of receipt.tools) {
    if (!record(value) || typeof value.path !== "string" || typeof value.sha256 !== "string") fail("invalid sysroot toolchain receipt");
    if (fileIdentity(value.path).sha256 !== value.sha256) fail(`original sysroot tool changed: ${value.path}`);
  }
  if (receipt.builderSha256 !== runtimeFiles["scripts/build-wasi-libc.sh"] || receipt.patchSha256 !== runtimeFiles["patches/wasi-libc/preopen-scan.patch"]
    || receipt.libcSha256 !== fileIdentity(join(config.native.sysroot, "lib/wasm32-wasip1/libc.a")).sha256
    || receipt.sdkVersion !== readFileSync(join(config.native.sdk, "VERSION"), "utf8")) fail("sysroot receipt differs from builder, patch, libc or SDK");
  validateSysrootReuse(config);
}
export function validateSysrootReuse(config: C1PreflightConfig, environment = preparedEnvironment(config)): void {
  const tools = config.copies.tools;
  const bun = config.tools.find(tool => tool.name === "bun");
  if (!tools || !bun) fail("sysroot reuse tools missing");
  const source = `
import { readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const { wasiSysrootInputs } = await import(pathToFileURL(${JSON.stringify(join(config.sourceRoot, "scripts/build-wasi-sysroot.ts"))}).href);
const sdk = ${JSON.stringify(config.native.sdk)};
const output = ${JSON.stringify(config.native.sysroot)};
const release = JSON.parse(await readFile(${JSON.stringify(join(config.sourceRoot, "scripts/waffle-release-inputs.json"))}, 'utf8'));
const waffle = join(${JSON.stringify(tools.path)}, 'waffle-native', release.sourceCommit, release.packagePath);
const inputs = await wasiSysrootInputs({waffle, sdk});
const libcSha256 = new Bun.CryptoHasher('sha256').update(await Bun.file(join(output, 'lib/wasm32-wasip1/libc.a')).arrayBuffer()).digest('hex');
const receipt = JSON.parse(await readFile(join(output, 'bun-wasm-sysroot.json'), 'utf8'));
if (JSON.stringify(receipt) !== JSON.stringify({...inputs, libcSha256})) throw new Error('maintained sysroot reuse receipt differs under prepared environment');
for (const entry of inputs.sdkOverlays) {
  if (await realpath(join(output, entry.path)) !== entry.target) throw new Error('maintained sysroot overlay differs: ' + entry.path);
}
process.stdout.write('maintained-sysroot-reuse-verified');
`;
  const verified = execFileSync(bun.path, ["--eval", source], { cwd: config.sourceRoot, env: environment, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (verified !== "maintained-sysroot-reuse-verified") fail("maintained sysroot reuse check did not complete");
}
function validateShell(root: string, product: string): void {
  const pkg: unknown = JSON.parse(readFileSync(join(product, "web/package.json"), "utf8"));
  const receipt: unknown = JSON.parse(readFileSync(join(root, "bash-web-guests.json"), "utf8"));
  if (!record(pkg) || !record(pkg.dependencies) || !record(receipt) || typeof receipt.bashWeb !== "string" || !record(receipt.guests)
    || typeof pkg.dependencies["bash-web"] !== "string" || !pkg.dependencies["bash-web"].endsWith(receipt.bashWeb)) fail("shell source pin mismatch");
  for (const key of ["shell-engine.wasm", "env.wasm"]) {
    const item = receipt.guests[key];
    if (!record(item) || typeof item.file !== "string" || !["bash-web-shell.wasm", "bash-web-env.wasm"].includes(item.file)
      || typeof item.bytes !== "number" || typeof item.sha256 !== "string") fail("invalid shell guest receipt");
    assertIdentity({ path: join(root, item.file), bytes: item.bytes, sha256: item.sha256 }, `shell ${key}`);
  }
}

function cargoPathDependencies(manifest: string, visited: Set<string>, map: (path: string) => string): void {
  const path = realpathSync(map(manifest));
  if (visited.has(path)) return;
  visited.add(path);
  const value: unknown = Bun.TOML.parse(readFileSync(path, "utf8"));
  if (!record(value)) fail(`invalid Cargo manifest: ${path}`);
  for (const table of ["dependencies", "build-dependencies", "dev-dependencies", "patch", "target"]) cargoTable(value[table], dirname(path), visited, map);
  if (record(value.workspace)) cargoTable(value.workspace.dependencies, dirname(path), visited, map);
  if (record(value.workspace) && Array.isArray(value.workspace.members)) {
    for (const member of value.workspace.members) cargoMember(member, dirname(path), visited, map);
  }
}
function cargoTable(value: unknown, root: string, visited: Set<string>, map: (path: string) => string): void {
  if (!record(value)) return;
  if (typeof value.path === "string") {
    const manifest = map(resolve(root, value.path, "Cargo.toml"));
    if (!existsSync(manifest)) fail(`missing Cargo path dependency ${manifest}`);
    cargoPathDependencies(manifest, visited, map);
  }
  for (const child of Object.values(value)) cargoTable(child, root, visited, map);
}
function cargoMember(member: unknown, root: string, visited: Set<string>, map: (path: string) => string): void {
  if (typeof member !== "string") fail("invalid Cargo workspace member");
  if (member.endsWith("/*")) {
    const parent = join(root, member.slice(0, -2));
    for (const child of readdirSync(parent)) visitCargoMember(join(parent, child, "Cargo.toml"), visited, map);
    return;
  }
  if (member.includes("*")) fail(`unsupported Cargo member glob ${member}`);
  cargoPathDependencies(join(root, member, "Cargo.toml"), visited, map);
}

function visitCargoMember(manifest: string, visited: Set<string>, map: (path: string) => string): void {
  if (existsSync(manifest)) cargoPathDependencies(manifest, visited, map);
}

function validateNativeContract(config: C1PreflightConfig): void {
  const tools = config.copies.tools;
  const rust = config.copies.rustup;
  if (!tools || !rust) fail("private toolchain sources are missing");
  const pin: unknown = JSON.parse(readFileSync(join(config.sourceRoot, "scripts/waffle-release-inputs.json"), "utf8"));
  if (!record(pin) || typeof pin.sourceCommit !== "string" || typeof pin.packagePath !== "string" || !record(pin.files)) fail("invalid maintained Waffle native input contract");
  const native = join(tools.path, "waffle-native", pin.sourceCommit, pin.packagePath);
  for (const [path, hash] of Object.entries(pin.files)) if (fileIdentity(join(native, path)).sha256 !== hash) fail(`released Waffle native source mismatch: ${path}`);
  const rustTool = config.tools.find(tool => tool.name === "rustc");
  if (!rustTool) fail("missing pinned Rust compiler");
  const root = execFileSync(rustTool.path, ["--print", "sysroot"], { encoding: "utf8" }).trim();
  required(root, ["lib/rustlib/src/rust/library/Cargo.toml", "lib/rustlib/wasm32-wasip1/lib"]);
  if (!inside(rust.path, root)) fail("active Rust toolchain is outside the explicit private copy source");
  // Only read-only identity helpers, never the producer, compiler, preparer or
  // guest. jsc_inputs_hash itself has no setup/repair step.
  const current = execFileSync("/usr/bin/bash", ["-euo", "pipefail", "-c", 'source "$1/jsc/common.sh"; jsc_inputs_hash', "c1-jsc-input-check", config.sourceRoot], {
    encoding: "utf8", env: { ...process.env, JSC_BUILD_DIR: config.native.jsc, WASI_SDK_PATH: config.native.sdk, BUN_WASM_SYSROOT: config.native.sysroot },
  }).trim();
  if (current !== readFileSync(join(config.native.jsc, "build/jsc/.bunwasm-inputs"), "utf8").trim()) fail("JSC original input stamp differs from product source/environment; no native rebuild is authorized by preflight");
  validateWebkit(config);
}
function validateWebkit(config: C1PreflightConfig): void {
  const root = join(config.native.jsc, "webkit");
  const script = readFileSync(join(config.sourceRoot, "jsc/common.sh"), "utf8");
  const pin = /^WEBKIT_COMMIT=([a-f0-9]{40})$/m.exec(script)?.[1];
  if (!pin || git(root, "rev-parse", "HEAD") !== pin || git(root, "ls-files", "--others", "--exclude-standard")) fail("WebKit original source identity mismatch");
  const scratch = mkdtempSync(join(tmpdir(), "bun-wasm-c1-webkit-check-"));
  try { checkWebkitPatch(config, root, pin, scratch); }
  finally { rmSync(scratch, { recursive: true, force: true }); }
}
function checkWebkitPatch(config: C1PreflightConfig, root: string, pin: string, scratch: string): void {
  const objects = join(scratch, "objects"); mkdirSync(objects);
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_INDEX_FILE: join(scratch, "index"), GIT_OBJECT_DIRECTORY: objects,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: resolve(root, git(root, "rev-parse", "--git-path", "objects")) };
  const command = (args: string[]) => execFileSync("git", ["-C", root].concat(args), { env, encoding: "utf8" }).trim();
  command(["read-tree", pin]); command(["apply", "--cached", join(config.sourceRoot, "jsc/webkit-wasi.patch")]);
  const expected = command(["write-tree"]);
  const originalIndex = resolve(root, git(root, "rev-parse", "--git-path", "index"));
  execFileSync("git", ["-C", root, "diff", "--quiet", expected, "--"], {
    env: { ...env, GIT_INDEX_FILE: originalIndex }, encoding: "utf8",
  });
}

function validateJscCompilerPaths(config: C1PreflightConfig): void {
  const database: unknown = JSON.parse(readFileSync(join(config.native.jsc, "build/jsc/compile_commands.json"), "utf8"));
  if (!Array.isArray(database)) fail("invalid JSC compiler database");
  const entry: unknown = database.find(row => record(row) && typeof row.file === "string" && row.file.endsWith("/jsc.cpp"));
  if (!record(entry) || typeof entry.command !== "string" || typeof entry.directory !== "string") fail("JSC helper compilation profile missing");
  const words = entry.command.split(/\s+/);
  const roots = [config.native.jsc, config.native.sdk, config.native.sysroot].map(path => realpathSync(path));
  for (let index = 1; index < words.length; index++) {
    const word = words[index];
    const separate = word !== undefined && ["-I", "-isystem", "-iquote", "-include"].includes(word);
    const path = separate ? words[++index] : word?.startsWith("-I") ? word.slice(2) : undefined;
    if (separate && !path) fail("JSC compiler header argument missing");
    if (path) validateCompilerPath(resolve(entry.directory, path), roots, word === "-include");
  }
}
function validateCompilerPath(path: string, roots: readonly string[], requiredFile: boolean): void {
  const physical = canonicalPath(path);
  if (!roots.some(root => inside(root, physical))) fail(`JSC compiler header escapes native backing: ${path}`);
  if (requiredFile && !existsSync(path)) fail(`required JSC compiler header missing: ${path}`);
}

function canonicalPath(path: string): string {
  let ancestor = path;
  while (!existsSync(ancestor) && dirname(ancestor) !== ancestor) ancestor = dirname(ancestor);
  return resolve(realpathSync(ancestor), relative(ancestor, path));
}

function effectiveToolPaths(config: C1PreflightConfig): Readonly<Record<string, string>> {
  for (const key of ["RUSTC_WRAPPER", "RUSTC_WORKSPACE_WRAPPER", "BUNWASM_JS_OVERRIDE_DIR", "RUSTFLAGS", "CARGO_ENCODED_RUSTFLAGS", "RUSTUP_TOOLCHAIN", "BUN_WASM_LAUNCHER", "BUN_WASM_LAUNCHER_RECEIPT"]) {
    if (process.env[key] !== undefined && process.env[key] !== "") fail(`unsupported producer input override: ${key}`);
  }
  if (process.env.BUNWASM_BORINGSSL_SOURCE && resolve(process.env.BUNWASM_BORINGSSL_SOURCE) !== join(config.sourceRoot, "vendor/boringssl")) fail("BoringSSL override differs from private product input");
  if (process.env.BUN_CODEGEN_DIR && resolve(process.env.BUN_CODEGEN_DIR) !== join(config.sourceRoot, "vendor/bun/build/debug/codegen")) fail("Bun codegen override differs from private product input");
  if (process.env.WASI_SDK && realpathSync(process.env.WASI_SDK) !== realpathSync(config.native.sdk)) fail("WASI_SDK differs from the native SDK");
  const which = (name: string) => { const path = Bun.which(name); if (!path) fail(`missing active tool ${name}`); return path; };
  const selected = (name: string) => execFileSync(which("rustup"), ["which", name], { cwd: config.sourceRoot, encoding: "utf8" }).trim();
  const rustc = selected("rustc");
  const root = execFileSync(rustc, ["--print", "sysroot"], { encoding: "utf8" }).trim();
  const host = /^host: (.+)$/m.exec(execFileSync(rustc, ["-vV"], { encoding: "utf8" }))?.[1];
  if (!host) fail("missing active Rust host identity");
  const paths: Record<string, string> = { rustc, cargo: selected("cargo"), "rust-lld": join(root, "lib/rustlib", host, "bin/rust-lld"), bun: process.execPath, ...sysrootBuildTools(config) };
  for (const name of inventory.requiredToolchain) {
    if (paths[name]) continue;
    paths[name] = ["clang", "clang++", "llvm-ar", "wasm-ld"].includes(name) ? join(config.native.sdk, "bin", name) : which(name);
  }
  for (const [key, name] of [["RUSTC", "rustc"], ["GUEST_CARGO", "cargo"], ["CARGO_TARGET_WASM32_WASIP1_LINKER", "rust-lld"]]) {
    const path = process.env[key!];
    if (path && realpathSync(path) !== realpathSync(paths[name!]!)) fail(`${key} differs from the active pinned toolchain`);
  }
  return paths;
}
