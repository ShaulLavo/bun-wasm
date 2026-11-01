import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { selectUpstream, UPSTREAM_COMMIT, validateSelectionDocument } from "./tls-upstream-selection";

const localUpstream = process.env.BUN_WASM_TLS_UPSTREAM ?? "/work/projects/bun-wasm/vendor/bun";

function selectionIfAvailable() {
  if (!existsSync(`${localUpstream}/.git`)) return undefined;
  return selectUpstream(localUpstream);
}

test("the local Bun object database selects exactly the pinned eight-file inventory", () => {
  const selection = selectionIfAvailable();
  if (!selection) {
    expect(() => selectUpstream(localUpstream)).toThrow();
    return;
  }
  expect(selection.upstream.commit).toBe(UPSTREAM_COMMIT);
  expect(selection.upstream.version).toBe("1.4.4");
  expect(selection.files).toHaveLength(8);
  expect(selection.files.map(file => file.path)).toEqual([
    "test/js/node/test/parallel/test-tls-check-server-identity.js",
    "test/js/node/test/parallel/test-tls-connect-given-socket.js",
    "test/js/node/test/parallel/test-tls-connect-abort-controller.js",
    "test/js/node/test/parallel/test-tls-connect-hwm-option.js",
    "test/js/node/test/parallel/test-tls-client-verify.js",
    "test/js/node/test/parallel/test-tls-connect-stream-writes.js",
    "test/js/node/tls/node-tls-connect-hostname-verification.test.ts",
    "test/js/node/tls/node-tls-upgrade.test.ts",
  ]);
  expect(selection.files[0]?.cases[0]?.count).toBe(59);
  expect(selection.files.flatMap(file => file.cases).reduce((total, entry) => total + entry.count, 0)).toBe(123);
  expect(selection.files[5]?.classification).toBe("deferred");
  expect(selection.files.every(file => file.cases.every(entry => entry.execution === "not-executed"))).toBe(true);
});

test("the selector fails closed for a non-pinned reference or unavailable checkout", () => {
  expect(() => selectUpstream("/definitely/missing/tls-upstream", UPSTREAM_COMMIT)).toThrow();
  if (selectionIfAvailable()) expect(() => selectUpstream(localUpstream, "HEAD")).toThrow(UPSTREAM_COMMIT);
});

test("the validator rejects a tiny incomplete source fixture", async () => {
  const fixture = await Bun.file(join(import.meta.dir, "fixtures/tls-upstream/tiny-selection.json")).json();
  expect(() => validateSelectionDocument(fixture)).toThrow(/eight required files/i);
});

test("the validator rejects duplicate case IDs while retaining the complete census", () => {
  const selection = selectionIfAvailable();
  if (!selection) return;
  const firstFile = selection.files[1];
  if (!firstFile) throw new Error("Missing socket source");
  const firstCase = firstFile.cases[0];
  if (!firstCase) throw new Error("Missing identity case");
  const cases = firstFile.cases.map((entry, index) => index === firstFile.cases.length - 1 ? { ...entry, id: firstCase.id } : entry);
  const malformed = { ...selection, files: selection.files.map((file, index) => index === 1 ? { ...file, cases } : file) };
  expect(() => validateSelectionDocument(malformed)).toThrow(/case metadata mismatch|duplicate/i);
});

test("the validator rejects evidence that upgrades deferred or oracle-only cases", () => {
  const selection = selectionIfAvailable();
  if (!selection) return;
  const deferredFile = selection.files.find(file => file.classification === "deferred");
  if (!deferredFile) throw new Error("Missing deferred source");
  const deferredCase = deferredFile.cases.find(entry => entry.classification === "deferred");
  if (!deferredCase) throw new Error("Missing deferred case");
  const malformed = {
    ...selection,
    executionEvidence: [{
      caseId: deferredCase.id,
      status: "passed",
      classification: "deferred",
      sourceSha256: deferredFile.sha256,
      runner: "bun-guest",
      qualification: "guest",
      command: "fixture",
    }],
  };
  expect(() => validateSelectionDocument(malformed)).toThrow(/deferred/i);
});
