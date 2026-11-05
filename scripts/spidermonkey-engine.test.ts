import assert from "node:assert/strict";
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { prepareEngineInputs, verifyEngineInputs } from "../spidermonkey/prepare-engine-inputs.ts";
import { captureInputs, convertSideInitializers, verifyPairReceipt, verifySide, writePairReceipt } from "./spidermonkey-side-core-receipt.ts";
import { quickjsPair } from "../tests/package/quickjs-plan-fixture.ts";

const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const put = (path: string, value: string | Uint8Array) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, value); };
const json = (path: string, value: unknown) => put(path, JSON.stringify(value, null, 2) + "\n");
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function readRecord(path: string): Record<string, unknown> {
  const value: unknown = JSON.parse(readFileSync(path, "utf8"));
  assert(record(value));
  return value;
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "bun-wasm-sm-side-core-"));
  const source = join(root, "source");
  mkdirSync(source);
  execFileSync("git", ["init", "--quiet", source]);
  execFileSync("git", ["-C", source, "-c", "user.name=N2 control", "-c", "user.email=n2@example.invalid", "commit", "--quiet", "--allow-empty", "-m", "fixture"]);
  const archive = join(root, "archive.a");
  const profile = join(root, "native-profile.json");
  const headers = join(root, "headers.json");
  const include = join(root, "include");
  const confdefs = join(root, "js-confdefs.h");
  put(archive, "admitted archive bytes");
  const nativeProfile = { profile: { intlApi: false, irregexpUnicode: "icu4x-subset", specialCase: "selected-data-generated", jit: false, sharedMemory: false, intlProvider: "FormatJS" },
    unicode: { engineTables: "17.0.0", icu4xData: "18.0.0" }, unsupported: ["U3 Final_Sigma"],
    u2Generation: { status: "synthetic" }, recipes: [], adapter: [], rust: [], generatedCustody: {} };
  json(profile, nativeProfile);
  put(confdefs, "#define JS_CODEGEN_NONE 1\n");
  put(join(include, "jsapi.h"), "header bytes");
  const manifest = [{ path: "jsapi.h", sha256: hash("header bytes") }];
  json(headers, manifest);
  const qualification = join(root, "QUALIFICATION.json");
  const compiledSource = { head: "1".repeat(40), tree: "2".repeat(40) };
  const nativeReceipt = join(root, "vm-library.json");
  const archiveIdentity = { path: archive, bytes: readFileSync(archive).byteLength, sha256: hash(readFileSync(archive)) };
  const headerIdentity = { count: 1, sha256: hash(readFileSync(headers)) };
  const native = { gate: "N1", scope: "fresh native library only; not N2, VM execution, G3 or complete ES RegExp",
    source: { commit: compiledSource.head, tree: compiledSource.tree, diffSha256: hash("") },
    ...nativeProfile, library: archive, bytes: archiveIdentity.bytes, sha256: archiveIdentity.sha256,
    headers: headerIdentity, confdefsSha256: hash(readFileSync(confdefs)), target: "wasm32-unknown-wasip1",
    toolchain: ["sdk/bin/clang++", "sdk/bin/clang++.cfg", "sdk/bin/llvm-ar", "sdk/bin/llvm-nm", "sysroot/bun-wasm-sysroot.json"].map(path => ({ path: join(root, path), sha256: hash(`synthetic ${path}`) })),
    compiler: "synthetic clang version", cbindgen: "cbindgen 0.29.4", cbindgenSha256: hash("cbindgen bytes"),
    commandInputs: { sdk: join(root, "sdk"), sysroot: join(root, "sysroot"), cargoHome: join(root, "cargo-home") },
    irregexpUnits: ["synthetic.cpp"], symbols: { added: ["synthetic_glue"] } };
  json(nativeReceipt, native);
  json(qualification, { gate: "N1", receiptSha256: hash(readFileSync(nativeReceipt)), sha256: native.sha256, bytes: native.bytes, headers: headerIdentity,
    irregexpUnits: native.irregexpUnits.length, addedRequirements: native.symbols.added, replay: true });
  const admission = join(root, "PARENT-NATIVE-BYTE-ADMISSION.json");
  json(admission, { status: "ADMITTED_FOR_CONTROLLED_N2_INPUTS", admitted: true,
    archive: { path: archive, bytes: readFileSync(archive).byteLength, sha256: hash(readFileSync(archive)) },
    headers: { includeRoot: include, manifest: headers, manifestSha256: hash(readFileSync(headers)), count: 1, confdefs, confdefsSha256: hash(readFileSync(confdefs)) },
    profile: { path: profile, sha256: hash(readFileSync(profile)) }, qualification: { path: qualification, sha256: hash(readFileSync(qualification)) },
    nativeReceipt: { path: nativeReceipt, sha256: hash(readFileSync(nativeReceipt)) }, compiledSource });
  return { root, source, admission, native: join(root, "native"), archive, profile, headers, confdefs, include, nativeReceipt, replay: qualification };
}

test("staging consumes only parent-admitted bytes and never emits a G2 receipt", () => {
  const f = fixture();
  try {
    prepareEngineInputs(f.admission, f.native);
    verifyEngineInputs(f.native);
    const receipt = readRecord(join(f.native, "native-inputs.json"));
    expect(receipt.status).toBe("ADMITTED_FOR_CONTROLLED_N2_INPUTS");
    expect(receipt.schema).toBe(3);
    expect(readFileSync(join(f.native, "vm-library.json"))).toEqual(readFileSync(f.nativeReceipt));
    expect(readFileSync(join(f.native, "qualification.json"))).toEqual(readFileSync(f.replay));
    assert(record(receipt.archive));
    expect(receipt.archive.path).toBe("libspidermonkey_bunwasm.a");
    expect(receipt).not.toHaveProperty("g1ReceiptSha256");
    expect(receipt).not.toHaveProperty("g2ReceiptSha256");
    expect(hash(readFileSync(join(f.native, "libspidermonkey_bunwasm.a")))).toBe(hash(readFileSync(f.archive)));
    expect(readFileSync(join(f.native, "include/jsapi.h"), "utf8")).toBe("header bytes");
    expect(() => prepareEngineInputs(f.admission, f.native)).not.toThrow();
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("unadmitted N1 evidence is rejected before staging", () => {
  const f = fixture();
  try {
    const admission = readRecord(f.admission);
    admission.admitted = false;
    json(f.admission, admission);
    expect(() => prepareEngineInputs(f.admission, f.native)).toThrow(/admission/);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("experimental pair validation and receipt bind both artifacts to one source and native input", () => {
  const f = fixture();
  const pair = quickjsPair("spidermonkey");
  try {
    prepareEngineInputs(f.admission, f.native);
    const inputs = captureInputs(f.source, f.native);
    verifySide(pair.side, pair.core, inputs);
    const core = join(f.root, "core.wasm"), side = join(f.root, "side.wasm"), receipt = join(f.root, "pair.json");
    put(core, pair.core); put(side, pair.side);
    const result = writePairReceipt(core, side, inputs, receipt);
    expect(result.experimental).toBe(true);
    expect(result.scope).toBe("spidermonkey-side-core");
    const pairReceipt = readRecord(receipt);
    assert(record(pairReceipt.native));
    expect(pairReceipt.native.receiptSha256).toBe(hash(readFileSync(join(f.native, "native-inputs.json"))));
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("SpiderMonkey build scripts stay outside normal engine/core/initializer receipts", () => {
  for (const recipe of ["build-engine-spidermonkey.sh", "build-bun-spidermonkey.sh"]) {
    const text = readFileSync(resolve("scripts", recipe), "utf8");
    expect(text).not.toContain("guest-engine-receipt.ts");
    expect(text).not.toContain("guest-core-receipt.ts");
    expect(text).not.toContain("engine-explicit-init.ts");
    expect(text).toContain("spidermonkey-side-core-receipt.ts");
  }
});


test("staging retains fresh build and replay provenance and rejects edited claims", () => {
  const f = fixture();
  try {
    prepareEngineInputs(f.admission, f.native);
    const path = join(f.native, "native-inputs.json");
    const receipt = readRecord(path);
    assert(record(receipt.nativeReceipt) && record(receipt.qualification));
    expect(receipt.nativeReceipt.sha256).toBe(hash(readFileSync(f.nativeReceipt)));
    expect(receipt.qualification.sha256).toBe(hash(readFileSync(f.replay)));
    expect(receipt).not.toHaveProperty("originalAttempt");
    expect(receipt).not.toHaveProperty("originalBuildToolchain");
    expect(receipt.admissionSha256).toBe(hash(readFileSync(f.admission)));
    receipt.nativeReceipt.sha256 = "0".repeat(64);
    json(path, receipt);
    expect(() => verifyEngineInputs(f.native)).toThrow(/provenance/);
    expect(() => prepareEngineInputs(f.admission, f.native)).toThrow(/relabeled/);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("header paths cannot escape the staged include directory", () => {
  const f = fixture();
  try {
    json(f.headers, [{ path: "/tmp/escaped.h", sha256: hash("header bytes") }]);
    const admission = readRecord(f.admission);
    assert(record(admission.headers));
    admission.headers.manifestSha256 = hash(readFileSync(f.headers));
    json(f.admission, admission);
    expect(() => prepareEngineInputs(f.admission, f.native)).toThrow(/header path/);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("pair replay rejects malformed identities and changed artifact bytes", () => {
  const f = fixture();
  const pair = quickjsPair("spidermonkey");
  try {
    prepareEngineInputs(f.admission, f.native);
    const inputs = captureInputs(f.source, f.native);
    const core = join(f.root, "core.wasm"), side = join(f.root, "side.wasm"), path = join(f.root, "pair.json");
    put(core, pair.core); put(side, pair.side);
    writePairReceipt(core, side, inputs, path);
    expect(verifyPairReceipt(core, side, path, inputs).experimental).toBe(true);
    const receipt = readRecord(path);
    assert(record(receipt.source));
    receipt.source.head = "invalid";
    json(path, receipt);
    expect(() => verifyPairReceipt(core, side, path, inputs)).toThrow(/source identity/);
    put(join(f.source, "changed"), "untracked");
    expect(() => captureInputs(f.source, f.native)).toThrow(/clean/);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

function implicitSide() {
  const u32 = (value: number): number[] => {
    const bytes: number[] = [];
    do { const next = value >>> 7; bytes.push((value & 127) | (next ? 128 : 0)); value = next; } while (value);
    return bytes;
  };
  const name = (text: string) => u32(text.length).concat(Array.from(new TextEncoder().encode(text)));
  const section = (id: number, payload: number[]) => [id].concat(u32(payload.length), payload);
  const imported = (label: string, descriptor: number[]) => name("env").concat(name(label), descriptor);
  const exported = (label: string, index: number) => name(label).concat([0], u32(index));
  const imports = [imported("core_checkpoint", [0, 0]), imported("memory", [2, 0, 1]),
    imported("__indirect_function_table", [1, 0x70, 0, 1]), imported("__stack_pointer", [3, 0x7f, 1])];
  const exports = [exported("__wasm_apply_data_relocs", 1), exported("__wasm_call_ctors", 2),
    exported("spidermonkey_register", 3), exported("spidermonkey_run", 4)]
    .concat(Array.from({ length: 125 }, (_, i) => exported(`extra_${i}`, 4)));
  return Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0].concat(
    section(0, name("dylink.0").concat([1, 4, 0, 0, 0, 0])), section(1, [1, 0x60, 0, 0]),
    section(2, u32(imports.length).concat(imports.flat())), section(3, [4, 0, 0, 0, 0]),
    section(7, u32(exports.length).concat(exports.flat())), section(8, [1]), section(10, [4].concat(Array.from({ length: 4 }, () => [2, 0, 0x0b]).flat()))));
}

test("initializer conversion uses global indices, preserves imports, and encodes large export vectors", () => {
  const input = implicitSide();
  const converted = convertSideInitializers(input);
  const module = new WebAssembly.Module(converted);
  expect(WebAssembly.Module.imports(module)).toEqual(WebAssembly.Module.imports(new WebAssembly.Module(input)));
  expect(WebAssembly.Module.exports(module)).toContainEqual({ name: "__stack_pointer", kind: "global" });
  expect(WebAssembly.Module.exports(module).length).toBe(132);
  expect(() => convertSideInitializers(converted)).toThrow();
  const memory = new WebAssembly.Memory({ initial: 1 });
  const stack = new WebAssembly.Global({ value: "i32", mutable: true }, 32768);
  const instance = new WebAssembly.Instance(module, { env: { memory, __stack_pointer: stack,
    __indirect_function_table: new WebAssembly.Table({ element: "anyfunc", initial: 1 }), core_checkpoint() {} } });
  expect(instance.exports.__stack_pointer).toBe(stack);
});

function withEngineFixture(run: (f: ReturnType<typeof fixture>) => void): void {
  const f = fixture();
  try { run(f); }
  finally { rmSync(f.root, { recursive: true, force: true }); }
}

function changeNative(f: ReturnType<typeof fixture>, change: (value: Record<string, unknown>) => void): void {
  const native = readRecord(f.nativeReceipt);
  change(native);
  json(f.nativeReceipt, native);
  const admission = readRecord(f.admission);
  assert(record(admission.nativeReceipt));
  admission.nativeReceipt.sha256 = hash(readFileSync(f.nativeReceipt));
  json(f.admission, admission);
}

for (const [name, qualification] of [
  ["artifact-only evidence", { status: "VERIFIED_ARTIFACT_ONLY", gate: "N1" }],
  ["failed qualification", { gate: "N1", replay: true, status: "FAILED" }],
  ["empty qualification", {}],
] as const) test(`staging rejects ${name} even with parent admission`, () => withEngineFixture(f => {
  json(f.replay, qualification);
  const admission = readRecord(f.admission);
  assert(record(admission.qualification));
  admission.qualification.sha256 = hash(readFileSync(f.replay));
  json(f.admission, admission);
  expect(() => prepareEngineInputs(f.admission, f.native)).toThrow(/Successful fresh N1 replay/);
}));

for (const key of ["gate", "receiptSha256", "sha256", "bytes", "headers", "irregexpUnits", "addedRequirements", "replay"]) {
  test(`staging rejects an initial or mismatched replay summary: ${key}`, () => withEngineFixture(f => {
    const summary = readRecord(f.replay);
    summary[key] = key === "replay" ? false : null;
    json(f.replay, summary);
    const admission = readRecord(f.admission);
    assert(record(admission.qualification));
    admission.qualification.sha256 = hash(readFileSync(f.replay));
    json(f.admission, admission);
    expect(() => prepareEngineInputs(f.admission, f.native)).toThrow(/Successful fresh N1 replay/);
  }));
}

for (const key of ["originalAttempt", "originalBuildToolchain"]) {
  test(`staging refuses fabricated historical claims: ${key}`, () => withEngineFixture(f => {
    const admission = readRecord(f.admission);
    admission[key] = key === "originalAttempt" ? { status: "FAILED" } : { originalCompilerProvenanceClaimed: false };
    json(f.admission, admission);
    expect(() => prepareEngineInputs(f.admission, f.native)).toThrow(/Historical failure claims/);
  }));
}

test("staging requires the fresh native receipt, not a relabeled historical admission", () => withEngineFixture(f => {
  const admission = readRecord(f.admission);
  delete admission.nativeReceipt;
  json(f.admission, admission);
  expect(() => prepareEngineInputs(f.admission, f.native)).toThrow(/Fresh N1 receipt/);
}));

test("staging rejects a native receipt from a different source or dirty build", () => withEngineFixture(f => {
  changeNative(f, value => { assert(record(value.source)); value.source.commit = "3".repeat(40); });
  expect(() => prepareEngineInputs(f.admission, f.native)).toThrow(/Compiled source/);
  changeNative(f, value => { assert(record(value.source)); value.source.commit = "1".repeat(40); value.source.tree = "4".repeat(40); });
  expect(() => prepareEngineInputs(f.admission, f.native)).toThrow(/Compiled source/);
  changeNative(f, value => { assert(record(value.source)); value.source.tree = "2".repeat(40); value.source.diffSha256 = hash("dirty source"); });
  expect(() => prepareEngineInputs(f.admission, f.native)).toThrow(/source must be clean/);
}));

for (const key of ["library", "bytes", "sha256", "headers", "confdefsSha256", "profile"]) {
  test(`staging binds parent-admitted ${key} to the native receipt`, () => withEngineFixture(f => {
    changeNative(f, value => { value[key] = null; });
    expect(() => prepareEngineInputs(f.admission, f.native)).toThrow(/differ/);
  }));
}

for (const key of ["target", "compiler", "cbindgen", "cbindgenSha256", "commandInputs", "toolchain"]) {
  test(`staging requires captured build provenance: ${key}`, () => withEngineFixture(f => {
    changeNative(f, value => { delete value[key]; });
    expect(() => prepareEngineInputs(f.admission, f.native)).toThrow();
  }));
}

test("staging rejects duplicate or malformed build toolchain identities", () => withEngineFixture(f => {
  changeNative(f, value => { assert(Array.isArray(value.toolchain)); value.toolchain.push(value.toolchain[0]); });
  expect(() => prepareEngineInputs(f.admission, f.native)).toThrow(/toolchain paths/);
  changeNative(f, value => { assert(Array.isArray(value.toolchain)); value.toolchain.pop(); assert(record(value.toolchain[0])); value.toolchain[0].sha256 = "invalid"; });
  expect(() => prepareEngineInputs(f.admission, f.native)).toThrow(/toolchain identity/);
}));

for (const key of ["archive", "profile", "headers", "confdefs", "nativeReceipt", "replay"] as const) {
  test(`staged verification rejects changed ${key} bytes and does not restamp`, () => withEngineFixture(f => {
    prepareEngineInputs(f.admission, f.native);
    const names = { archive: "libspidermonkey_bunwasm.a", profile: "native-profile.json", headers: "headers.json", confdefs: "js-confdefs.h", nativeReceipt: "vm-library.json", replay: "qualification.json" };
    const receipt = readFileSync(join(f.native, "native-inputs.json"));
    const path = join(f.native, names[key]);
    put(path, "changed staged bytes");
    expect(() => verifyEngineInputs(f.native)).toThrow();
    expect(readFileSync(path, "utf8")).toBe("changed staged bytes");
    expect(readFileSync(join(f.native, "native-inputs.json"))).toEqual(receipt);
  }));
}

test("staged verification uses its own admitted copies rather than original paths", () => withEngineFixture(f => {
  prepareEngineInputs(f.admission, f.native);
  for (const path of [f.archive, f.profile, f.headers, f.confdefs, f.nativeReceipt, f.replay]) rmSync(path);
  expect(() => verifyEngineInputs(f.native)).not.toThrow();
}));

test("replay must bind the whole source and toolchain receipt, not only matching archive bytes", () => withEngineFixture(f => {
  changeNative(f, value => { value.compiler = "another captured compiler"; });
  expect(() => prepareEngineInputs(f.admission, f.native)).toThrow(/Successful fresh N1 replay/);
}));

for (const key of ["profile", "unicode", "unsupported", "u2Generation", "recipes", "adapter", "rust", "generatedCustody"]) {
  test(`staging rejects a profile with omitted ${key} metadata`, () => withEngineFixture(f => {
    const profile = readRecord(f.profile);
    delete profile[key];
    json(f.profile, profile);
    const admission = readRecord(f.admission);
    assert(record(admission.profile));
    admission.profile.sha256 = hash(readFileSync(f.profile));
    json(f.admission, admission);
    expect(() => prepareEngineInputs(f.admission, f.native)).toThrow(/Native profile differs/);
  }));
}

test("staging refuses duplicated exported header paths", () => withEngineFixture(f => {
  const manifest: unknown = JSON.parse(readFileSync(f.headers, "utf8"));
  assert(Array.isArray(manifest));
  json(f.headers, manifest.concat(manifest));
  const admission = readRecord(f.admission);
  assert(record(admission.headers));
  admission.headers.count = 2;
  admission.headers.manifestSha256 = hash(readFileSync(f.headers));
  json(f.admission, admission);
  expect(() => prepareEngineInputs(f.admission, f.native)).toThrow(/Duplicate header path/);
}));
