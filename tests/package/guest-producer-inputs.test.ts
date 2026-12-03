import { expect } from "bun:test";
import { test } from "./hang-cap.ts";
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { prepareGuestBuildInputs, verifyGuestBuildReceipt, writeGuestBuildReceipt } from "../../scripts/guest-build-receipt.ts";
import { hash, programRepositoryPaths } from "../../scripts/guest-source-manifest.ts";
import { captureProgramInputs, parseProgramReceipt, record } from "../../scripts/guest-core-receipt.ts";
import { fixtureGit, receiptCli, withCliReceiptFixture, withReceiptFixture } from "./guest-receipt-fixture.ts";
import { quickjsPair } from "./quickjs-plan-fixture.ts";
import { appendCustomSection, ENGINE_SECTION, programKind } from "../../src/engine-kind.ts";
import waffleRelease from "../../scripts/waffle-release-inputs.json";
import { expandedCiWorkflow } from "../../scripts/fixtures/ci-jsc-workflow";

const workflow = expandedCiWorkflow();

test("fixture Git failures preserve the command and subprocess result", async () => {
  const root = await mkdtemp(join(tmpdir(), "bun-wasm-fixture-git-error-"));
  try {
    let failure: unknown;
    try { fixtureGit(root, "not-a-fixture-command"); }
    catch (error) { failure = error; }
    if (!(failure instanceof Error)) throw new Error("Expected fixture Git failure", { cause: failure });
    expect(failure.cause).toMatchObject({ exitCode: 1 });
    expect(failure.cause).toHaveProperty("stdout");
    expect(failure.cause).toHaveProperty("stderr");
    expect(failure.message).toContain("status 1");
    expect(failure.message).toContain("not-a-fixture-command");
  } finally { await rm(root, { recursive: true, force: true }); }
});

function quickjsNativeProducerFragment(): string {
  const parsed: unknown = Bun.YAML.parse(workflow);
  const steps = workflowField(workflowField(workflowField(parsed, "jobs"), "ordinary-build"), "steps");
  if (!Array.isArray(steps)) throw new Error("Expected native workflow steps");
  const step = steps.find(step => typeof step === "object" && step !== null && "name" in step && step.name === "Build native fixtures after the cache checkpoint");
  const native = workflowField(step, "run");
  if (typeof native !== "string") throw new Error("Missing native fixture producer workflow fragment");
  const start = native.indexOf('export BUN_CORE_BUILD_DIR="$CARGO_TARGET_DIR/split-common"');
  if (start < 0) throw new Error("Missing split producer core directory command");
  return ["set -euo pipefail", "source env.sh", native.slice(start)].join("\n");
}

function workflowField(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || !(key in value)) throw new Error(`Missing workflow field: ${key}`);
  return Reflect.get(value, key);
}

function jscPathSetup(jsc: boolean): string {
  const parsed: unknown = Bun.YAML.parse(workflow);
  const steps = workflowField(workflowField(workflowField(parsed, "jobs"), "ordinary-build"), "steps");
  if (!Array.isArray(steps)) throw new Error("Expected native workflow steps");
  const matches: unknown[] = steps.filter(step => typeof step === "object" && step !== null && "name" in step && step.name === "Configure private JSC build paths");
  expect(matches).toHaveLength(1);
  const step = matches[0];
  const run = workflowField(step, "run");
  if (typeof run !== "string") throw new Error("Expected JSC path setup shell");
  if (typeof step !== "object" || step === null || !("if" in step)) return run;
  expect(step.if).toBe("needs.quality.outputs.jsc == 'true'");
  return jsc ? run : "";
}

test("native-only workflow paths give tools receipts the real JSC and Yarr inputs", async () => {
  await withCliReceiptFixture(async fixture => {
    const runner = join(fixture.root, "private/runner");
    const prebuild = join(runner, "jsc/prebuild");
    await mkdir(dirname(prebuild), { recursive: true });
    await rename(join(fixture.root, "jsc-build"), prebuild);
    fixture.env.JSC_BUILD_DIR = join(runner, "unprovisioned-jsc");
    const missing = receiptCli(fixture, "inputs", "tools");
    expect(missing.exitCode).not.toBe(0);
    expect(missing.stderr.toString()).toContain(fixture.env.JSC_BUILD_DIR);
    fixture.env.RUNNER_TEMP = runner;
    fixture.env.GITHUB_ENV = join(runner, "github-env");
    await writeFile(fixture.env.GITHUB_ENV, "");
    const setup = Bun.spawnSync(["bash", "-euo", "pipefail", "-c", jscPathSetup(false)], { cwd: fixture.root, env: fixture.env });
    expect(setup.exitCode).toBe(0);
    const environment = await readFile(fixture.env.GITHUB_ENV, "utf8");
    expect(environment).toContain(`JSC_BUILD_DIR=${prebuild}\n`);
    for (const line of environment.trim().split("\n")) {
      const separator = line.indexOf("=");
      expect(separator).toBeGreaterThan(0);
      fixture.env[line.slice(0, separator)] = line.slice(separator + 1);
    }
    expect(fixture.env.JSC_BUILD_DIR).toBe(prebuild);
    expect(fixture.env.JSC_ENGINE_BUILD_DIR).toBe(join(runner, "jsc/engine"));
    const inputs = receiptCli(fixture, "inputs", "tools");
    expect(inputs.stderr.toString()).toBe("");
    expect(inputs.exitCode).toBe(0);
    const snapshot = join(runner, "tools-inputs.json");
    await writeFile(snapshot, inputs.stdout);
    const artifact = join(fixture.root, "dist/bun-tools.wasm");
    await copyFile(fixture.artifact, artifact);
    const finished = receiptCli(fixture, "write", artifact, snapshot);
    expect(finished.stderr.toString()).toBe("");
    expect(finished.exitCode).toBe(0);
    const receipt: unknown = await Bun.file(`${artifact}.build.json`).json();
    verifyGuestBuildReceipt(await readFile(artifact), receipt);
    expect(receipt.sourceManifest.build).toBe("tools");
    const paths = receipt.sourceManifest.groups.find(group => group.name === "jsc-prebuild")?.files.map(file => file.path);
    const yarr = "build/jsc/JavaScriptCore/DerivedSources/yarr/YarrCanonicalizeUnicode.cpp";
    expect(paths).toEqual(expect.arrayContaining(["build/jsc/.bunwasm-inputs", "webkit/Source/JavaScriptCore/yarr/YarrPattern.cpp", "webkit/Source/JavaScriptCore/runtime/OptionsList.h", yarr]));
    await rm(join(prebuild, yarr));
    await rm(`${artifact}.build.json`);
    const partial = receiptCli(fixture, "inputs", "tools");
    expect(partial.exitCode).not.toBe(0);
    expect(partial.stderr.toString()).toContain(yarr);
    expect(receiptCli(fixture, "write", artifact, snapshot).exitCode).not.toBe(0);
    expect(await Bun.file(`${artifact}.build.json`).exists()).toBe(false);
  });
});

async function executable(path: string, source: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `#!/bin/sh\n${source}\n`);
  await chmod(path, 0o700);
}

test("hermetic receipt validator checks actual Wasm bytes without a native toolchain", async () => {
  await withCliReceiptFixture(async fixture => {
    const validator = join(fixture.root, "sdk/bin/wasm-tools");
    const validate = (path: string) => Bun.spawnSync([validator, "validate", path], { cwd: fixture.root, env: fixture.env });
    expect(validate(fixture.artifact).exitCode).toBe(0);
    const invalid = join(fixture.root, "private/invalid.wasm");
    await writeFile(invalid, new Uint8Array([0, 97, 115, 109, 0]));
    const rejected = validate(invalid);
    expect(rejected.exitCode).toBe(1);
    expect(rejected.stderr.toString()).toContain("Invalid fixture Wasm");
  });
});

async function snapshot(fixture: Parameters<typeof receiptCli>[0]) {
  const started = receiptCli(fixture, "inputs", "browser");
  expect(started.stderr.toString()).toBe("");
  expect(started.exitCode).toBe(0);
  const path = join(fixture.root, "dist/inputs.json");
  await writeFile(path, started.stdout);
  return path;
}

for (const path of ["decrepit/cfb/cfb.cc", "decrepit/blowfish/blowfish.cc", "decrepit/macros.h", "ssl/handshake.cc"]) test(`producer inventory rejects compiled BoringSSL drift: ${path}`, async () => {
  await withCliReceiptFixture(async fixture => {
    await writeFile(join(fixture.root, "vendor/boringssl", path), "original compiled input\n");
    const inputs = await snapshot(fixture);
    await writeFile(join(fixture.root, "vendor/boringssl", path), "changed compiled source\n");
    const finished = receiptCli(fixture, "write", fixture.artifact, inputs);
    expect(finished.exitCode).not.toBe(0);
    expect(finished.stderr.toString()).toContain("changed during the build");
    expect(await Bun.file(`${fixture.artifact}.build.json`).exists()).toBe(false);
  });
});

for (const override of ["", "private/runtime-override"]) test(`qualified CLI refuses selected runtime override ${JSON.stringify(override)}`, async () => {
  await withCliReceiptFixture(async fixture => {
    fixture.env.BUNWASM_JS_OVERRIDE_DIR = override;
    const started = receiptCli(fixture, "inputs", "browser");
    expect(started.exitCode).not.toBe(0);
    expect(started.stderr.toString()).toContain("BUNWASM_JS_OVERRIDE_DIR");
  });
});

test("runtime override selected after snapshot cannot get a receipt", async () => {
  await withCliReceiptFixture(async fixture => {
    const inputs = await snapshot(fixture);
    fixture.env.BUNWASM_JS_OVERRIDE_DIR = "private/runtime-override";
    expect(receiptCli(fixture, "write", fixture.artifact, inputs).exitCode).not.toBe(0);
    expect(await Bun.file(`${fixture.artifact}.build.json`).exists()).toBe(false);
  });
});

for (const flag of ["--assume-unchanged", "--skip-worktree"]) for (const path of ["src/input.rs", "Cargo.toml", "Cargo.lock"]) test(`imported Bun ${path} cannot hide changes behind ${flag}`, async () => {
  await withReceiptFixture(async options => {
    const vendor = join(options.repository, "vendor/bun");
    fixtureGit(vendor, "update-index", flag, path);
    await writeFile(join(vendor, path), "hidden dirty input\n");
    const indexBefore = hash(await readFile(join(vendor, ".git/index")));
    const flagsBefore = fixtureGit(vendor, "ls-files", "-v");
    expect(fixtureGit(vendor, "status", "--porcelain")).toBe("");
    await expect(prepareGuestBuildInputs(options)).rejects.toThrow("differs from committed source");
    expect(hash(await readFile(join(vendor, ".git/index")))).toBe(indexBefore);
    expect(fixtureGit(vendor, "ls-files", "-v")).toBe(flagsBefore);
    expect(await readFile(join(vendor, path), "utf8")).toBe("hidden dirty input\n");
  });
});

test("hidden imported source drift after snapshot is refused", async () => {
  await withReceiptFixture(async (options, artifact) => {
    const inputs = await prepareGuestBuildInputs(options);
    const vendor = join(options.repository, "vendor/bun");
    fixtureGit(vendor, "update-index", "--assume-unchanged", "src/input.rs");
    await writeFile(join(vendor, "src/input.rs"), "hidden during build\n");
    await expect(writeGuestBuildReceipt(options, artifact, inputs)).rejects.toThrow("differs from committed source");
  });
});

test("CLI resolves the selected Node dispatcher and Rust linker to consumed executables", async () => {
  await withCliReceiptFixture(async fixture => {
    const inputs = JSON.parse(await readFile(await snapshot(fixture), "utf8"));
    expect(inputs.sourceManifest.tools).toContainEqual({ name: "node", path: fixture.node, sha256: hash(await readFile(fixture.node)), version: "fixture node 1" });
    expect(inputs.sourceManifest.tools).toContainEqual({ name: "rust-lld", path: fixture.linker, sha256: hash(await readFile(fixture.linker)), version: "fixture rust-lld 1" });
    expect(inputs.sourceManifest.tools.find((tool: { name: string }) => tool.name === "rustc").path).toBe(fixture.rustc);
  });
});

for (const tool of ["node", "linker", "rustc"] as const) test(`CLI rejects actual ${tool} byte drift behind same-version probes`, async () => {
  await withCliReceiptFixture(async fixture => {
    const inputs = await snapshot(fixture);
    await writeFile(fixture[tool], (await readFile(fixture[tool], "utf8")) + "# changed actual executable\n");
    expect(receiptCli(fixture, "write", fixture.artifact, inputs).exitCode).not.toBe(0);
    expect(await Bun.file(`${fixture.artifact}.build.json`).exists()).toBe(false);
  });
});

test("CLI refuses an unresolved explicit forwarding compiler", async () => {
  await withCliReceiptFixture(async fixture => {
    const shim = join(fixture.root, "private/rustc-shim");
    await executable(shim, `exec ${JSON.stringify(fixture.rustc)} "$@"`);
    fixture.env.RUSTC = shim;
    const started = receiptCli(fixture, "inputs", "browser");
    expect(started.exitCode).not.toBe(0);
    expect(started.stderr.toString()).toContain("RUSTC");
  });
});

test("producer environment pins the inventoried compiler, cargo, Node and linker", async () => {
  await withCliReceiptFixture(async fixture => {
    const selected = receiptCli(fixture, "environment");
    expect(selected.exitCode).toBe(0);
    const probe = Bun.spawnSync(["bash", "-eu", "-c", `${selected.stdout}\nprintf '%s\\n' "$RUSTC" "$GUEST_CARGO" "$CARGO_TARGET_WASM32_WASIP1_LINKER"; command -v node`], { env: fixture.env, cwd: fixture.root });
    expect(probe.exitCode).toBe(0);
    expect(probe.stdout.toString().trim().split("\n")).toEqual([fixture.rustc, join(fixture.root, "fake-tool"), fixture.linker, fixture.node]);
  });
});

for (const name of ["RUSTC_WRAPPER", "RUSTC_WORKSPACE_WRAPPER", "CARGO_TARGET_WASM32_WASIP1_LINKER", "RUSTFLAGS", "CARGO_ENCODED_RUSTFLAGS", "CARGO_TARGET_WASM32_WASIP1_RUSTFLAGS"]) test(`qualified CLI refuses unsupported compiler selection via ${name}`, async () => {
  await withCliReceiptFixture(async fixture => {
    fixture.env[name] = name.includes("FLAGS") ? "-C linker=/unresolved/linker" : fixture.node;
    const started = receiptCli(fixture, "inputs", "browser");
    expect(started.exitCode).not.toBe(0);
    expect(started.stderr.toString()).toContain(name);
  });
});

test("explicit active compiler is accepted and a Node dispatcher retarget is detected", async () => {
  await withCliReceiptFixture(async fixture => {
    fixture.env.RUSTC = fixture.rustc;
    const inputs = await snapshot(fixture);
    const alternate = join(fixture.root, "private/alternate/bin/node");
    await executable(alternate, `if [ "$1" = "-p" ]; then echo ${JSON.stringify(alternate)}; else echo 'fixture node 1'; fi`);
    await executable(join(fixture.root, "sdk/bin/node"), `exec ${JSON.stringify(alternate)} "$@"`);
    expect(receiptCli(fixture, "write", fixture.artifact, inputs).exitCode).not.toBe(0);
  });
});

async function browserProducerFixture(fixture: Parameters<typeof receiptCli>[0]) {
  const root = fixture.root;
  await copyFile(new URL("../../scripts/build-bun-browser.sh", import.meta.url), join(root, "scripts/build-bun-browser.sh"));
  await writeFile(join(root, "scripts/build-wasi-sysroot.ts"), "export {};\n");
  await executable(join(root, "scripts/sync-crypto.sh"), "exit 0");
  await writeFile(join(root, "env.sh"), `export TMPDIR=${JSON.stringify(join(root, "private"))}\n`);
  fixtureGit(root, "add", "scripts", "env.sh");
  fixtureGit(root, "commit", "-m", "synthetic browser producer, no compiler invocation");
  const raw = join(root, "private/target/wasm32-wasip1/release/bun.wasm");
  await executable(join(root, "fake-tool"), `
if [ "$1" = build ]; then
  printf '%s\\n' "$RUSTC" "$CARGO_TARGET_WASM32_WASIP1_LINKER" "$(command -v node)" > ${JSON.stringify(join(root, "dist/producer.txt"))}
  mkdir -p ${JSON.stringify(dirname(raw))}
  printf '\\000asm\\001\\000\\000\\000' > ${JSON.stringify(raw)}
  exit 0
fi
if [ "$1" = -O2 ]; then
  while [ "$1" != -o ]; do shift; done
  cp ${JSON.stringify(raw)} "$2"
  exit 0
fi
echo 'fixture tool 1'
`);
  fixture.env.BROWSER_CARGO_TARGET_DIR = join(root, "private/target");
  return Bun.spawnSync(["bash", join(root, "scripts/build-bun-browser.sh")], { env: fixture.env, cwd: root });
}

test("actual browser entry point uses pinned tools for a fixture-only artifact producer", async () => {
  await withCliReceiptFixture(async fixture => {
    const finished = await browserProducerFixture(fixture);
    expect(finished.stderr.toString()).toBe("");
    expect(finished.exitCode).toBe(0);
    expect((await readFile(join(fixture.root, "dist/producer.txt"), "utf8")).trim().split("\n")).toEqual([fixture.rustc, fixture.linker, fixture.node]);
    expect(await Bun.file(`${fixture.artifact}.build.json`).exists()).toBe(true);
  });
});

test("actual browser entry point stops before a fixture producer on an unresolved compiler", async () => {
  await withCliReceiptFixture(async fixture => {
    fixture.env.RUSTC = fixture.node;
    const finished = await browserProducerFixture(fixture);
    expect(finished.exitCode).not.toBe(0);
    expect(finished.stderr.toString()).toContain("RUSTC");
    expect(await Bun.file(join(fixture.root, "dist/producer.txt")).exists()).toBe(false);
    expect(await Bun.file(`${fixture.artifact}.build.json`).exists()).toBe(false);
  });
});


async function quickjsWrapperFixture(fixture: Parameters<typeof receiptCli>[0], status: number) {
  const root = fixture.root;
  const temporary = join(root, "private/t");
  await mkdir(temporary, { recursive: true });
  await mkdir(join(root, "jsc"));
  await mkdir(join(root, "scripts/src"), { recursive: true });
  for (const path of ["scripts/build.sh", "scripts/build-bun-core.sh", "scripts/build-engine-quickjs.sh", "scripts/build-engine-jsc.sh", "scripts/build-bun-jsc.sh", "scripts/src/transfer-fault.sh", "jsc/common.sh", "jsc/finalize.sh"]) {
    await copyFile(new URL(`../../${path}`, import.meta.url), join(root, path));
    await chmod(join(root, path), 0o700);
  }
  await writeFile(join(root, "jsc/common.sh"), (await readFile(join(root, "jsc/common.sh"), "utf8")) + "\ncheck_jsc_inputs_stamp() { :; }\n");
  await writeFile(join(root, "scripts/jsc-embedding.ts"), 'if (process.argv[2] === "inputs") console.log("{}");\n');
  await writeFile(join(root, "scripts/jsc-cloop-frame.ts"), 'const [command, path, ...extra] = process.argv.slice(2);\nif (command !== "check" || !path || extra.length || !WebAssembly.validate(await Bun.file(path).bytes())) throw new Error("Expected one valid synthetic side for the fixture-only frame check");\n');
  await writeFile(join(root, "env.sh"), `export TMPDIR=${JSON.stringify(temporary)}\nexport CC_wasm32_wasip1="$WASI_SDK_PATH/bin/clang"\n`);
  await writeFile(join(root, "scripts/build-wasi-sysroot.ts"), "export {};\n");
  await executable(join(root, "scripts/sync-crypto.sh"), "exit 0");
  await executable(join(root, "scripts/test-transpiler-example.sh"), "exit 0");
  const { core, side } = quickjsPair();
  const tagBytes = appendCustomSection(new Uint8Array(), ENGINE_SECTION, new TextEncoder().encode("quickjs")).length;
  await writeFile(join(root, "private/common-core.wasm"), core.subarray(0, core.length - tagBytes));
  await writeFile(join(root, "private/quickjs.wasm"), side);
  await writeFile(join(root, "private/jsc.wasm"), quickjsPair("jsc").side);
  await writeFile(join(root, "jsc-build/build/jsc/lib/libWTF.a"), "synthetic BUN_WASM_STACK_KIB\n");
  await mkdir(join(root, "crates/bunwasm-engine-jsc/src"), { recursive: true });
  await writeFile(join(root, "crates/bunwasm-engine-jsc/src/vm.rs"), "JSC source fixture\n");
  await writeFile(join(root, "crates/bunwasm-engine-quickjs/src/vm.rs"), "QuickJS source fixture\n");
  await executable(join(root, "fake-tool"), `
if [ "$1" = --version ]; then echo 'fixture tool 1'; exit 0; fi
if [ "$1" = tree ]; then echo 'bunwasm-cli v0.0.0'; exit 0; fi
if [ "$1" = fetch ]; then exit 0; fi
if [ "$1" = build ]; then
  kind=core
  for arg in "$@"; do
    case "$arg" in bunwasm-engine-quickjs) kind=quickjs;; bunwasm-engine-jsc) kind=jsc;; esac
  done
  printf '%s\n' "$kind" >> private/recipe-builds.log
  if [ "${status}" != 0 ]; then exit ${status}; fi
  output="$CARGO_TARGET_DIR/wasm32-wasip1/release"
  mkdir -p "$output"
  cp private/common-core.wasm "$output/bun.wasm"
  printf captured > "$output/libbunwasm_engine_quickjs.a"
  printf captured > "$output/libbunwasm_engine_jsc.a"
  exit 0
fi
case "\${0##*/}" in
  clang|clang++|wasm-ld)
    while [ "$1" != -o ]; do shift; done
    printf captured > "$2"; exit 0;;
  wasm-opt)
    while [ "$1" != -o ]; do shift; done
    cp private/common-core.wasm "$2"; exit 0;;
esac
printf 'fixture tool 1\n'
`);
  await executable(fixture.node, `
if [ "$1" = -p ]; then echo ${JSON.stringify(fixture.node)}; exit 0; fi
if [ "$1" = --version ]; then echo 'fixture node 1'; exit 0; fi
cp "private/$2.wasm" "$4"
`);
  await writeFile(fixture.rustc, `#!/bin/sh
if [ "$1" = -vV ] && [ -n "\${FIXTURE_DRIFT_AT:-}" ]; then
  count=$(cat private/drift-count 2>/dev/null || echo 0)
  count=$((count + 1)); echo "$count" > private/drift-count
  if [ "$count" = "$FIXTURE_DRIFT_AT" ]; then echo drift >> crates/fixture/src/lib.rs; fi
fi
` + (await readFile(fixture.rustc, "utf8")).replace(/^#![^\n]*\n/, ""));
  fixtureGit(root, "add", "scripts", "env.sh", "jsc", "crates");
  fixtureGit(root, "commit", "-m", "real source recipes with captured compilers and real receipts");
  fixture.env.CARGO_TARGET_DIR = join(root, "private/target");
  fixture.env.JSC_BUILD_DIR = join(root, "jsc-build");
  fixture.env.JSC_ENGINE_BUILD_DIR = join(root, "private/jsc-engine");
  fixture.env.CAGE = "";
  const paths = { core: join(root, "private/target/split-common/bun-core.wasm"), quickjs: join(root, "private/target/split-common/quickjs/engine.wasm"), jsc: join(root, "private/jsc-engine/engine.wasm") };
  fixture.env.BUN_CORE_BUILD_DIR = dirname(paths.core);
  const scripts = { core: "build-bun-core.sh", quickjs: "build.sh", jsc: "build-bun-jsc.sh" };
  const run = (kind: keyof typeof scripts) => Bun.spawnSync(["bash", join(root, "scripts", scripts[kind])], { cwd: root, env: fixture.env });
  const builds = async () => (await readFile(join(root, "private/recipe-builds.log"), "utf8")).trim().split("\n");
  return { core, side, temporary, paths, run, builds };
}

for (const status of [0, 42]) test(`executed native workflow wrapper publishes a tagged pair and cleans its snapshot after captured producer status ${status}`, async () => {
  await withCliReceiptFixture(async fixture => {
    const expected = await quickjsWrapperFixture(fixture, status);
    const finished = Bun.spawnSync(["bash", "-eu", "-o", "pipefail", "-c", quickjsNativeProducerFragment()], { cwd: fixture.root, env: fixture.env });
    expect(finished.stderr.toString()).toBe("");
    expect(finished.exitCode).toBe(status);
    expect(await readdir(expected.temporary)).toEqual([]);
    const artifact = join(fixture.root, "dist/bun.wasm");
    if (status !== 0) {
      expect(await Bun.file(`${artifact}.build.json`).exists()).toBe(false);
      return;
    }
    const core = await readFile(artifact);
    const side = await readFile(join(fixture.root, "dist/quickjs.wasm"));
    expect(core).toEqual(Buffer.from(expected.core));
    expect(side).toEqual(Buffer.from(expected.side));
    expect(programKind(new WebAssembly.Module(core))).toBe("quickjs");
    const receipt: unknown = await Bun.file(`${artifact}.build.json`).json();
    verifyGuestBuildReceipt(core, receipt);
    expect(receipt.sourceManifest.build).toBe("quickjs");
    expect(receipt.program.kind).toBe("quickjs");
    if (receipt.program.kind !== "quickjs") throw new Error("Expected QuickJS pair");
    expect(receipt.program.side).toEqual({ artifactSha256: hash(side), artifactBytes: side.length });
    expect(await Bun.file(join(fixture.root, "dist/quickjs.wasm.engine.json")).exists()).toBe(true);
  });
});

function succeeded(result: ReturnType<typeof Bun.spawnSync>) {
  expect(result.exitCode, result.stderr?.toString()).toBe(0);
}

async function committedDelta(root: string, path: string) {
  await writeFile(join(root, path), "changed source input\n");
  fixtureGit(root, "add", path);
  fixtureGit(root, "commit", "-m", `source delta ${path}`);
}

async function finalFiles(paths: { core: string; quickjs: string; jsc: string }) {
  const files = [paths.core, `${paths.core}.core.json`, paths.quickjs, `${paths.quickjs}.engine.json`, paths.jsc, `${paths.jsc}.engine.json`];
  return Promise.all(files.map(async path => ({ path, bytes: await Bun.file(path).exists() ? hash(await readFile(path)) : null })));
}

test("direct common-core producer reuses the same origin once for both engine wrappers", async () => {
  await withCliReceiptFixture(async fixture => {
    const recipe = await quickjsWrapperFixture(fixture, 0);
    succeeded(recipe.run("core"));
    const origin = await readFile(`${recipe.paths.core}.core.json`, "utf8");
    await committedDelta(fixture.root, "README.md");
    succeeded(recipe.run("core"));
    succeeded(recipe.run("quickjs"));
    succeeded(recipe.run("jsc"));
    expect(await recipe.builds()).toEqual(["core", "quickjs", "jsc"]);
    expect(await readFile(`${recipe.paths.core}.core.json`, "utf8")).toBe(origin);
    expect(await readdir(recipe.temporary)).toEqual([]);
  });
});

test("direct common-core producer prepares a changed release identity before strict reuse", async () => {
  await withCliReceiptFixture(async fixture => {
    const recipe = await quickjsWrapperFixture(fixture, 0);
    succeeded(recipe.run("core"));
    const receiptPath = `${recipe.paths.core}.core.json`;
    const origin = parseProgramReceipt(await Bun.file(receiptPath).json());
    const native = join(fixture.env.WASM_TOOLS!, "waffle-native", waffleRelease.sourceCommit, waffleRelease.packagePath);
    const builder = join(native, "scripts/build-wasi-libc.sh");
    const builderBefore = await readFile(builder);
    const sysroot = join(fixture.env.BUN_WASM_SYSROOT!, "bun-wasm-sysroot.json");
    const sysrootBefore = await readFile(sysroot);
    await writeFile(join(native, "package.json"), JSON.stringify({ version: "changed-release-fixture" }));
    const refreshed = recipe.run("core");
    succeeded(refreshed);
    expect(refreshed.stdout.toString()).not.toContain("verified reuse");
    const current = parseProgramReceipt(await Bun.file(receiptPath).json());
    expect(current.inputs.contentSha256).not.toBe(origin.inputs.contentSha256);
    expect(current.inputs.source).toEqual(origin.inputs.source);
    expect(await readFile(builder)).toEqual(builderBefore);
    expect(await readFile(sysroot)).toEqual(sysrootBefore);
    succeeded(recipe.run("core"));
    succeeded(recipe.run("quickjs"));
    succeeded(recipe.run("jsc"));
    expect(await recipe.builds()).toEqual(["core", "core", "quickjs", "jsc"]);
    expect(await readFile(receiptPath, "utf8")).toBe(JSON.stringify(current, null, 2) + "\n");
    expect(await readdir(recipe.temporary)).toEqual([]);
  });
});

test("real wrappers retain engines across a core delta and rebuild only each changed engine", async () => {
  await withCliReceiptFixture(async fixture => {
    const recipe = await quickjsWrapperFixture(fixture, 0);
    succeeded(recipe.run("quickjs"));
    succeeded(recipe.run("jsc"));
    expect(await recipe.builds()).toEqual(["core", "quickjs", "jsc"]);
    const quickjsOrigin = await readFile(`${recipe.paths.quickjs}.engine.json`, "utf8");
    const jscOrigin = await readFile(`${recipe.paths.jsc}.engine.json`, "utf8");
    const coreOrigin = await readFile(`${recipe.paths.core}.core.json`, "utf8");
    await committedDelta(fixture.root, "crates/fixture/src/lib.rs");
    succeeded(recipe.run("quickjs"));
    succeeded(recipe.run("jsc"));
    expect(await recipe.builds()).toEqual(["core", "quickjs", "jsc", "core"]);
    expect(await readFile(`${recipe.paths.core}.core.json`, "utf8")).not.toBe(coreOrigin);
    expect(await readFile(`${recipe.paths.quickjs}.engine.json`, "utf8")).toBe(quickjsOrigin);
    expect(await readFile(`${recipe.paths.jsc}.engine.json`, "utf8")).toBe(jscOrigin);
    const coreAfter = await readFile(`${recipe.paths.core}.core.json`, "utf8");
    await committedDelta(fixture.root, "crates/bunwasm-engine-quickjs/src/vm.rs");
    succeeded(recipe.run("quickjs"));
    succeeded(recipe.run("jsc"));
    expect(await recipe.builds()).toEqual(["core", "quickjs", "jsc", "core", "quickjs"]);
    expect(await readFile(`${recipe.paths.core}.core.json`, "utf8")).toBe(coreAfter);
    expect(await readFile(`${recipe.paths.jsc}.engine.json`, "utf8")).toBe(jscOrigin);
    const quickjsAfter = await readFile(`${recipe.paths.quickjs}.engine.json`, "utf8");
    expect(quickjsAfter).not.toBe(quickjsOrigin);
    await committedDelta(fixture.root, "crates/bunwasm-engine-jsc/src/vm.rs");
    succeeded(recipe.run("jsc"));
    succeeded(recipe.run("quickjs"));
    expect(await recipe.builds()).toEqual(["core", "quickjs", "jsc", "core", "quickjs", "jsc"]);
    expect(await readFile(`${recipe.paths.jsc}.engine.json`, "utf8")).not.toBe(jscOrigin);
    expect(await readFile(`${recipe.paths.quickjs}.engine.json`, "utf8")).toBe(quickjsAfter);
    expect(await readFile(`${recipe.paths.core}.core.json`, "utf8")).toBe(coreAfter);
    for (const path of [join(dirname(recipe.paths.core), "core-target"), join(dirname(recipe.paths.quickjs), "target"), join(dirname(recipe.paths.jsc), "target")]) expect(await Bun.file(join(path, "wasm32-wasip1/release/bun.wasm")).exists()).toBe(true);
    expect(await readdir(recipe.temporary)).toEqual([]);
  });
});

for (const kind of ["quickjs", "jsc"] as const) for (const damage of ["corrupt", "partial", "wrong-scope", "wrong-profile", "input-hash", "command-profile"]) {
  test(`${kind} wrapper preserves ${damage} output plus a source delta without retirement or compilation`, async () => {
    await withCliReceiptFixture(async fixture => {
      const recipe = await quickjsWrapperFixture(fixture, 0);
      succeeded(recipe.run(kind));
      const side = recipe.paths[kind];
      const receiptPath = `${side}.engine.json`;
      if (damage === "corrupt") await writeFile(side, "corrupt retained bytes");
      if (damage === "partial") await rm(receiptPath);
      if (damage === "wrong-profile") await writeFile(side, quickjsPair(kind === "jsc" ? "quickjs" : "jsc").side);
      if (damage === "wrong-scope" || damage === "input-hash" || damage === "wrong-profile" || damage === "command-profile") {
        const receipt = parseProgramReceipt(await Bun.file(receiptPath).json());
        if (!record(receipt.inputs.content)) throw new Error("Missing fixture content");
        const content = damage === "command-profile" ? { ...receipt.inputs.content, command: { target: "native" } } : receipt.inputs.content;
        const inputs = damage === "wrong-scope" ? { ...receipt.inputs, scope: "core" }
          : { ...receipt.inputs, content, contentSha256: damage === "input-hash" ? "0".repeat(64) : hash(JSON.stringify(content)) };
        const artifact = damage === "wrong-profile" ? { artifactSha256: hash(await readFile(side)), artifactBytes: (await readFile(side)).length } : receipt.artifact;
        await writeFile(receiptPath, JSON.stringify({ ...receipt, inputs, artifact }));
      }
      await committedDelta(fixture.root, "crates/fixture/src/lib.rs");
      const files = await finalFiles(recipe.paths);
      const builds = await recipe.builds();
      expect(recipe.run(kind).exitCode).not.toBe(0);
      expect(await finalFiles(recipe.paths)).toEqual(files);
      expect(await recipe.builds()).toEqual(builds);
    });
  });
}

test("wrapper preparation refuses start/end source drift before retiring valid stale outputs", async () => {
  await withCliReceiptFixture(async fixture => {
    const recipe = await quickjsWrapperFixture(fixture, 0);
    succeeded(recipe.run("quickjs"));
    await committedDelta(fixture.root, "crates/fixture/src/lib.rs");
    const files = await finalFiles(recipe.paths);
    const builds = await recipe.builds();
    const result = Bun.spawnSync([process.execPath, join(fixture.root, "scripts/guest-core-receipt.ts"), "prepare", "quickjs", recipe.paths.core, recipe.paths.quickjs], { cwd: fixture.root, env: { ...fixture.env, FIXTURE_DRIFT_AT: "4" } });
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain("source changed");
    expect(await readFile(join(fixture.root, "private/drift-count"), "utf8")).not.toBe("");
    expect(await finalFiles(recipe.paths)).toEqual(files);
    expect(await recipe.builds()).toEqual(builds);
  });
});

for (const caller of ["core", "quickjs"] as const) for (const damage of ["corrupt", "partial", "profile", "schema", "provenance"]) test(`core ${damage} plus source delta fails closed in ${caller} caller`, async () => {
  await withCliReceiptFixture(async fixture => {
    const recipe = await quickjsWrapperFixture(fixture, 0);
    succeeded(recipe.run("quickjs"));
    if (damage === "corrupt") await writeFile(recipe.paths.core, "corrupt core");
    if (damage === "partial") await rm(`${recipe.paths.core}.core.json`);
    if (damage === "schema" || damage === "provenance") {
      const path = `${recipe.paths.core}.core.json`;
      const receipt = parseProgramReceipt(await Bun.file(path).json());
      await writeFile(path, JSON.stringify(damage === "schema" ? { ...receipt, schema: 2 } : { ...receipt, inputs: { ...receipt.inputs, source: { ...receipt.inputs.source, head: "unrecorded" } } }));
    }
    if (damage === "profile") {
      const path = `${recipe.paths.core}.core.json`;
      const receipt = parseProgramReceipt(await Bun.file(path).json());
      if (!receipt.inputs.content || typeof receipt.inputs.content !== "object") throw new Error("Missing fixture input content");
      const content = { ...receipt.inputs.content, selection: { features: ["engine-split"] } };
      await writeFile(path, JSON.stringify({ ...receipt, inputs: { ...receipt.inputs, content, contentSha256: hash(JSON.stringify(content)) } }));
    }
    await committedDelta(fixture.root, "crates/fixture/src/lib.rs");
    const files = await finalFiles(recipe.paths);
    const builds = await recipe.builds();
    expect(recipe.run(caller).exitCode).not.toBe(0);
    expect(await finalFiles(recipe.paths)).toEqual(files);
    expect(await recipe.builds()).toEqual(builds);
  });
});


/** env.sh names its default sysroot from the Waffle pins beside it. */
async function copyEnvironment(root: string) {
  await copyFile(new URL("../../env.sh", import.meta.url), join(root, "env.sh"));
  await copyFile(new URL("../../scripts/waffle-release-inputs.json", import.meta.url), join(root, "scripts/waffle-release-inputs.json"));
}

for (const useRunner of [false, true]) test(`transpiler example scratch uses ${useRunner ? "RUNNER_TEMP" : "TMPDIR"} and cleans up before compilation failure`, async () => {
  await withReceiptFixture(async options => {
    const root = options.repository;
    const runner = join(root, "private/runner");
    const temporary = join(root, "private/tmp");
    const cargoHome = join(root, "private/cargo");
    const bin = join(cargoHome, "bin");
    const trace = join(root, "private/allocation");
    await Promise.all([runner, temporary, bin].map(path => mkdir(path, { recursive: true })));
    await copyEnvironment(root);
    await copyFile(new URL("../../scripts/test-transpiler-example.sh", import.meta.url), join(root, "scripts/test-transpiler-example.sh"));
    await writeFile(join(root, "scripts/build-wasi-sysroot.ts"), "export {};\n");
    await writeFile(join(bin, "cargo"), '#!/usr/bin/env bash\nprintf "stopped before compilation\\n"\nexit 42\n', { mode: 0o755 });
    await writeFile(join(bin, "mktemp"), '#!/usr/bin/env bash\nset -eu\nallocated=$("$REAL_MKTEMP" "$@")\nprintf "%s" "$allocated" > "$ALLOCATION_TRACE"\nprintf "%s\\n" "$allocated"\n', { mode: 0o755 });
    await writeFile(join(bin, "wasmtime"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const realMktemp = Bun.which("mktemp");
    if (!realMktemp) throw new Error("mktemp is required for the portable allocation control");
    const result = Bun.spawnSync(["bash", "scripts/test-transpiler-example.sh"], { cwd: root, env: {
      ...process.env, CARGO_HOME: cargoHome, TMPDIR: temporary, RUNNER_TEMP: useRunner ? runner : "", REAL_MKTEMP: realMktemp, ALLOCATION_TRACE: trace,
    }, timeout: 10_000 });
    expect(result.stderr.toString()).toBe("");
    expect(result.stdout.toString()).toContain("stopped before compilation");
    expect(result.exitCode).toBe(42);
    const allocation = await readFile(trace, "utf8");
    const selected = useRunner ? runner : temporary;
    expect(dirname(allocation)).toBe(selected);
    expect(await readdir(selected)).toEqual([]);
  });
});


for (const missing of ["wasmtime", "node"]) test(`transpiler example rejects missing ${missing} before sysroot setup or compilation`, async () => {
  await withReceiptFixture(async options => {
    const root = options.repository;
    const bin = join(root, "private/cargo/bin");
    const setupTrace = join(root, "private/sysroot-called");
    const compileTrace = join(root, "private/compiler-called");
    await mkdir(bin, { recursive: true });
    await copyEnvironment(root);
    await copyFile(new URL("../../scripts/test-transpiler-example.sh", import.meta.url), join(root, "scripts/test-transpiler-example.sh"));
    await writeFile(join(root, "scripts/build-wasi-sysroot.ts"), 'await Bun.write(process.env.SETUP_TRACE!, "called");\n');
    await writeFile(join(bin, "cargo"), '#!/bin/sh\nprintf called > "$COMPILE_TRACE"\nexit 42\n', { mode: 0o755 });
    for (const name of ["bun", "dirname", "mktemp", "diff", "rm", "node"]) {
      if (name === missing) continue;
      const command = Bun.which(name);
      if (!command) throw new Error(`Required fixture tool ${name} is missing`);
      await symlink(command, join(bin, name));
    }
    if (missing !== "wasmtime") await writeFile(join(bin, "wasmtime"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const result = Bun.spawnSync(["/bin/bash", "scripts/test-transpiler-example.sh"], { cwd: root, env: {
      ...process.env, PATH: bin, CARGO_HOME: dirname(bin), WASM_TOOLS: join(root, "private/no-tools"), WASI_SDK_PATH: join(root, "private/no-sdk"), SETUP_TRACE: setupTrace, COMPILE_TRACE: compileTrace,
    }, timeout: 10_000 });
    expect(result.exitCode).toBe(127);
    expect(result.stderr.toString()).toContain(`transpiler example requires '${missing}' on PATH`);
    expect(await Bun.file(setupTrace).exists()).toBe(false);
    expect(await Bun.file(compileTrace).exists()).toBe(false);
  });
});


test("TLS source drift changes the core inputs without invalidating separate engine inputs", async () => {
  await withReceiptFixture(async options => {
    const core = () => captureProgramInputs(options, "core", { features: ["engine-split"] });
    const quickjs = () => captureProgramInputs({ ...options, build: "quickjs" }, "quickjs");
    const jsc = () => captureProgramInputs({ ...options, build: "jsc" }, "jsc");
    const before = await Promise.all([core(), quickjs(), jsc()]);
    await writeFile(join(options.boringssl, "ssl/handshake.cc"), "changed TLS implementation\n");
    const after = await Promise.all([core(), quickjs(), jsc()]);
    expect(after[0]?.contentSha256).not.toBe(before[0]?.contentSha256);
    expect(after[1]).toEqual(before[1]);
    expect(after[2]).toEqual(before[2]);
  });
});

async function commitFiles(root: string, files: Record<string, string>, message: string) {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  fixtureGit(root, "add", "-f", ...Object.keys(files));
  fixtureGit(root, "commit", "-m", message);
}

test("modules a JSC build script includes with #[path] change only the JSC inputs", async () => {
  await withReceiptFixture(async options => {
    const root = options.repository;
    await commitFiles(root, {
      "crates/bunwasm-jsc/build.rs": '#[path = "../bunwasm-runtime/build/bun_version.rs"]\nmod bun_version;\nfn main() {}\n',
      "crates/bunwasm-runtime/build/bun_version.rs": '#[path = "version_text.rs"]\nmod version_text;\n',
      "crates/bunwasm-runtime/build/version_text.rs": "pub fn parse() {}\n",
    }, "JSC build script with shared modules");
    const jsc = () => captureProgramInputs({ ...options, build: "jsc" }, "jsc");
    const quickjs = () => captureProgramInputs({ ...options, build: "quickjs" }, "quickjs");
    const [jscBefore, quickjsBefore] = await Promise.all([jsc(), quickjs()]);
    // A module the included module includes counts too.
    await committedDelta(root, "crates/bunwasm-runtime/build/version_text.rs");
    const [jscNested, quickjsNested] = await Promise.all([jsc(), quickjs()]);
    expect(jscNested.contentSha256).not.toBe(jscBefore.contentSha256);
    expect(quickjsNested.contentSha256).toBe(quickjsBefore.contentSha256);
    await committedDelta(root, "crates/bunwasm-runtime/build/bun_version.rs");
    const [jscAfter, quickjsAfter] = await Promise.all([jsc(), quickjs()]);
    expect(jscAfter.contentSha256).not.toBe(jscNested.contentSha256);
    expect(quickjsAfter.contentSha256).toBe(quickjsBefore.contentSha256);
  });
});

// The JSC side's lib.rs include!s the shared side modules, which reach two QuickJS files
// (one through value_natives.rs) that no listed JSC path covers.
test("QuickJS modules the JSC side compiles through include! are JSC inputs", async () => {
  await withReceiptFixture(async options => {
    const root = options.repository;
    await commitFiles(root, {
      "crates/bunwasm-engine-jsc/src/lib.rs": 'include!("../../bunwasm-engine-quickjs/src/side_modules.rs");\nmod vm;\n',
      "crates/bunwasm-engine-jsc/src/vm.rs": "pub fn run() {}\n",
      "crates/bunwasm-engine-quickjs/src/side_modules.rs": '#[allow(dead_code)]\n#[path = "rejection_queue.rs"]\nmod rejection_queue;\n#[path = "value_natives.rs"]\nmod value_natives;\n',
      "crates/bunwasm-engine-quickjs/src/rejection_queue.rs": "pub fn queue() {}\n",
      "crates/bunwasm-engine-quickjs/src/value_natives.rs": '#[path = "runtime_js_measurement.rs"]\nmod measurement;\n',
      "crates/bunwasm-engine-quickjs/src/runtime_js_measurement.rs": "pub fn measure() {}\n",
    }, "JSC side with the shared side modules");
    const jsc = () => captureProgramInputs({ ...options, build: "jsc" }, "jsc");
    let previous = (await jsc()).contentSha256;
    // Leaf files first: a delta replaces a file's text, dropping what it referenced.
    for (const path of ["crates/bunwasm-engine-quickjs/src/rejection_queue.rs", "crates/bunwasm-engine-quickjs/src/runtime_js_measurement.rs", "crates/bunwasm-engine-quickjs/src/side_modules.rs"]) {
      await committedDelta(root, path);
      const current = (await jsc()).contentSha256;
      expect(current, path).not.toBe(previous);
      previous = current;
    }
  });
});

test("an absolute #[path] is resolved as absolute, not under the including file", async () => {
  await withReceiptFixture(async options => {
    const root = options.repository;
    const jsc = () => captureProgramInputs({ ...options, build: "jsc" }, "jsc");
    // An in-tree file sits where joining the absolute path onto the crate would land.
    await commitFiles(root, {
      "crates/bunwasm-jsc/build.rs": '#[path = "/external.rs"]\nmod external;\nfn main() {}\n',
      "crates/bunwasm-jsc/external.rs": "pub fn decoy() {}\n",
    }, "absolute include outside the repository");
    await expect(jsc()).rejects.toThrow("Rust source reference escapes the repository: crates/bunwasm-jsc/build.rs -> /external.rs");
    await commitFiles(root, {
      "crates/bunwasm-jsc/build.rs": `#[path = ${JSON.stringify(join(root, "crates/shared/absolute.rs"))}]\nmod absolute;\nfn main() {}\n`,
      "crates/shared/absolute.rs": "pub fn shared() {}\n",
    }, "absolute include inside the repository");
    const before = (await jsc()).contentSha256;
    await committedDelta(root, "crates/shared/absolute.rs");
    expect((await jsc()).contentSha256).not.toBe(before);
  });
});

for (const [label, target, message] of [
  ["outside the repository", "../../../outside.rs", "Rust source reference escapes the repository: crates/bunwasm-jsc/build.rs -> ../../../outside.rs"],
  ["to an uncommitted file", "../../private/generated.rs", "Rust source reference is not a committed file: crates/bunwasm-jsc/build.rs -> ../../private/generated.rs"],
  ["into imported Bun source", "../../vendor/bun/src/input.rs", "The jsc program reaches imported Bun source its receipt does not inventory: vendor/bun/src/input.rs"],
] as const) test(`a Rust source reference ${label} is refused`, async () => {
  await withReceiptFixture(async options => {
    const root = options.repository;
    await mkdir(join(root, "private"), { recursive: true });
    await writeFile(join(root, "private/generated.rs"), "pub fn generated() {}\n");
    await commitFiles(root, { "crates/bunwasm-jsc/build.rs": `#[path = ${JSON.stringify(target)}]\nmod referenced;\nfn main() {}\n` }, `reference ${label}`);
    await expect(captureProgramInputs({ ...options, build: "jsc" }, "jsc")).rejects.toThrow(message);
  });
});

test("this repository's JSC receipt covers the shared modules its side and build scripts compile", () => {
  const repository = new URL("../..", import.meta.url).pathname;
  expect(programRepositoryPaths(repository, "jsc", false)).toEqual(expect.arrayContaining([
    "crates/bunwasm-engine-quickjs/src/rejection_queue.rs",
    "crates/bunwasm-engine-quickjs/src/runtime_js_measurement.rs",
    "crates/bunwasm-runtime/build/bun_version.rs",
    "crates/bunwasm-runtime/build/engine_pin.rs",
  ]));
});
