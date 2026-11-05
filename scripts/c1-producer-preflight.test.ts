import { expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import inventory from "./c1-producer-inputs.json";
import { publicationEvidencePaths } from "./c1-controller-publication.ts";
import { C1_FD3, C1_SOURCE, fileIdentity, parseC1PreflightConfig, sha256, sourceIdentity, treeIdentity, copyTreeIdentity, validateReceipt, validateSourceIdentity, validateTools,
  type C1Policy, type C1PreflightConfig } from "./c1-producer-preflight.ts";
import { C1_UNIT, prepareC1PrivateRoot, runC1Preclaim, validateUnitAuthority } from "./c1-producer-launch.ts";

const sysrootBuilderSource = execFileSync("git", ["show", `${C1_SOURCE.head}:scripts/build-wasi-sysroot.ts`], { encoding: "utf8" });
const waffleInputsSource = execFileSync("git", ["show", `${C1_SOURCE.head}:scripts/waffle-release-inputs.ts`], { encoding: "utf8" });
function prepareSyntheticSysroot(source: string, sdk: string, sysroot: string, tools: string, tool: string): void {
  put(join(source, "scripts/build-wasi-sysroot.ts"), sysrootBuilderSource);
  put(join(source, "scripts/waffle-release-inputs.ts"), waffleInputsSource);
  for (const name of ["clang", "llvm-ar", "llvm-nm", "llvm-ranlib"]) {
    const command = join(sdk, "bin", name);
    put(command, "#!/bin/sh\nprintf 'synthetic SDK tool\\n'\n"); chmodSync(command, 0o700);
  }
  for (const name of ["cmake", "ninja"]) symlinkSync(tool, join(dirname(tool), name));
  for (const path of ["include/c++", "include/wasm32-wasip1/noeh", "lib/wasm32-wasip1/noeh"]) {
    const target = join(sdk, "share/wasi-sysroot", path); mkdirSync(target, { recursive: true });
    for (const archive of ["libc++.a", "libc++abi.a"]) put(join(target, archive));
    rmSync(join(sysroot, path), { recursive: true, force: true });
    mkdirSync(dirname(join(sysroot, path)), { recursive: true }); symlinkSync(target, join(sysroot, path));
  }
  const body = `
import {wasiSysrootInputs} from ${JSON.stringify(join(source, "scripts/build-wasi-sysroot.ts"))};
const inputs = await wasiSysrootInputs({waffle:${JSON.stringify(join(tools, "waffle-native/5f3d329f35be618e5b4d822c0ee933bbfd9a10f5/packages/waffle"))},sdk:${JSON.stringify(sdk)}});
const libcSha256 = new Bun.CryptoHasher('sha256').update(await Bun.file(${JSON.stringify(join(sysroot, "lib/wasm32-wasip1/libc.a"))}).arrayBuffer()).digest('hex');
process.stdout.write(JSON.stringify({...inputs,libcSha256}));`;
  put(join(sysroot, "bun-wasm-sysroot.json"), execFileSync(process.execPath, ["--eval", body], { encoding: "utf8", env: { ...process.env, PATH: `${dirname(tool)}:${process.env.PATH ?? ""}` } }));
}
function put(path: string, text = "fixture\n"): void {
  if (!path.startsWith(`${tmpdir()}/bun-wasm-c1-`)) throw Error(`test write outside owned fixture: ${path}`);
  mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text);
}
function commit(root: string): ReturnType<typeof sourceIdentity> {
  execFileSync("git", ["init", "-q", root]);
  execFileSync("git", ["-C", root, "add", "-f", "."]);
  execFileSync("git", ["-C", root, "-c", "user.name=C1 fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "synthetic input"]);
  return sourceIdentity(root);
}
function fixture(root: string): { config: C1PreflightConfig; policy: C1Policy } {
  const sourceRoot = join(root, "product"); mkdirSync(sourceRoot);
  const donors = join(root, "donors"); mkdirSync(donors);
  const copies: Record<string, ReturnType<typeof treeIdentity>> = {};
  for (const name of Object.keys(inventory.copies)) { mkdirSync(join(donors, name)); put(join(donors, name, "fixture")); }
  const bun = join(donors, "bun");
  for (const path of inventory.bunPaths) put(join(bun, path, path === "src" ? "lib.rs" : ""));
  for (const path of ["Cargo.toml", "vendor/lolhtml/Cargo.toml", "vendor/rust-argon2/Cargo.toml"]) put(join(bun, path), '[package]\nname="fixture"\nversion="0.0.0"\n');
  put(join(bun, "test/node_modules/fixture")); symlinkSync("../missing", join(bun, "test/node_modules/dangling"));
  const bunSource = commit(bun);
  const boring = join(donors, "boringssl"); for (const path of inventory.boringsslPaths) put(join(boring, path));
  for (const path of inventory.requiredSourcePaths.concat(inventory.requiredHelpers)) put(join(sourceRoot, path));
  put(join(sourceRoot, "scripts/sync-bun.sh"), `BUN_COMMIT=${bunSource.head}\n`);
  mkdirSync(join(sourceRoot, "patches/bun"), { recursive: true }); put(join(sourceRoot, "patches/bun/.keep"));
  put(join(sourceRoot, "tests/fixture/node_modules/pkg/index.js"), "tracked nested fixture\n");
  for (const [name, directory] of [["rootDependencies", ""], ["webDependencies", "web"], ["sandboxDependencies", "sandbox"]]) {
    for (const file of ["package.json", "bun.lock"]) {
      const content = file === "package.json" ? JSON.stringify({ dependencies: { "bash-web": `git+https://example.invalid/bash-web.git#${"a".repeat(40)}` } }) : "frozen\n";
      put(join(sourceRoot, directory!, file), content); put(join(donors, name!, "..", file), content);
    }
  }
  const jsc = join(root, "native/jsc"); const sdk = join(root, "native/sdk"); const sysroot = join(root, "native/sysroot"); const shell = join(root, "native/shell");
  for (const path of inventory.jscPaths.filter(path => path !== "webkit/.git")) put(join(jsc, path), path.endsWith("libWTF.a") ? "BUN_WASM_STACK_KIB" : "fixture\n");
  const webkit = join(jsc, "webkit"); put(join(webkit, "input"), "upstream\n");
  put(join(webkit, "Source/WebCore/omitted.txt"), "outside the required sparse source\n");
  const webkitSource = commit(webkit);
  put(join(webkit, "input"), "patched\n");
  put(join(sourceRoot, "jsc/webkit-wasi.patch"), execFileSync("git", ["-C", webkit, "diff"], { encoding: "utf8" }));
  put(join(sourceRoot, "jsc/common.sh"), `WEBKIT_COMMIT=${webkitSource.head}\njsc_inputs_hash() { printf '%s\\n' fixture; }\n`);
  put(join(jsc, "build/jsc/.bunwasm-inputs"), "fixture\n");
  const artifactPaths = inventory.jscPaths.filter(path => path.endsWith(".a") || ["jsc.wasm", "build/jsc/CMakeCache.txt", "build/jsc/compile_commands.json", "build/jsc/cmakeconfig.h"].includes(path));
  put(join(jsc, ".bunwasm-artifacts"), artifactPaths.map(path => `${fileIdentity(join(jsc, path)).sha256}  ${join(jsc, path)}\n`).join(""));
  for (const path of inventory.sdkPaths) put(join(sdk, path, ["lib/clang", "share/wasi-sysroot"].includes(path) ? "fixture" : ""));
  for (const path of inventory.sysrootPaths) put(join(sysroot, path, path === "include" ? "fixture.h" : ""));
  const nativeFiles = { "package.json": sha256("runtime-package"), "scripts/build-wasi-libc.sh": sha256("builder"), "patches/wasi-libc/preopen-scan.patch": sha256("patch") };
  for (const [path, text] of [["package.json", "runtime-package"], ["scripts/build-wasi-libc.sh", "builder"], ["patches/wasi-libc/preopen-scan.patch", "patch"]]) put(join(donors, "tools/waffle-native/5f3d329f35be618e5b4d822c0ee933bbfd9a10f5/packages/waffle", path!), text);
  put(join(sourceRoot, "scripts/waffle-release-inputs.json"), JSON.stringify({ sourceCommit: "5f3d329f35be618e5b4d822c0ee933bbfd9a10f5", packagePath: "packages/waffle", files: nativeFiles }));
  put(join(sysroot, "bun-wasm-sysroot.json"), JSON.stringify({ builderSha256: nativeFiles["scripts/build-wasi-libc.sh"], patchSha256: nativeFiles["patches/wasi-libc/preopen-scan.patch"], libcSha256: fileIdentity(join(sysroot, "lib/wasm32-wasip1/libc.a")).sha256, sdkVersion: readFileSync(join(sdk, "VERSION"), "utf8"), tools: [] }));
  put(join(shell, "bash-web-shell.wasm")); put(join(shell, "bash-web-env.wasm"));
  const shellFile = (file: string) => ({ ...fileIdentity(join(shell, file)), file });
  put(join(shell, "bash-web-guests.json"), JSON.stringify({ bashWeb: "a".repeat(40), guests: { "shell-engine.wasm": shellFile("bash-web-shell.wasm"), "env.wasm": shellFile("bash-web-env.wasm") } }));
  const rust = join(donors, "rustup/toolchain"); put(join(rust, "lib/rustlib/src/rust/library/Cargo.toml")); put(join(rust, "lib/rustlib/wasm32-wasip1/lib/libstd.rlib"));
  const tool = join(root, "tool"); put(tool, `#!/bin/sh\nprintf '%s\\n' '${rust}'\n`); chmodSync(tool, 0o700);
  const guard = join(root, "guard.ts"); put(guard, "synthetic guard is injected only by this test\n");
  const controller = join(root, "controller.py"); put(controller, "never executed\n");
  prepareSyntheticSysroot(sourceRoot, sdk, sysroot, join(donors, "tools"), tool);
  const publicationEvidence = publicationEvidencePaths({ jsc, shell });
  for (const path of publicationEvidence) put(path, "synthetic original evidence; no archive or guest execution\n");
  const runtime = join(root, "runtime.tgz"); const relay = join(root, "relay.tgz"); const programs = join(root, "programs.json"); const program = join(root, "program.tgz");
  put(runtime); put(relay); put(program);
  put(programs, JSON.stringify({ schema: inventory.tuple.programManifestSchema, tag: inventory.tuple.programs, runtime: { waffleHostInterface: 1 }, packages: [{ filename: "program.tgz", ...fileIdentity(program) }] }));
  const networkArtifact = join(root, "fd3.wasm"); put(networkArtifact, "synthetic fd3 input, never executed\n");
  const networkReceipt = join(root, "RECEIPT.json");
  put(networkReceipt, JSON.stringify({ owner: C1_FD3.owner, kind: C1_FD3.kind,
    artifact: { ...fileIdentity(networkArtifact), validWebAssembly: true, embeddedContractBytes: 12, embeddedContractUtf8: "waffle echo\\n" },
    fd3Contract: { fd: 3, launcher: "page-owned launcher already connects fd 3", stdin: "unused", argv: [], env: {}, guestSendsAndExpects: "waffle echo\\n", stdoutBytes: 12, observesEof: true, exitCode: 0, guestDialHost: null, guestDialPort: null } }));
  for (const path of inventory.copySelections.tools.filter(path => !path.startsWith("waffle-native"))) put(join(donors, "tools", path, path.endsWith("VERSION") ? "" : "fixture"));
  for (const name of Object.keys(inventory.copies)) copies[name] = copyTreeIdentity(name, join(donors, name));
  put(join(sourceRoot, "Cargo.toml"), "[workspace]\nmembers=[]\n");
  put(join(jsc, "build/jsc/compile_commands.json"), JSON.stringify([{ file: "/fixture/jsc.cpp", directory: jsc, command: "clang++ -c /fixture/jsc.cpp" }]));
  put(join(jsc, ".bunwasm-artifacts"), artifactPaths.map(path => `${fileIdentity(join(jsc, path)).sha256}  ${join(jsc, path)}\n`).join(""));
  const checksums = join(root, "SHA256SUMS"); put(checksums, `${fileIdentity(program).sha256}  program.tgz\n`);
  put(join(sourceRoot, "web/tests/browser-engine-interruption.ts"), productRunner);
  const source = commit(sourceRoot);
  const config: C1PreflightConfig = { sourceRoot, source, copies, privateRoot: join(root, "private"), reportRoot: join(root, "report"), artifactRoot: join(root, "artifact"), browserTmpRoot: shortBrowserRoot(),
    runtime: fileIdentity(runtime), relay: fileIdentity(relay), programs: fileIdentity(programs), programChecksums: fileIdentity(checksums), programArchives: [fileIdentity(program)],
    tools: inventory.requiredToolchain.map(name => ({ ...fileIdentity(name === "bun" ? process.execPath : tool), name })), helpers: inventory.requiredHelpers.map(path => fileIdentity(join(sourceRoot, path))),
    native: { jsc, sdk, sysroot, shell, files: inventory.jscPaths.filter(path => path !== "webkit/.git").map(path => fileIdentity(join(jsc, path))).concat([fileIdentity(join(sdk, "VERSION")), fileIdentity(join(sysroot, "bun-wasm-sysroot.json")), fileIdentity(join(sysroot, "lib/wasm32-wasip1/libc.a")), fileIdentity(join(shell, "bash-web-guests.json"))], publicationEvidence.map(fileIdentity)) },
    guard: { node: fileIdentity(Bun.which("node") ?? "/missing-node"), script: fileIdentity(guard) }, command: { executable: fileIdentity(tool), args: [controller], files: [fileIdentity(controller)] } };
  const receipt = fileIdentity(networkReceipt); const artifact = fileIdentity(networkArtifact);
  const policy: C1Policy = { source, network: { ...C1_FD3, receiptPath: receipt.path, receiptBytes: receipt.bytes, receiptSha256: receipt.sha256, artifactPath: artifact.path, artifactBytes: artifact.bytes, artifactSha256: artifact.sha256 },
    archives: { runtimeBytes: config.runtime.bytes, runtimeSha256: config.runtime.sha256, relayBytes: config.relay.bytes, relaySha256: config.relay.sha256 }, manifest: config.programs, guardSha256: config.guard.script.sha256, controllerTemplateSha256: fileIdentity(controller).sha256, toolPaths: () => Object.fromEntries(config.tools.map(value => [value.name, value.path])),
    publicationEvidence: native => { for (const path of publicationEvidencePaths(native)) fileIdentity(path); } };
  return { config, policy };
}
// Only a physically short root keeps the product matrix TMPDIR within 48 bytes.
const productRunner = execFileSync("git", ["show", `${C1_SOURCE.head}:web/tests/browser-engine-interruption.ts`], { encoding: "utf8" });
const shortBrowserRoot = () => `/tmp/c1${Math.random().toString(36).slice(2, 7).padEnd(5, "0")}`;
async function withFixture(run: (value: ReturnType<typeof fixture>) => void | Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "bun-wasm-c1-preclaim-"));
  let browser: string | undefined;
  try { const value = fixture(root); browser = value.config.browserTmpRoot; await run(value); }
  finally {
    rmSync(root, { recursive: true, force: true }); expect(existsSync(root)).toBe(false);
    if (browser) { expect(existsSync(browser)).toBe(false); rmSync(browser, { recursive: true, force: true }); }
  }
}
// The sourced recipe entry has its own executable tests in c1-producer-entry.test.ts.
// Here it is a recorder that sees the staged private root.
function recorded(calls: string[]) {
  return { authorize: () => { calls.push("authorize"); }, entry: (config: C1PreflightConfig) => { calls.push("entry"); expect(existsSync(config.privateRoot)).toBe(true); },
    guard: () => { calls.push("guard"); } };
}
async function refused(value: ReturnType<typeof fixture>): Promise<void> {
  const calls: string[] = [];
  await expect(runC1Preclaim(value.config, "launch", { policy: value.policy, ...recorded(calls) })).rejects.toThrow();
  expect(calls).toEqual([]);
  for (const path of [value.config.reportRoot, value.config.artifactRoot, value.config.privateRoot, value.config.browserTmpRoot]) expect(existsSync(path)).toBe(false);
}

test("pre-claim inventory rejects incomplete config rather than trusting a source-only shape", () => {
  expect(() => parseC1PreflightConfig({ sourceRoot: "/fixture", source: C1_SOURCE })).toThrow();
});
test("tool identities require an executable absolute command, not just matching bytes", () => {
  const root = mkdtempSync(join(tmpdir(), "bun-wasm-c1-executable-"));
  try { const path = join(root, "tool"); put(path); chmodSync(path, 0o600); expect(() => validateTools("toolchain", [{ ...fileIdentity(path), name: "node" }])).toThrow(); }
  finally { rmSync(root, { recursive: true, force: true }); }
});
test("production source identities cannot select the older control cohort", () => {
  expect(validateSourceIdentity(C1_SOURCE)).toEqual(C1_SOURCE);
  expect(() => validateSourceIdentity({ head: C1_SOURCE.baseHead, tree: C1_SOURCE.baseTree })).toThrow();
});
test("correct nonzero Network receipt derives size and hash together", () => withFixture(({ policy }) => {
  const bytes = readFileSync(policy.network.receiptPath);
  const value = validateReceipt(bytes, policy);
  expect(value.receipt.bytes).toBe(bytes.byteLength);
  expect(value.receipt.sha256).toBe(sha256(bytes)); expect(value.receipt.bytes).toBeGreaterThan(0);
}));
test("valid synthetic inputs reach the outer guard before private preparation", () => withFixture(async value => {
  const events: string[] = [];
  await runC1Preclaim(value.config, "launch", { policy: value.policy, authorize: () => {}, entry: (config, inputs) => {
    events.push("entry"); expect(existsSync(join(inputs, "vendor/boringssl/include/openssl/evp.h"))).toBe(true);
    expect(existsSync(join(config.privateRoot, inventory.copies.tools, "wasmtime/fixture"))).toBe(true);
    for (const path of inventory.receiptCanonicalTools) expect(existsSync(join(config.privateRoot, inventory.copies.tools, path))).toBe(false);
    expect(existsSync(join(config.sourceRoot, "vendor/boringssl"))).toBe(false);
  }, guard: async config => {
    expect(existsSync(config.privateRoot)).toBe(false); expect(existsSync(config.reportRoot)).toBe(false);
    events.push("guard"); mkdirSync(config.reportRoot);
    await prepareC1PrivateRoot(config, "claimed", product => { events.push("prepared"); expect(existsSync(join(product, "vendor/boringssl/include/openssl/evp.h"))).toBe(true); events.push("controller"); });
  } });
  expect(events).toEqual(["entry", "guard", "prepared", "controller"]); expect(existsSync(value.config.privateRoot)).toBe(false);
}));
test("dry-run prepares exact input snapshot, preserves tracked nested fixtures, then removes its private copies", () => withFixture(async value => {
  const calls: string[] = [];
  const result = await runC1Preclaim(value.config, "dry-run", { policy: value.policy, ...recorded(calls) });
  expect(calls).toEqual(["entry"]);
  expect(result.receipt.bytes).toBeGreaterThan(0); expect(existsSync(value.config.reportRoot)).toBe(false);
  await prepareC1PrivateRoot(value.config, "dry-run", product => {
    expect(readFileSync(join(product, "tests/fixture/node_modules/pkg/index.js"), "utf8")).toBe("tracked nested fixture\n");
    expect(existsSync(join(product, ".git"))).toBe(false);
  });
}));
test.each(inventory.boringsslPaths)("missing BoringSSL %s leaves outer report unclaimed", path => withFixture(value => {
  const copy = value.config.copies.boringssl; if (!copy) throw Error("fixture"); rmSync(join(copy.path, path), { recursive: true }); return refused(value);
}));
test.each(inventory.bunPaths)("missing Bun generated/path input %s fails before guard", path => withFixture(value => {
  const copy = value.config.copies.bun; if (!copy) throw Error("fixture"); rmSync(join(copy.path, path), { recursive: true }); return refused(value);
}));
test.each(["runtime", "relay", "programs", "programChecksums"] as const)("missing %s archive fails before guard", key => withFixture(value => { rmSync(value.config[key].path); return refused(value); }));
test.each(["tool", "helper", "controller", "native receipt", "program archive", "copy digest", "guard identity", "guard command"])("mismatched %s fails before guard", kind => withFixture(value => {
  const c = value.config;
  const paths: Record<string, string | undefined> = { tool: c.tools.find(entry => entry.name === "cargo")?.path, helper: c.helpers[0]?.path, controller: c.command.files[0]?.path,
    "native receipt": join(c.native.jsc, ".bunwasm-artifacts"), "program archive": c.programArchives[0]?.path, "copy digest": c.copies.cargo?.path, "guard identity": c.guard.script.path, "guard command": c.command.executable.path };
  const path = paths[kind]; if (!path) throw Error("fixture");
  if (kind === "copy digest") put(join(path, "extra"));
  else put(path, "changed\n");
  return refused(value);
}));
test.each(["corrupt", "malformed", "owner", "kind", "fd", "contract", "artifact path", "artifact bytes"])("Network %s fails before guard", kind => withFixture(value => {
  const path = value.policy.network.receiptPath;
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  if (kind === "owner" || kind === "kind") parsed[kind] = "wrong";
  if (kind === "fd") parsed.fd3Contract.fd = 0;
  if (kind === "contract") parsed.fd3Contract.observesEof = false;
  if (kind === "artifact path") parsed.artifact.path = "/wrong";
  if (kind === "artifact bytes") parsed.artifact.bytes = 0;
  put(path, kind === "malformed" ? "not JSON" : JSON.stringify(parsed) + (kind === "corrupt" ? "corrupt" : ""));
  if (kind !== "corrupt") value.policy = { ...value.policy, network: { ...value.policy.network, receiptBytes: fileIdentity(path).bytes, receiptSha256: fileIdentity(path).sha256 } };
  return refused(value);
}));
test("Network artifact corruption is checked against the authenticated receipt", () => withFixture(value => { put(value.policy.network.artifactPath, "changed"); return refused(value); }));
test("the real entry calls the outer PR458 guard, not the older product producer", () => {
  const source = readFileSync(new URL("./c1-producer-launch.ts", import.meta.url), "utf8");
  expect(source).toContain('config.guard.script.path, "--report-root", config.reportRoot, "--", process.execPath');
  expect(source).not.toContain('"engine-producer.ts"');
});

test("the exact preserved PR458 entry claims only a synthetic report before invoking its preparer", () => withFixture(value => {
  const root = dirname(value.config.reportRoot);
  const marker = join(root, "order.json");
  const guard = join(import.meta.dir, "producer-start.ts");
  expect(fileIdentity(guard).sha256).toBe(inventory.guardSha256);
  const node = Bun.which("node"); if (!node) throw Error("Node required");
  execFileSync(node, [guard, "--report-root", value.config.reportRoot, "--", node, "-e", 'require("fs").writeFileSync(process.argv[1],JSON.stringify({claimed:require("fs").existsSync(process.env.BUN_WASM_PRODUCER_REPORT_ROOT)}))', marker]);
  expect(JSON.parse(readFileSync(marker, "utf8"))).toEqual({ claimed: true });
}));

test("failure after staging removes only owned copies and keeps the original input trees", () => withFixture(async value => {
  const before = copyTreeIdentity("bun", value.config.copies.bun!.path);
  await expect(prepareC1PrivateRoot(value.config, "dry-run", () => { throw Error("consumer failed"); })).rejects.toThrow("consumer failed");
  expect(existsSync(value.config.privateRoot)).toBe(false);
  expect(copyTreeIdentity("bun", value.config.copies.bun!.path)).toEqual(before);
}));
test("cancellation stops private preparation and cannot invoke its consumer", () => withFixture(async value => {
  const abort = new AbortController(); let invoked = false;
  const timer = setTimeout(() => abort.abort(new Error("test cancellation")), 10);
  try { await expect(prepareC1PrivateRoot(value.config, "dry-run", () => { invoked = true; }, abort.signal)).rejects.toThrow(); }
  finally { clearTimeout(timer); }
  expect(invoked).toBe(false); expect(existsSync(value.config.privateRoot)).toBe(false);
}));

test("tracked relative dangling fixtures survive preparation and internal cache aliases become private", () => withFixture(async value => {
  const { symlinkSync, readlinkSync } = await import("node:fs");
  const bun = value.config.copies.bun; const cache = value.config.copies.bunCache;
  if (!bun || !cache) throw Error("fixture input");
  const alias = join(cache.path, "absolute-internal"); symlinkSync(join(cache.path, "fixture"), alias);
  const config = { ...value.config, copies: { ...value.config.copies, bun: copyTreeIdentity("bun", bun.path), bunCache: copyTreeIdentity("bunCache", cache.path) } };
  await prepareC1PrivateRoot(config, "dry-run", product => {
    expect(readlinkSync(join(product, "vendor/bun/test/node_modules/dangling"))).toBe("../missing");
    expect(readlinkSync(join(config.privateRoot, "setup/bun-cache/absolute-internal"))).toBe("fixture");
  });
}));

test("the real controller template is adapted after claim without repeating private setup or independent Network measurements", async () => {
  const { preparedController } = await import("./c1-producer-controller.ts");
  const original = readFileSync(join(import.meta.dir, "fixtures/c1-unit3-controller.txt"), "utf8");
  const controller = preparedController(original);
  expect(controller).not.toContain("C1_FD3_RECEIPT_BYTES"); expect(controller).not.toContain("C1_FD3_ARTIFACT_SHA256");
  expect(controller).not.toContain("bun install --"); expect(controller).not.toContain("cp -a --reflink=auto /work/cache");
  expect(controller).toContain("scripts/build-bun-browser.sh"); expect(controller).toContain("scripts/build-bun-tools.sh");
  expect(controller.indexOf("browser-producer.log")).toBeLessThan(controller.indexOf("split-producer.log"));
  expect(controller.indexOf("signal.signal(signal.SIGTERM")).toBeLessThan(controller.indexOf("setup(); produce()"));
  expect(() => preparedController(original + "changed")).toThrow("template identity mismatch");
  execFileSync("/usr/bin/python3", ["-c", "import ast,sys;ast.parse(sys.stdin.read())"], { input: controller });
});

test("an omitted tool or helper cannot reach the guard", () => withFixture(async value => {
  await refused({ ...value, config: { ...value.config, tools: value.config.tools.slice(1) } });
  await refused({ ...value, config: { ...value.config, helpers: value.config.helpers.slice(1) } });
}));
test("changed copied bytes are rejected before the consumer and removed", () => withFixture(async value => {
  const copy = value.config.copies.cargo; if (!copy) throw Error("fixture");
  put(join(copy.path, "changed-after-validation")); let consumer = false;
  await expect(prepareC1PrivateRoot(value.config, "dry-run", () => { consumer = true; })).rejects.toThrow("staged copy differs");
  expect(consumer).toBe(false); expect(existsSync(value.config.privateRoot)).toBe(false);
}));


test("delivery sealing inventories payload once and authenticates the manifest externally", async () => {
  const { preparedController } = await import("./c1-producer-controller.ts");
  const controller = preparedController(readFileSync(join(import.meta.dir, "fixtures/c1-unit3-controller.txt"), "utf8"));
  const root = mkdtempSync(join(tmpdir(), "bun-wasm-c1-delivery-"));
  try {
    execFileSync("/usr/bin/python3", ["-c", `
import ast, hashlib, json, os, sys
from pathlib import Path
root = Path(sys.argv[1])
delivery = root / 'delivery'; delivery.mkdir()
(delivery / 'payload.wasm').write_bytes(b'synthetic payload, never executed')
(delivery / 'inputs').mkdir()
(delivery / 'inputs/ADMISSION.json').write_text('{}')
report = root / 'report'; report.mkdir()
module = ast.parse(sys.stdin.read())
names = ['dump', 'digest', 'inventory']
helpers = [node for node in module.body if isinstance(node, ast.FunctionDef) and node.name in names]
stage = next(node for node in module.body if isinstance(node, ast.FunctionDef) and node.name == 'stage_delivery')
start = next(i for i, node in enumerate(stage.body) if isinstance(node, ast.Assign) and any(isinstance(target, ast.Name) and target.id == 'files' for target in node.targets))
scope = dict(Path=Path, hashlib=hashlib, json=json, delivery=delivery, ARTIFACT=root, REPORT=report, EXPECTED_HEAD='synthetic', EXPECTED_TREE='synthetic')
try:
    exec(compile(ast.Module(body=helpers, type_ignores=[]), '<controller-helpers>', 'exec'), scope)
    exec(compile(ast.Module(body=stage.body[start:], type_ignores=[]), '<controller-seal>', 'exec'), scope)
    manifest = json.loads((delivery / 'DELIVERY.json').read_text())
    assert all(row['path'] != 'DELIVERY.json' for row in manifest['files']), 'DELIVERY.json must not inventory its own bytes'
    payload = [row for row in scope['inventory'](delivery) if row['path'] != 'DELIVERY.json']
    assert manifest['files'] == payload, 'every payload entry must match final bytes exactly'
    result = json.loads((root / 'RESULT.json').read_text())
    assert result['deliverySha256'] == scope['digest'](delivery / 'DELIVERY.json')['sha256'], 'outer result must bind final manifest'
    assert result['parentByteIntake'] is None and result['c1HostQualification'] is None
finally:
    for path in root.rglob('*'):
        path.chmod(0o700 if path.is_dir() else 0o600)
`, root], { input: controller });
  } finally {
    rmSync(root, { recursive: true, force: true });
    expect(existsSync(root)).toBe(false);
  }
});

test("sparse WebKit preflight accepts omitted files but rejects changed required source without touching its index", () => withFixture(async value => {
  const webkit = join(value.config.native.jsc, "webkit");
  execFileSync("git", ["-C", webkit, "sparse-checkout", "init", "--cone"]);
  execFileSync("git", ["-C", webkit, "sparse-checkout", "set", "Source/JavaScriptCore"]);
  expect(existsSync(join(webkit, "Source/WebCore/omitted.txt"))).toBe(false);
  const index = fileIdentity(join(webkit, ".git/index"));
  const head = execFileSync("git", ["-C", webkit, "rev-parse", "HEAD"], { encoding: "utf8" });
  await runC1Preclaim(value.config, "check", { policy: value.policy, entry: () => {} });
  expect(fileIdentity(index.path)).toEqual(index);
  put(join(webkit, "Source/JavaScriptCore/runtime/OptionsList.h"), "changed required source\n");
  const config = { ...value.config, native: { ...value.config.native, files: value.config.native.files.map(file => fileIdentity(file.path)) } };
  await expect(runC1Preclaim(config, "check", { policy: value.policy, entry: () => {} })).rejects.toThrow("diff --quiet");
  expect(fileIdentity(index.path)).toEqual(index);
  expect(execFileSync("git", ["-C", webkit, "rev-parse", "HEAD"], { encoding: "utf8" })).toBe(head);
  for (const path of [config.reportRoot, config.artifactRoot, config.privateRoot]) expect(existsSync(path)).toBe(false);
}));

test("cancellation drains TERM-ignoring recipes before removing private inputs and product outputs", () => withFixture(async value => {
  const { inputCommand } = await import("./c1-producer-process.ts");
  const { readFile } = await import("node:fs/promises");
  const marker = join(dirname(value.config.privateRoot), "recipe.json");
  const abort = new AbortController();
  let recipe = 0;
  mkdirSync(value.config.reportRoot);
  const running = prepareC1PrivateRoot(value.config, "claimed", async product => {
    const command = inputCommand("/usr/bin/python3", ["-c", `
import json, os, signal, sys, time
from pathlib import Path
root = Path(sys.argv[1]); marker = Path(sys.argv[2])
(root / 'dist').mkdir(); (root / 'web/dist').mkdir(parents=True)
if os.fork() == 0:
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    marker.write_text(json.dumps({'pid':os.getpid()}))
    while True: time.sleep(1)
signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
while True: time.sleep(1)
`, product, marker], { cwd: product, signal: abort.signal, terminationGraceMs: 50 });
    try {
      const deadline = Date.now() + 3000;
      while (!existsSync(marker) && Date.now() < deadline) await Bun.sleep(10);
      const record = JSON.parse(await readFile(marker, "utf8"));
      recipe = record.pid;
      expect(recipe).toBeGreaterThan(0);
      abort.abort(new Error("synthetic recipe cancellation"));
      await command;
    } finally {
      abort.abort();
      await command.catch(() => {});
    }
  }, abort.signal);
  try {
    await expect(running).rejects.toThrow();
    const stat = existsSync(`/proc/${recipe}/stat`) ? readFileSync(`/proc/${recipe}/stat`, "utf8") : "";
    expect(stat && stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] !== "Z").toBeFalsy();
    for (const path of [value.config.privateRoot, join(value.config.sourceRoot, "dist"), join(value.config.sourceRoot, "web/dist")]) expect(existsSync(path)).toBe(false);
    expect(JSON.parse(readFileSync(join(value.config.reportRoot, "cleanup.json"), "utf8"))).toMatchObject({ sourceClean: true, scratchAbsent: true, reportRetained: true });
  } finally {
    if (recipe) { try { process.kill(recipe, "SIGKILL"); } catch {} }
  }
}));


test("a launch reaches the read-only sourced entry only after unit authority", () => withFixture(async value => {
  const calls: string[] = [];
  await expect(runC1Preclaim(value.config, "launch", { policy: value.policy, entry: () => { calls.push("entry"); }, guard: () => { calls.push("guard"); } })).rejects.toThrow("unit 6 authority");
  await expect(runC1Preclaim(value.config, "launch", { policy: value.policy, ...recorded(calls), authorize: () => { calls.push("authorize"); throw Error("refused authority"); } })).rejects.toThrow("refused authority");
  expect(calls).toEqual(["authorize"]);
  await runC1Preclaim(value.config, "check", { policy: value.policy, ...recorded(calls) });
  expect(calls).toEqual(["authorize", "entry"]);
  for (const path of [value.config.reportRoot, value.config.artifactRoot, value.config.privateRoot]) expect(existsSync(path)).toBe(false);
}));

test("a failed sourced entry leaves every root unclaimed and never reaches the guard", () => withFixture(async value => {
  const calls: string[] = [];
  await expect(runC1Preclaim(value.config, "launch", { policy: value.policy, ...recorded(calls), entry: () => { calls.push("entry"); throw Error("Sysroot inputs changed"); } })).rejects.toThrow("Sysroot inputs changed");
  expect(calls).toEqual(["authorize", "entry"]);
  for (const path of [value.config.reportRoot, value.config.artifactRoot, value.config.privateRoot]) expect(existsSync(path)).toBe(false);
}));

function unitAuthority(config: C1PreflightConfig, control: { head: string; tree: string }, configSha256: string, unit: string = C1_UNIT) {
  return { unit, producerAuthorized: true, authorizedUnits: 1, source: { runnerFixCommit: config.source.head, runnerFixTree: config.source.tree },
    freshRoots: { reportRoot: config.reportRoot, artifactRoot: config.artifactRoot, privateRoot: config.privateRoot, browserTmpRoot: config.browserTmpRoot }, control, candidateConfig: { sha256: configSha256 } };
}
test("launch accepts only the fresh unit 6 record bound to this config, its roots and this control", () => withFixture(value => {
  const control = { head: "c".repeat(40), tree: "d".repeat(40) }; const digest = "e".repeat(64);
  const authority = unitAuthority(value.config, control, digest);
  expect(C1_UNIT).toBe("6");
  expect(() => validateUnitAuthority(authority, value.config, digest, control)).not.toThrow();
  for (const exhausted of ["4", "5"]) expect(() => validateUnitAuthority(unitAuthority(value.config, control, digest, exhausted), value.config, digest, control)).toThrow(`unit ${exhausted} authority is exhausted`);
  const changed: unknown[] = [{ ...authority, authorizedUnits: 2 }, { ...authority, producerAuthorized: "yes" }, { ...authority, unit: "7" },
    { ...authority, source: { ...authority.source, runnerFixTree: "0".repeat(40) } }, { ...authority, freshRoots: { ...authority.freshRoots, privateRoot: "/work/tmp/bun-wasm-c1-u4-1104-01" } },
    { ...authority, freshRoots: { ...authority.freshRoots, browserTmpRoot: undefined } }, { ...authority, freshRoots: { ...authority.freshRoots, browserTmpRoot: "/work/tmp/x9" } },
    { ...authority, control: { ...control, head: "f".repeat(40) } }, { ...authority, candidateConfig: { sha256: "0".repeat(64) } }, { ...authority, candidateConfig: undefined }];
  for (const record of changed) expect(() => validateUnitAuthority(record, value.config, digest, control)).toThrow("unit 6");
}));

test("a browser scratch root that expands past Chromium's socket margin, resolves elsewhere or exists never reaches the guard", () => withFixture(async value => {
  // Unit 5's 34-byte private /t root: the product matrix made it 70 bytes.
  await refused({ ...value, config: { ...value.config, browserTmpRoot: join(value.config.privateRoot, "t") } });
  const parent = `/tmp/c1l${Math.random().toString(36).slice(2, 4)}`; symlinkSync(tmpdir(), parent);
  try { await refused({ ...value, config: { ...value.config, browserTmpRoot: join(parent, "b") } }); }
  finally { rmSync(parent, { force: true }); }
  const calls: string[] = []; mkdirSync(value.config.browserTmpRoot);
  try { await expect(runC1Preclaim(value.config, "launch", { policy: value.policy, ...recorded(calls) })).rejects.toThrow(`fresh root already exists or is invalid: ${value.config.browserTmpRoot}`); }
  finally { rmSync(value.config.browserTmpRoot, { recursive: true }); }
  expect(calls).toEqual([]);
}));
test("the browser scratch root is created with the private root and removed after the owner drains", () => withFixture(async value => {
  await prepareC1PrivateRoot(value.config, "dry-run", () => {
    const stat = lstatSync(value.config.browserTmpRoot); expect(stat.isDirectory()).toBe(true); expect(stat.mode & 0o777).toBe(0o700);
  });
  expect(existsSync(value.config.browserTmpRoot)).toBe(false);
  await expect(prepareC1PrivateRoot(value.config, "dry-run", () => { writeFileSync(join(value.config.browserTmpRoot, "browser-left"), ""); throw Error("consumer failed"); })).rejects.toThrow("consumer failed");
  expect(existsSync(value.config.browserTmpRoot)).toBe(false);
}));

test("original publication evidence cannot be omitted from native identities before claim", () => withFixture(async value => {
  const evidence = new Set(publicationEvidencePaths(value.config.native));
  const config = { ...value.config, native: { ...value.config.native, files: value.config.native.files.filter(file => !evidence.has(file.path)) } };
  await refused({ ...value, config });
}));

test("a missing original shell ZIP leaves the report unclaimed", () => withFixture(async value => {
  const zip = publicationEvidencePaths(value.config.native).find(path => path.endsWith("/original-native.zip"));
  if (!zip) throw Error("fixture ZIP missing");
  rmSync(zip);
  await refused(value);
}));
