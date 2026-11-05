import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import inventory from "./c1-producer-inputs.json";
import { preparedEnvironment, sysrootBuildTools } from "./c1-producer-environment.ts";
import { C1_COPIES, executable, fail, fileIdentity, git, inside, type C1PreflightConfig } from "./c1-producer-preflight.ts";
import { inputCommand } from "./c1-producer-process.ts";

/**
 * Every controller recipe runs after the product's own env.sh, as CI and the
 * product build scripts do. Producer and publication captures then record the
 * same environment as the recipes that build the guests: env.sh restores the
 * target Rust flags the prepared environment scrubs. Repeated sourcing is
 * idempotent; the pre-claim probe proves that on the staged inputs.
 */
export const RECIPE_PRELUDE = "source ./env.sh\n";
export function sourcedRecipe(command: string): string {
  return RECIPE_PRELUDE + command;
}
// The controller's first mandatory recipe. The prepared controller and the
// pre-claim proof both build it from these strings, so they cannot drift.
export const NATIVE_ENTRY_PREFIX = "source jsc/common.sh; check_jsc_inputs_stamp; ";
export const NATIVE_ENTRY_SUFFIX = " scripts/build-wasi-sysroot.ts";
/** Python's shlex.quote, which the controller applies to the Bun path. */
function shellQuote(value: string): string {
  if (value === "") return "''";
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", `'"'"'`)}'`;
}
export function nativeEntryCommand(bun: string): string {
  return NATIVE_ENTRY_PREFIX + shellQuote(bun) + NATIVE_ENTRY_SUFFIX;
}

const BWRAP = "/usr/bin/bwrap";
/**
 * Kernel-enforced read-only view at the producer's real paths. Only the private
 * root is writable. JSC root writes (check_jsc_webkit_tree's temporary index) and
 * Git objects land in discarded overlays; the WebKit worktree and index stay the
 * original files. Product copies are mounted where the claimed producer puts them.
 * There is no network, so a missing pinned input cannot be downloaded.
 */
export function sandboxArguments(config: C1PreflightConfig, productInputs: string, command: readonly string[]): string[] {
  const overlay = (path: string) => ["--overlay-src", path, "--tmp-overlay", path];
  const webkit = join(config.native.jsc, "webkit");
  const objects = join(webkit, ".git/objects");
  const webkitMounts = existsSync(objects) ? ["--ro-bind", webkit, webkit].concat(overlay(objects)) : [];
  const copies = Object.entries(C1_COPIES).filter(([name]) => !inventory.privateCopies.includes(name))
    .flatMap(([, path]) => ["--ro-bind", join(productInputs, path), join(config.sourceRoot, path)]);
  return ["--die-with-parent", "--unshare-net", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--bind", config.privateRoot, config.privateRoot]
    .concat(overlay(config.native.jsc), webkitMounts, overlay(config.sourceRoot), copies, ["--chdir", config.sourceRoot, "--"], command);
}

// Exactly what product build-wasi-sysroot.ts compares at line 72, with the same
// Waffle directory its main resolves through releasedWaffleNativeInputs.
export const SYSROOT_INPUTS = `
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const root = process.cwd();
const { wasiSysrootInputs } = await import(pathToFileURL(join(root, "scripts/build-wasi-sysroot.ts")).href);
const { waffleNativeDirectory } = await import(pathToFileURL(join(root, "scripts/waffle-release-inputs.ts")).href);
const inputs = await wasiSysrootInputs({ waffle: waffleNativeDirectory(), sdk: process.env.WASI_SDK_PATH });
const libc = join(process.env.BUN_WASM_SYSROOT, "lib/wasm32-wasip1/libc.a");
const libcSha256 = new Bun.CryptoHasher("sha256").update(await Bun.file(libc).arrayBuffer()).digest("hex");
process.stdout.write(JSON.stringify({ ...inputs, libcSha256 }));
`;
const PATH_TOOLS = ["bun", "node", "git", "bash", "cmake", "ninja", "wasm-opt", "wasm-tools", "wasmtime", "clang", "clang++", "llvm-ar", "wasm-ld", "cc", "c++"];
const SOURCED_VALUES = ["RUSTUP_HOME", "CARGO_HOME", "WASM_TOOLS", "WASI_SDK_PATH", "BUN_WASM_SYSROOT", "CARGO_TARGET_DIR", "TMPDIR", "CC_wasm32_wasip1", "CXX_wasm32_wasip1",
  "AR_wasm32_wasip1", "CFLAGS_wasm32_wasip1", "CXXFLAGS_wasm32_wasip1", "CARGO_TARGET_WASM32_WASIP1_RUSTFLAGS", "PLAYWRIGHT_BROWSERS_PATH", "CAGE", "JOBS"];
// Every recipe starts with RECIPE_PRELUDE; Browser and tools recipes source
// env.sh again, the native recipe sources jsc/common.sh, and its CMake cache
// check sources env.sh again. Every round must resolve the same tools and values.
const PROBE = `
bun=$1 sysroot_inputs=$2
probe() {
  local round=$1 name path rustc root host value
  for name in ${PATH_TOOLS.join(" ")}; do
    path=missing
    if command -v -- "$name" >/dev/null; then path=$(command -v -- "$name"); path=$(realpath -e -- "$path"); fi
    printf '%s\\ttool:%s\\t%s\\n' "$round" "$name" "$path"
  done
  rustc=$(rustup which rustc); rustc=$(realpath -e -- "$rustc")
  printf '%s\\ttool:rustc\\t%s\\n' "$round" "$rustc"
  path=$(rustup which cargo); path=$(realpath -e -- "$path")
  printf '%s\\ttool:cargo\\t%s\\n' "$round" "$path"
  root=$("$rustc" --print sysroot); host=$("$rustc" -vV | sed -n 's/^host: //p')
  path=$(realpath -e -- "$root/lib/rustlib/$host/bin/rust-lld")
  printf '%s\\ttool:rust-lld\\t%s\\n' "$round" "$path"
  for name in ${SOURCED_VALUES.join(" ")}; do printf '%s\\tenv:%s\\t%s\\n' "$round" "$name" "\${!name-<unset>}"; done
  if declare -F jsc_inputs_hash >/dev/null; then value=$(jsc_inputs_hash); printf '%s\\tjsc-inputs\\t%s\\n' "$round" "$value"; fi
  value=$("$bun" --eval "$sysroot_inputs")
  printf '%s\\tsysroot-inputs\\t%s\\n' "$round" "$value"
}
${RECIPE_PRELUDE}probe recipe
source jsc/common.sh
probe common
source ./env.sh
probe repeat-1
source ./env.sh
probe repeat-2
`;
const ROUNDS = ["recipe", "common", "repeat-1", "repeat-2"];

type Round = ReadonlyMap<string, string>;
function parseProbe(text: string): ReadonlyMap<string, Round> {
  const rounds = new Map<string, Map<string, string>>();
  for (const line of text.split("\n").filter(Boolean)) {
    const [round, key, value] = line.split("\t");
    if (!round || !key || value === undefined || !ROUNDS.includes(round)) fail(`unexpected sourced probe output: ${line}`);
    const values = rounds.get(round) ?? new Map<string, string>();
    values.set(key, value); rounds.set(round, values);
  }
  return rounds;
}
function stableRounds(rounds: ReadonlyMap<string, Round>): Round {
  const common = rounds.get("common");
  if (!common || rounds.size !== ROUNDS.length) fail("sourced probe did not complete every sourcing round");
  for (const [name, round] of rounds) {
    for (const [key, value] of common) {
      if (name === "recipe" && key === "jsc-inputs") continue;
      if (round.get(key) !== value) fail(`sourced ${key} changes between sourcing rounds: common=${value} ${name}=${round.get(key)}`);
    }
  }
  return common;
}
function value(round: Round, key: string): string {
  const found = round.get(key);
  if (found === undefined) fail(`sourced probe omitted ${key}`);
  return found;
}

function receiptDifferences(expected: unknown, actual: unknown, path = "receipt"): string[] {
  if (JSON.stringify(expected) === JSON.stringify(actual)) return [];
  if (expected === null || actual === null || typeof expected !== "object" || typeof actual !== "object") return [`${path}: original ${JSON.stringify(expected)}, sourced ${JSON.stringify(actual)}`];
  const keys = Array.from(new Set(Object.keys(expected).concat(Object.keys(actual))));
  return keys.flatMap(key => receiptDifferences((expected as Record<string, unknown>)[key], (actual as Record<string, unknown>)[key], `${path}.${key}`));
}
function checkSysroot(config: C1PreflightConfig, round: Round): void {
  const original: unknown = JSON.parse(readFileSync(join(config.native.sysroot, "bun-wasm-sysroot.json"), "utf8"));
  const sourced: unknown = JSON.parse(value(round, "sysroot-inputs"));
  const differences = receiptDifferences(original, sourced);
  if (differences.length) fail(`original sysroot receipt differs in the sourced recipe environment: ${differences.join("; ")}`);
  const tools = sysrootBuildTools(config);
  if (value(round, "tool:cmake") !== tools.cmake || value(round, "tool:ninja") !== tools.ninja) fail("sourced CMake or Ninja is not the original receipt tool");
}
function checkJsc(config: C1PreflightConfig, round: Round): void {
  const stamp = readFileSync(join(config.native.jsc, "build/jsc/.bunwasm-inputs"), "utf8").trim();
  if (value(round, "jsc-inputs") !== stamp) fail("original JSC input stamp differs in the sourced recipe environment");
}
function checkTools(config: C1PreflightConfig, round: Round): Record<string, string> {
  const tools: Record<string, string> = {};
  const privateTools = join(config.privateRoot, C1_COPIES.tools);
  const privateRust = join(config.privateRoot, C1_COPIES.rustup);
  for (const tool of config.tools) {
    const path = value(round, `tool:${tool.name}`);
    if (path === "missing") fail(`sourced recipe environment has no ${tool.name}`);
    const actual = fileIdentity(path);
    if (actual.sha256 !== tool.sha256 || actual.bytes !== tool.bytes) fail(`sourced ${tool.name} is not the pinned tool: ${path}`);
    tools[tool.name] = path;
  }
  for (const name of ["wasm-opt", "wasm-tools", "wasmtime"]) if (!inside(privateTools, value(round, `tool:${name}`))) fail(`sourced ${name} is not the private staged copy`);
  for (const name of ["cargo", "rustc", "rust-lld"]) if (!inside(privateRust, value(round, `tool:${name}`))) fail(`sourced ${name} is not the private Rust toolchain`);
  for (const name of ["clang", "clang++", "llvm-ar", "wasm-ld"]) {
    if (value(round, `tool:${name}`) !== realpathSync(join(config.native.sdk, "bin", name))) fail(`sourced ${name} is not the native SDK tool`);
  }
  return tools;
}
function checkValues(config: C1PreflightConfig, round: Round, prepared: NodeJS.ProcessEnv): Record<string, string> {
  const values = Object.fromEntries(SOURCED_VALUES.map(name => [name, value(round, `env:${name}`)]));
  for (const name of SOURCED_VALUES.filter(name => name !== "CARGO_TARGET_WASM32_WASIP1_RUSTFLAGS" && name !== "PLAYWRIGHT_BROWSERS_PATH")) {
    if (values[name] !== prepared[name]) fail(`env.sh changes prepared ${name}: ${prepared[name]} became ${values[name]}`);
  }
  if (!values.CARGO_TARGET_WASM32_WASIP1_RUSTFLAGS?.includes(`-L native=${config.native.sysroot}/lib/wasm32-wasip1`)) fail("sourced guest Rust flags do not link the native sysroot");
  return values;
}

/** Cheap witness that the proof wrote nothing to the product or native backing. */
function protectedState(config: C1PreflightConfig): string {
  const n = config.native;
  const paths = [n.jsc, join(n.jsc, "webkit/.git"), join(n.jsc, "webkit/.git/index"), join(n.jsc, "build/jsc/.bunwasm-inputs"), n.sysroot, join(n.sysroot, "bun-wasm-sysroot.json"), n.sdk, config.sourceRoot];
  const stats = paths.filter(path => existsSync(path)).map(path => {
    const stat = statSync(path, { bigint: true });
    return `${path}\0${stat.ino}\0${stat.size}\0${stat.mtimeNs}\0${stat.ctimeNs}`;
  });
  return stats.concat([git(config.sourceRoot, "status", "--porcelain", "--untracked-files=all", "--ignored")]).join("\n");
}
async function sandboxed(config: C1PreflightConfig, productInputs: string, command: readonly string[], log: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<string> {
  const output = openSync(log, "wx", 0o600);
  try { await inputCommand(BWRAP, sandboxArguments(config, productInputs, command), { cwd: config.sourceRoot, env, signal, output }); }
  catch (error) {
    if (signal.aborted) throw error;
    fail(`${error instanceof Error ? error.message : String(error)} in read-only sourced entry:\n${readFileSync(log, "utf8").slice(-4000)}`);
  }
  finally { closeSync(output); }
  return readFileSync(log, "utf8");
}

export interface SourcedEnvironmentProof {
  readonly rounds: readonly string[];
  readonly tools: Readonly<Record<string, string>>;
  readonly values: Readonly<Record<string, string>>;
  readonly jscInputs: string;
  readonly sysrootReceipt: "matches-original";
}
export interface SourcedEntryProof extends SourcedEnvironmentProof {
  readonly nativeEntry: { readonly command: string; readonly cwd: string; readonly exit: 0; readonly log: string };
  readonly protectedStateUnchanged: true;
}
function pinnedBun(config: C1PreflightConfig): string {
  const bun = config.tools.find(tool => tool.name === "bun");
  if (!bun) fail("sourced entry requires the pinned Bun");
  return bun.path;
}
function proofLogs(config: C1PreflightConfig): string {
  const logs = join(config.privateRoot, "entry-proof");
  mkdirSync(logs, { recursive: true }); mkdirSync(join(config.privateRoot, "t"), { recursive: true });
  return logs;
}
/**
 * Source the exact product shell entry, as each recipe does, and compare the
 * resulting tools and values with the original sysroot receipt and JSC stamp.
 * Needs the private copies staged at config.privateRoot and the product copies
 * under productInputs.
 */
export async function proveSourcedEnvironment(config: C1PreflightConfig, productInputs: string, signal: AbortSignal, environment = preparedEnvironment(config)): Promise<SourcedEnvironmentProof> {
  executable(BWRAP);
  const command = ["/usr/bin/bash", "-euo", "pipefail", "-c", PROBE, "c1-sourced-probe", pinnedBun(config), SYSROOT_INPUTS];
  const round = stableRounds(parseProbe(await sandboxed(config, productInputs, command, join(proofLogs(config), "probe.log"), environment, signal)));
  checkSysroot(config, round);
  checkJsc(config, round);
  const tools = checkTools(config, round);
  const values = checkValues(config, round, environment);
  return { rounds: ROUNDS, tools, values, jscInputs: value(round, "jsc-inputs"), sysrootReceipt: "matches-original" };
}
/** The sourced-environment proof, then the controller's native recipe itself, read-only. */
export async function proveSourcedEntry(config: C1PreflightConfig, productInputs: string, signal: AbortSignal, environment = preparedEnvironment(config)): Promise<SourcedEntryProof> {
  const before = protectedState(config);
  const sourced = await proveSourcedEnvironment(config, productInputs, signal, environment);
  const command = sourcedRecipe(nativeEntryCommand(pinnedBun(config)));
  const log = await sandboxed(config, productInputs, ["/usr/bin/bash", "-euo", "pipefail", "-c", command], join(proofLogs(config), "native-entry.log"), environment, signal);
  if (!log.includes(`Patched Bun sysroot verified: ${config.native.sysroot}`)) fail("native entry did not take the original sysroot verification branch");
  if (protectedState(config) !== before) fail("sourced entry proof changed protected product or native state");
  return { ...sourced, nativeEntry: { command, cwd: config.sourceRoot, exit: 0, log }, protectedStateUnchanged: true };
}
