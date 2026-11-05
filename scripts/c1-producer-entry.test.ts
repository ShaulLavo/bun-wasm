import { expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import inventory from "./c1-producer-inputs.json";
import { preparedEnvironment } from "./c1-producer-environment.ts";
import { NATIVE_ENTRY_PREFIX, NATIVE_ENTRY_SUFFIX, SYSROOT_INPUTS, nativeEntryCommand, proveSourcedEnvironment, sandboxArguments, sourcedRecipe } from "./c1-producer-entry.ts";
import { prepareC1PrivateRoot } from "./c1-producer-launch.ts";
import { C1_SOURCE, copyTreeIdentity, fileIdentity, type C1PreflightConfig, type ToolIdentity } from "./c1-producer-preflight.ts";

// The actual product shell entry and the files it reads, at the exact product commit.
const PRODUCT_FILES = ["env.sh", "jsc/common.sh", "scripts/build-jsc.sh", "scripts/build-wasi-sysroot.ts", "scripts/waffle-release-inputs.ts", "scripts/waffle-release-inputs.json", "crates/bunwasm-cli/max-memory.txt"];
const release = JSON.parse(execFileSync("git", ["show", `${C1_SOURCE.head}:scripts/waffle-release-inputs.json`], { encoding: "utf8" }));
const WAFFLE = `waffle-native/${release.sourceCommit}/${release.packagePath}`;
const HOST = "x86_64-unknown-linux-gnu";

const TEMP = realpathSync(tmpdir());
function put(path: string, text = "fixture\n", mode?: number): void {
  if (!path.startsWith(`${TEMP}/bun-wasm-c1-`)) throw Error(`test write outside owned fixture: ${path}`);
  mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text);
  if (mode !== undefined) chmodSync(path, mode);
}
function tool(path: string, output: string): void {
  put(path, `#!/bin/sh\nprintf '%s\\n' '${output}'\n`, 0o755);
}
function commit(root: string): string {
  execFileSync("git", ["init", "-q", root]);
  execFileSync("git", ["-C", root, "add", "-f", "."]);
  execFileSync("git", ["-C", root, "-c", "user.name=C1 fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "synthetic input"]);
  return execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
}
function host(name: string): ToolIdentity {
  const path = Bun.which(name);
  if (!path) throw Error(`host ${name} required`);
  return { ...fileIdentity(realpathSync(path)), name };
}

// Canonical tools built the original native sysroot. The donor holds identical
// bytes under the private layout, as the real donor does.
function canonicalTools(root: string): void {
  tool(join(root, "cmake/bin/cmake"), "cmake version 0.0.0-fixture");
  tool(join(root, "ninja/ninja"), "0.0.0-fixture");
  tool(join(root, "binaryen/bin/wasm-opt"), "wasm-opt version 0-fixture");
  tool(join(root, "wasm-tools-bin/wasm-tools"), "wasm-tools 0-fixture");
  tool(join(root, "wasmtime/wasmtime"), "wasmtime 0-fixture");
  put(join(root, WAFFLE, "scripts/build-wasi-libc.sh"), "builder\n");
  put(join(root, WAFFLE, "patches/wasi-libc/preopen-scan.patch"), "patch\n");
  for (const path of ["wasi-sdk/bin/fixture", "wasi-sdk/lib/fixture", "wasi-sdk/share/fixture", "wasi-sdk/VERSION"]) put(join(root, path));
}
function rust(cargo: string, rustup: string): void {
  put(join(cargo, "bin/rustup"), '#!/bin/sh\n[ "$1" = which ] && printf \'%s\\n\' "$RUSTUP_HOME/toolchain/bin/$2"\n', 0o755);
  put(join(rustup, "toolchain/bin/rustc"), `#!/bin/sh\ncase "$1" in --print) cd "$(dirname "$0")/.." && pwd -P;; -vV) printf 'host: ${HOST}\\n';; esac\n`, 0o755);
  tool(join(rustup, "toolchain/bin/cargo"), "cargo 0-fixture");
  tool(join(rustup, `toolchain/lib/rustlib/${HOST}/bin/rust-lld`), "rust-lld 0-fixture");
}
function originalNative(root: string, product: string, sdk: string, sysroot: string, jsc: string, canonical: string): void {
  // The original build: the same product entry, sourced with canonical tools.
  const env: NodeJS.ProcessEnv = { ...process.env, WASM_TOOLS: canonical, CARGO_HOME: join(root, "absent-cargo"), RUSTUP_HOME: join(root, "absent-rustup"), WASI_SDK_PATH: sdk, BUN_WASM_SYSROOT: sysroot, JSC_BUILD_DIR: jsc };
  for (const name of ["CC", "CXX", "CFLAGS", "CXXFLAGS", "CPPFLAGS", "LDFLAGS", "ASMFLAGS"]) delete env[name];
  const script = 'source jsc/common.sh; "$1" --eval "$2" > "$BUN_WASM_SYSROOT/bun-wasm-sysroot.json"; jsc_inputs_hash > "$JSC_BUILD_DIR/build/jsc/.bunwasm-inputs"';
  execFileSync("/usr/bin/bash", ["-euo", "pipefail", "-c", script, "c1-original-native", process.execPath, SYSROOT_INPUTS], { cwd: product, env, stdio: ["ignore", "inherit", "inherit"] });
}

function fixture(root: string): { config: C1PreflightConfig; env: NodeJS.ProcessEnv; canonical: string } {
  const product = join(root, "product");
  for (const path of PRODUCT_FILES) put(join(product, path), execFileSync("git", ["show", `${C1_SOURCE.head}:${path}`], { encoding: "utf8" }));
  put(join(product, "patches/bun/.keep"));
  const donors = join(root, "donors");
  const bun = join(donors, "bun"); put(join(bun, "src/lib.rs"));
  put(join(product, "scripts/sync-bun.sh"), `BUN_COMMIT=${commit(bun)}\n`);
  for (const name of ["boringssl", "rootDependencies", "webDependencies", "sandboxDependencies", "bunCache"]) put(join(donors, name, "fixture"));
  commit(product);
  const canonical = join(root, "canonical"); canonicalTools(canonical);
  cpSync(canonical, join(donors, "tools"), { recursive: true });
  rust(join(donors, "cargo"), join(donors, "rustup"));
  const stock = join(root, "native/sdk");
  for (const name of ["clang", "clang++", "llvm-ar", "llvm-nm", "llvm-ranlib", "wasm-ld"]) tool(join(stock, "bin", name), `${name} version 0-fixture`);
  put(join(stock, "VERSION"), "0-fixture\n");
  // The configured SDK is an alias, as in the real native backing.
  const sdk = join(root, "native/sdk-alias"); symlinkSync(stock, sdk);
  const sysroot = join(root, "native/sysroot"); put(join(sysroot, "lib/wasm32-wasip1/libc.a"), "libc\n");
  for (const path of ["include/c++", "include/wasm32-wasip1/noeh", "lib/wasm32-wasip1/noeh"]) {
    mkdirSync(join(stock, "share/wasi-sysroot", path), { recursive: true });
    mkdirSync(dirname(join(sysroot, path)), { recursive: true }); symlinkSync(join(sdk, "share/wasi-sysroot", path), join(sysroot, path));
  }
  const jsc = join(root, "native/jsc");
  for (const path of ["inputs/wasi-jsc.cmake", "inputs/shim/wasi-compat.h", "inputs/shim/wasi-compat.c", "inputs/shim/madvise.c"]) put(join(jsc, path));
  mkdirSync(join(jsc, "webkit/.git/objects"), { recursive: true }); mkdirSync(join(jsc, "build/jsc"), { recursive: true });
  originalNative(root, product, sdk, sysroot, jsc, canonical);
  const copies = Object.fromEntries(Object.keys(inventory.copies).map(name => [name, copyTreeIdentity(name, join(donors, name))]));
  const named = (name: string, path: string): ToolIdentity => ({ ...fileIdentity(path), name });
  const tools = ["bun", "node", "git", "bash", "cc", "c++"].map(host).concat(
    [["cargo", "rustup/toolchain/bin/cargo"], ["rustc", "rustup/toolchain/bin/rustc"], ["rust-lld", `rustup/toolchain/lib/rustlib/${HOST}/bin/rust-lld`],
      ["wasm-opt", "tools/binaryen/bin/wasm-opt"], ["wasm-tools", "tools/wasm-tools-bin/wasm-tools"], ["wasmtime", "tools/wasmtime/wasmtime"]].map(([name, path]) => named(name!, join(donors, path!))),
    [named("cmake", join(canonical, "cmake/bin/cmake")), named("ninja", join(canonical, "ninja/ninja"))],
    ["clang", "clang++", "llvm-ar", "wasm-ld"].map(name => named(name, join(sdk, "bin", name))));
  const unused = fileIdentity(join(sysroot, "lib/wasm32-wasip1/libc.a"));
  const config: C1PreflightConfig = { sourceRoot: product, source: C1_SOURCE, privateRoot: join(root, "p"), reportRoot: join(root, "report"), artifactRoot: join(root, "artifact"),
    browserTmpRoot: `/tmp/c1${Math.random().toString(36).slice(2, 7).padEnd(5, "0")}`, copies,
    runtime: unused, relay: unused, programs: unused, programChecksums: unused, programArchives: [], tools, helpers: [],
    native: { jsc, sdk, sysroot, shell: join(root, "native/shell"), files: [] }, guard: { node: unused, script: unused }, command: { executable: unused, args: [], files: [] } };
  return { config, env: environment(config), canonical };
}
// Host build flags are deliberate inputs; the original build had none.
function environment(config: C1PreflightConfig): NodeJS.ProcessEnv {
  const env = preparedEnvironment(config);
  for (const name of ["CC", "CXX", "CFLAGS", "CXXFLAGS", "CPPFLAGS", "LDFLAGS", "ASMFLAGS"]) delete env[name];
  return env;
}
async function withFixture(run: (value: ReturnType<typeof fixture>) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(TEMP, "bun-wasm-c1-entry-"));
  let browser: string | undefined;
  try { const value = fixture(root); browser = value.config.browserTmpRoot; await run(value); }
  finally {
    rmSync(root, { recursive: true, force: true }); expect(existsSync(root)).toBe(false);
    if (browser) { expect(existsSync(browser)).toBe(false); rmSync(browser, { recursive: true, force: true }); }
  }
}
const signal = new AbortController().signal;
function staged(value: ReturnType<typeof fixture>, before: (privateTools: string) => void, env = value.env) {
  return prepareC1PrivateRoot(value.config, "proof", productInputs => {
    before(join(value.config.privateRoot, inventory.copies.tools));
    return proveSourcedEnvironment(value.config, productInputs, signal, env);
  }, signal);
}

test("the actual product env.sh shadows the receipt's canonical CMake and Ninja with private copies", () => withFixture(async value => {
  // Unit 4 staged the whole tool selection. Re-sourcing env.sh then put the
  // private cmake/bin and ninja first on PATH, with identical bytes.
  await expect(staged(value, tools => {
    for (const path of inventory.receiptCanonicalTools) cpSync(join(value.config.copies.tools!.path, path), join(tools, path), { recursive: true });
  })).rejects.toThrow(`receipt.tools.4.path: original "${join(value.canonical, "cmake/bin/cmake")}", sourced "${join(value.config.privateRoot, inventory.copies.tools, "cmake/bin/cmake")}"`);
  expect(existsSync(value.config.privateRoot)).toBe(false);
}));

test("maintained staging keeps CMake and Ninja canonical through every repeated sourcing", () => withFixture(async value => {
  const proof = await staged(value, tools => {
    for (const path of inventory.receiptCanonicalTools) expect(existsSync(join(tools, path))).toBe(false);
    expect(existsSync(join(tools, "binaryen/bin/wasm-opt"))).toBe(true);
  });
  expect(proof.rounds).toEqual(["recipe", "common", "repeat-1", "repeat-2"]);
  expect(proof.tools.cmake).toBe(join(value.canonical, "cmake/bin/cmake"));
  expect(proof.tools.ninja).toBe(join(value.canonical, "ninja/ninja"));
  expect(proof.tools["wasm-opt"]).toBe(join(value.config.privateRoot, inventory.copies.tools, "binaryen/bin/wasm-opt"));
  expect(proof.tools.clang).toBe(join(dirname(value.config.native.sdk), "sdk/bin/clang"));
  expect(proof.values.WASI_SDK_PATH).toBe(value.config.native.sdk);
  expect(proof.values.CFLAGS_wasm32_wasip1).toBe(`--sysroot=${value.config.native.sysroot}`);
  expect(proof.jscInputs).toBe(readFileSync(join(value.config.native.jsc, "build/jsc/.bunwasm-inputs"), "utf8").trim());
  expect(existsSync(value.config.privateRoot)).toBe(false);
}));

test("any other private directory env.sh prepends cannot supply a receipt tool", () => withFixture(async value => {
  const cmake = join(value.config.privateRoot, inventory.copies.cargo, "bin/cmake");
  await expect(staged(value, () => cpSync(join(value.canonical, "cmake/bin/cmake"), cmake))).rejects.toThrow("receipt.tools.4.path");
}));

test("host build flags change the original sysroot receipt's environment", () => withFixture(async value => {
  await expect(staged(value, () => {}, { ...value.env, CFLAGS: "-O0" })).rejects.toThrow('receipt.environment.CFLAGS: original "", sourced "-O0"');
}));

test("a different spelling of the native SDK alias changes the JSC input stamp", () => withFixture(async value => {
  const real = realpathSync(value.config.native.sdk);
  const config = { ...value.config, native: { ...value.config.native, sdk: real } };
  await expect(prepareC1PrivateRoot(config, "proof", inputs => proveSourcedEnvironment(config, inputs, signal, environment(config)), signal))
    .rejects.toThrow("original JSC input stamp differs");
}));

test("a host C compiler override changes the JSC input stamp", () => withFixture(async value => {
  await expect(staged(value, () => {}, { ...value.env, CC: "cc -O0" })).rejects.toThrow("original JSC input stamp differs");
}));

test("a staged tool with changed bytes is rejected even when PATH selects it", () => withFixture(async value => {
  // Same version output, so neither receipt nor stamp sees it; the byte identity does.
  const changed = (tools: string) => { const path = join(tools, "binaryen/bin/wasm-opt"); put(path, readFileSync(path, "utf8") + "# changed\n", 0o755); };
  await expect(staged(value, changed)).rejects.toThrow("sourced wasm-opt is not the pinned tool");
}));

test("the read-only sandbox discards native and product writes and keeps the private root", () => withFixture(async value => {
  const { config } = value;
  const output = await prepareC1PrivateRoot(config, "proof", productInputs => {
    put(join(productInputs, inventory.copies.rootDependencies, "marker"));
    const script = `
      touch "$1/product-write" && echo product-overlay
      touch "$2/root-write" && echo jsc-overlay
      touch "$2/webkit/worktree-write" 2>/dev/null && echo webkit-writable
      touch "$3/sysroot-write" 2>/dev/null && echo sysroot-writable
      touch "$4/private-write" && echo private-writable
      test -e "$1/node_modules/marker" && echo copies-mounted
      echo "net:$(readlink /proc/self/ns/net)"`;
    const args = sandboxArguments(config, productInputs, ["/usr/bin/bash", "-c", script, "probe", config.sourceRoot, config.native.jsc, config.native.sysroot, config.privateRoot]);
    const text = execFileSync("/usr/bin/bwrap", args, { encoding: "utf8" });
    expect(existsSync(join(config.privateRoot, "private-write"))).toBe(true);
    return text;
  }, signal);
  const lines = output.trim().split("\n");
  expect(lines.slice(0, -1)).toEqual(["product-overlay", "jsc-overlay", "private-writable", "copies-mounted"]);
  // A separate, empty network namespace: a missing pinned input cannot be downloaded.
  expect(lines.at(-1)).toStartWith("net:net:["); expect(lines.at(-1)).not.toBe(`net:${readlinkSync("/proc/self/ns/net")}`);
  for (const path of [join(config.sourceRoot, "product-write"), join(config.native.jsc, "root-write"), join(config.sourceRoot, "node_modules")]) expect(existsSync(path)).toBe(false);
}));

test("the controller's native recipe and the pre-claim proof run the same command", async () => {
  const { preparedController } = await import("./c1-producer-controller.ts");
  const controller = preparedController(readFileSync(join(import.meta.dir, "fixtures/c1-unit3-controller.txt"), "utf8"));
  const definition = /^def native_check\(\):\n {4}return .*$/m.exec(controller)?.[0];
  if (!definition) throw Error("native_check missing");
  expect(definition).toContain(JSON.stringify(NATIVE_ENTRY_PREFIX)); expect(definition).toContain(JSON.stringify(NATIVE_ENTRY_SUFFIX));
  for (const bun of ["/home/user/.local/share/mise/installs/bun/1.4.4/bin/bun", "/tmp/with space/it's/bun"]) {
    const python = `import shlex\nBUN = ${JSON.stringify(bun)}\n${definition}\nprint(native_check(), end="")`;
    expect(execFileSync("/usr/bin/python3", ["-c", python], { encoding: "utf8" })).toBe(nativeEntryCommand(bun));
  }
});

// Runs only the named top-level functions of a controller in Python, with the
// given globals, and prints the JSON of one expression. Setup and builds never run.
function controllerCall(controller: string, functions: readonly string[], globals: string, expression: string, env?: NodeJS.ProcessEnv): string {
  const python = `import json, os, shlex, subprocess, sys, ast
from pathlib import Path
module = ast.parse(sys.stdin.read())
def kept(node):
    if isinstance(node, ast.FunctionDef): return node.name in ${JSON.stringify(functions)}
    return isinstance(node, ast.Assign) and [getattr(target, 'id', '') for target in node.targets] == ['RECIPE_PRELUDE']
scope = dict(json=json, os=os, shlex=shlex, subprocess=subprocess, Path=Path, child=None, phase='', stages={})
exec(${JSON.stringify(globals)}, scope)
exec(compile(ast.Module(body=[node for node in module.body if kept(node)], type_ignores=[]), '<controller>', 'exec'), scope)
print(json.dumps(eval(${JSON.stringify(expression)}, scope)), end='')`;
  return execFileSync("/usr/bin/python3", ["-c", python], { input: controller, encoding: "utf8", env });
}
async function controllers(): Promise<{ original: string; prepared: string }> {
  const { preparedController } = await import("./c1-producer-controller.ts");
  const original = readFileSync(join(import.meta.dir, "fixtures/c1-unit3-controller.txt"), "utf8");
  return { original, prepared: preparedController(original) };
}
const FLAGS_PROBE = `printf '%s' "\${CARGO_TARGET_WASM32_WASIP1_RUSTFLAGS-<unset>}"`;

test("every controller recipe runs after the actual product env.sh, which restores the scrubbed target Rust flags", () => withFixture(async value => {
  const { original, prepared } = await controllers();
  const report = join(value.config.privateRoot, "report"); mkdirSync(report, { recursive: true });
  // The prepared environment scrubs ambient flags; only env.sh may supply them.
  expect(value.env.CARGO_TARGET_WASM32_WASIP1_RUSTFLAGS).toBeUndefined();
  const env = { ...value.env, C1_PROBE_REPORT: report, C1_PROBE_SOURCE: value.config.sourceRoot };
  const globals = "REPORT = Path(os.environ['C1_PROBE_REPORT']); SOURCE = Path(os.environ['C1_PROBE_SOURCE']); ENV = dict(os.environ)\ndef dump(path, value): Path(path).write_text(json.dumps(value))";
  const probe = (controller: string, log: string) => {
    expect(controllerCall(controller, ["run"], globals, `run(${JSON.stringify(log)}, ${JSON.stringify(FLAGS_PROBE)})`, env)).toBe("0");
    return readFileSync(join(report, log), "utf8");
  };
  // Unit 3's run() used the prepared environment as is, so the source-cache
  // build and every producer capture had no target flags, unlike the core recipe.
  expect(probe(original, "unsourced.log")).toBe("<unset>");
  expect(probe(prepared, "sourced.log")).toBe(`--cap-lints=warn -C link-self-contained=no -L native=${value.config.native.sysroot}/lib/wasm32-wasip1`);
  const stages = JSON.parse(readFileSync(join(report, "stages.json"), "utf8"));
  expect(stages["sourced.log"]).toEqual({ exit: 0, command: sourcedRecipe(FLAGS_PROBE) });
  expect(value.env.BUN_WASM_ENGINE_ROOT).toBe(join(value.config.artifactRoot, "split"));
}));

test("only the JSC embedding stage binds a launcher: the one the split producer builds and receipts", async () => {
  const { prepared } = await controllers();
  const calls: [string, string][] = JSON.parse(controllerCall(prepared, ["produce", "publication", "native_check"],
    "BUN = '/pinned/bun'; WORK = Path('/private'); ARTIFACT = Path('/artifact'); calls = []\ndef run(name, command): calls.append([name, command])",
    "(produce(), calls)[1]"));
  const names = calls.map(([name]) => name);
  const bound = calls.filter(([, command]) => command.includes("BUN_WASM_LAUNCHER"));
  expect(bound.map(([name]) => name)).toEqual(["jsc-embedding.log"]);
  expect(names.indexOf("split-producer.log")).toBeLessThan(names.indexOf("jsc-embedding.log"));
  // Product engine-producer.ts writes $BUN_WASM_ENGINE_ROOT/launcher/bun-wasm and its receipt.
  const binding = bound[0]![1].replace(/ \/pinned\/bun .*$/, " /usr/bin/printenv BUN_WASM_LAUNCHER");
  const resolved = execFileSync("/usr/bin/bash", ["-euo", "pipefail", "-c", binding], { env: { BUN_WASM_ENGINE_ROOT: "/artifact/split" }, encoding: "utf8" });
  expect(resolved).toBe("/artifact/split/launcher/bun-wasm\n");
});
