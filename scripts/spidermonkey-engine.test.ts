import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { prepareEngineInputs, verifyEngineInputs } from "../spidermonkey/prepare-engine-inputs.ts";
import { captureInputs, verifySide, writePairReceipt } from "./spidermonkey-side-core-receipt.ts";
import { quickjsPair } from "../tests/package/quickjs-plan-fixture.ts";

const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const put = (path: string, value: string | Uint8Array) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, value); };
const json = (path: string, value: unknown) => put(path, JSON.stringify(value, null, 2) + "\n");

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "bun-wasm-sm-side-core-"));
  const source = join(root, "source");
  mkdirSync(join(source, ".git"), { recursive: true });
  const archive = join(root, "archive.a");
  const profile = join(root, "native-profile.json");
  const headers = join(root, "headers.json");
  const include = join(root, "include");
  const confdefs = join(root, "js-confdefs.h");
  put(archive, "admitted archive bytes");
  put(profile, "{\"profile\":\"split\"}\n");
  put(confdefs, "#define JS_CODEGEN_NONE 1\n");
  put(join(include, "jsapi.h"), "header bytes");
  const manifest = [{ path: "jsapi.h", sha256: hash("header bytes") }];
  json(headers, manifest);
  const qualification = join(root, "QUALIFICATION.json");
  json(qualification, { status: "VERIFIED_ARTIFACT_ONLY" });
  const admission = join(root, "PARENT-NATIVE-BYTE-ADMISSION.json");
  json(admission, { status: "ADMITTED_FOR_CONTROLLED_N2_INPUTS", admitted: true,
    archive: { path: archive, bytes: readFileSync(archive).byteLength, sha256: hash(readFileSync(archive)) },
    headers: { includeRoot: include, manifest: headers, manifestSha256: hash(readFileSync(headers)), count: 1, confdefs, confdefsSha256: hash(readFileSync(confdefs)) },
    profile: { path: profile, sha256: hash(readFileSync(profile)) }, qualification: { path: qualification, sha256: hash(readFileSync(qualification)) },
    compiledSource: { head: "1a53e2123e4876be671a9a03eb025ae569795001", tree: "c494195936b4b23bfc8bef9fdcb624e513fa82e4" } });
  return { root, admission, native: join(root, "native"), archive, profile, headers, confdefs, include };
}

test("staging consumes only parent-admitted bytes and never emits a G2 receipt", () => {
  const f = fixture();
  try {
    prepareEngineInputs(f.admission, f.native);
    verifyEngineInputs(f.native);
    const receipt = JSON.parse(readFileSync(join(f.native, "native-inputs.json"), "utf8"));
    expect(receipt.status).toBe("ADMITTED_FOR_CONTROLLED_N2_INPUTS");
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
    const admission = JSON.parse(readFileSync(f.admission, "utf8"));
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
    const inputs = captureInputs(resolve("."), f.native);
    verifySide(pair.side, pair.core, inputs);
    const core = join(f.root, "core.wasm"), side = join(f.root, "side.wasm"), receipt = join(f.root, "pair.json");
    put(core, pair.core); put(side, pair.side);
    const result = writePairReceipt(core, side, inputs, receipt);
    expect(result.experimental).toBe(true);
    expect(result.scope).toBe("spidermonkey-side-core");
    expect(JSON.parse(readFileSync(receipt, "utf8")).native.receiptSha256).toBe(hash(readFileSync(join(f.native, "native-inputs.json"))));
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
