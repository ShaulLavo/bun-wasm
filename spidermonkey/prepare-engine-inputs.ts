import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const hash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const digest = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
function record(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function readRecord(path: string): Record<string, unknown> { const value: unknown = JSON.parse(readFileSync(path, "utf8")); assert(record(value), `Invalid JSON record: ${path}`); return value; }
function absolutePath(value: unknown, label: string): string {
  assert(typeof value === "string" && value.length > 0 && resolve(value) === value && !value.split("/").includes(".."), `Invalid ${label}`);
  return value;
}
function copyVerified(source: string, target: string, expected: string): void {
  assert.equal(hash(source), expected, `Input identity changed: ${source}`);
  mkdirSync(dirname(target), { recursive: true });
  if (!existsSync(target)) copyFileSync(source, target);
  assert.equal(hash(target), expected, `Staged identity changed: ${target}`);
}
function parseHeaders(path: string, expectedCount: number): { path: string; sha256: string }[] {
  const value: unknown = JSON.parse(readFileSync(path, "utf8"));
  assert(Array.isArray(value) && value.length === expectedCount, "Header manifest count changed");
  return value.map((entry: unknown) => {
    assert(record(entry) && typeof entry.path === "string" && digest(entry.sha256) && !entry.path.split("/").includes(".."), "Invalid header manifest entry");
    return { path: entry.path, sha256: entry.sha256 };
  });
}

export function verifyEngineInputs(target: string): void {
  const origin = readRecord(join(target, "native-inputs.json"));
  assert.equal(origin.schema, 2);
  assert.equal(origin.status, "ADMITTED_FOR_CONTROLLED_N2_INPUTS");
  assert.equal(origin.parentAdmission, true);
  assert(record(origin.archive) && digest(origin.archive.sha256) && Number.isSafeInteger(origin.archive.bytes));
  const archive = join(target, "libspidermonkey_bunwasm.a");
  assert.equal(hash(archive), origin.archive.sha256);
  assert.equal(statSync(archive).size, origin.archive.bytes);
  assert(record(origin.profile) && digest(origin.profile.sha256));
  assert.equal(hash(join(target, "native-profile.json")), origin.profile.sha256);
  assert(record(origin.headers) && Number.isSafeInteger(origin.headers.count) && digest(origin.headers.manifestSha256) && digest(origin.headers.confdefsSha256));
  assert.equal(hash(join(target, "headers.json")), origin.headers.manifestSha256);
  assert.equal(hash(join(target, "js-confdefs.h")), origin.headers.confdefsSha256);
  const headers = parseHeaders(join(target, "headers.json"), origin.headers.count);
  for (const header of headers) assert.equal(hash(join(target, "include", header.path)), header.sha256);
}

export function prepareEngineInputs(admissionPath: string, target: string): void {
  const admission = readRecord(admissionPath);
  assert.equal(admission.status, "ADMITTED_FOR_CONTROLLED_N2_INPUTS");
  assert(admission.admitted === true, "N1 parent admission is required");
  assert(record(admission.archive) && digest(admission.archive.sha256) && Number.isSafeInteger(admission.archive.bytes));
  assert(record(admission.headers) && typeof admission.headers.includeRoot === "string" && typeof admission.headers.manifest === "string"
    && digest(admission.headers.manifestSha256) && Number.isSafeInteger(admission.headers.count) && typeof admission.headers.confdefs === "string" && digest(admission.headers.confdefsSha256));
  assert(record(admission.profile) && typeof admission.profile.path === "string" && digest(admission.profile.sha256));
  assert(record(admission.qualification) && typeof admission.qualification.path === "string" && digest(admission.qualification.sha256));
  const qualificationPath = absolutePath(admission.qualification.path, "qualification path");
  assert.equal(hash(qualificationPath), admission.qualification.sha256);
  assert.equal(hash(admission.archive.path), admission.archive.sha256);
  assert.equal(statSync(admission.archive.path).size, admission.archive.bytes);
  assert.equal(hash(admission.profile.path), admission.profile.sha256);
  assert.equal(hash(admission.headers.manifest), admission.headers.manifestSha256);
  assert.equal(hash(admission.headers.confdefs), admission.headers.confdefsSha256);
  const headers = parseHeaders(admission.headers.manifest, admission.headers.count);
  mkdirSync(target, { recursive: true });
  copyVerified(admission.archive.path, join(target, "libspidermonkey_bunwasm.a"), admission.archive.sha256);
  copyVerified(admission.profile.path, join(target, "native-profile.json"), admission.profile.sha256);
  copyVerified(admission.headers.manifest, join(target, "headers.json"), admission.headers.manifestSha256);
  copyVerified(admission.headers.confdefs, join(target, "js-confdefs.h"), admission.headers.confdefsSha256);
  for (const header of headers) copyVerified(join(admission.headers.includeRoot, header.path), join(target, "include", header.path), header.sha256);
  const receipt = JSON.stringify({ schema: 2, status: "ADMITTED_FOR_CONTROLLED_N2_INPUTS", parentAdmission: true,
    source: admission.compiledSource, qualification: admission.qualification, archive: { path: "libspidermonkey_bunwasm.a", bytes: admission.archive.bytes, sha256: admission.archive.sha256 },
    profile: { path: "native-profile.json", sha256: admission.profile.sha256 }, headers: { count: admission.headers.count, manifestSha256: admission.headers.manifestSha256, confdefsSha256: admission.headers.confdefsSha256 } }, null, 2) + "\n";
  const receiptPath = join(target, "native-inputs.json");
  if (existsSync(receiptPath)) assert.equal(readFileSync(receiptPath, "utf8"), receipt, "Existing N2 input receipt must not be relabeled");
  else writeFileSync(receiptPath, receipt);
  verifyEngineInputs(target);
}

if (import.meta.main) {
  const [admission, target] = process.argv.slice(2);
  assert(admission && target, "Usage: prepare-engine-inputs.ts PARENT-NATIVE-BYTE-ADMISSION.json TARGET");
  prepareEngineInputs(resolve(admission), resolve(target));
}
