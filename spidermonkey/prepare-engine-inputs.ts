import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const hash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const digest = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readRecord(path: string): Record<string, unknown> {
  const value: unknown = JSON.parse(readFileSync(path, "utf8"));
  assert(record(value), `Invalid JSON record: ${path}`);
  return value;
}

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

function copyDirectory(source: string, target: string, files: readonly { path: string; sha256: string }[]): void {
  for (const file of files) {
    assert(file.path.length > 0 && !file.path.split("/").includes(".."), `Invalid header path: ${file.path}`);
    copyVerified(join(source, file.path), join(target, file.path), file.sha256);
  }
}

interface AcceptedInput {
  readonly name: string;
  readonly source: string;
  readonly target: string;
  readonly sha256: string;
  readonly files?: readonly { path: string; sha256: string }[];
}

interface AcceptedN1Packet {
  readonly schema: 1;
  readonly status: "ACCEPTED_N1";
  readonly parentAdmission: true;
  readonly qualification: { readonly path: string; readonly sha256: string };
  readonly source: { readonly head: string; readonly tree: string };
  readonly archive: { readonly source: string; readonly bytes: number; readonly sha256: string };
  readonly profile: { readonly source: string; readonly sha256: string };
  readonly inputs: readonly AcceptedInput[];
}

function parsePacket(value: unknown): AcceptedN1Packet {
  assert(record(value) && value.schema === 1 && value.status === "ACCEPTED_N1" && value.parentAdmission === true, "N1 parent admission is required");
  assert(record(value.qualification) && digest(value.qualification.sha256), "Invalid N1 qualification identity");
  assert(record(value.source) && typeof value.source.head === "string" && /^[0-9a-f]{40}$/.test(value.source.head)
    && typeof value.source.tree === "string" && /^[0-9a-f]{40}$/.test(value.source.tree), "Invalid N1 source identity");
  assert(record(value.archive) && digest(value.archive.sha256) && Number.isSafeInteger(value.archive.bytes) && value.archive.bytes > 0, "Invalid N1 archive identity");
  assert(record(value.profile) && digest(value.profile.sha256), "Invalid N1 profile identity");
  assert(Array.isArray(value.inputs) && value.inputs.length > 0, "Missing N1 staged inputs");
  const inputs = value.inputs.map((input: unknown) => {
    assert(record(input) && typeof input.name === "string" && typeof input.source === "string" && typeof input.target === "string" && digest(input.sha256), "Invalid N1 input");
    assert(!input.target.startsWith("/") && !input.target.split("/").includes(".."), `Invalid staged target: ${input.target}`);
    const files = input.files;
    if (files !== undefined) {
      assert(Array.isArray(files), `Invalid staged directory: ${input.name}`);
      return { name: input.name, source: absolutePath(input.source, `${input.name} source`), target: input.target, sha256: input.sha256,
        files: files.map((file: unknown) => {
          assert(record(file) && typeof file.path === "string" && digest(file.sha256) && !file.path.split("/").includes(".."), `Invalid staged file: ${input.name}`);
          return { path: file.path, sha256: file.sha256 };
        }) };
    }
    return { name: input.name, source: absolutePath(input.source, `${input.name} source`), target: input.target, sha256: input.sha256 };
  });
  return { schema: 1, status: "ACCEPTED_N1", parentAdmission: true,
    qualification: { path: absolutePath(value.qualification.path, "qualification path"), sha256: value.qualification.sha256 },
    source: { head: value.source.head, tree: value.source.tree },
    archive: { source: absolutePath(value.archive.source, "archive source"), bytes: value.archive.bytes, sha256: value.archive.sha256 },
    profile: { source: absolutePath(value.profile.source, "profile source"), sha256: value.profile.sha256 }, inputs };
}

function verifyQualification(packet: AcceptedN1Packet): void {
  const qualification = readRecord(packet.qualification.path);
  assert.equal(qualification.status, "VERIFIED_ARTIFACT_ONLY");
  assert.equal(hash(packet.qualification.path), packet.qualification.sha256);
  assert.equal(hash(packet.archive.source), packet.archive.sha256);
  assert.equal(statSync(packet.archive.source).size, packet.archive.bytes);
  assert.equal(hash(packet.profile.source), packet.profile.sha256);
}

export function verifyEngineInputs(target: string): void {
  const origin = readRecord(join(target, "native-inputs.json"));
  assert.equal(origin.schema, 2);
  assert.equal(origin.status, "ACCEPTED_N1");
  assert.equal(origin.parentAdmission, true);
  assert(record(origin.source) && typeof origin.source.head === "string" && typeof origin.source.tree === "string");
  assert(record(origin.archive) && digest(origin.archive.sha256) && Number.isSafeInteger(origin.archive.bytes));
  const archive = join(target, "libspidermonkey_bunwasm.a");
  assert.equal(hash(archive), origin.archive.sha256);
  assert.equal(statSync(archive).size, origin.archive.bytes);
  assert(record(origin.profile) && digest(origin.profile.sha256));
  assert.equal(hash(join(target, "native-profile.json")), origin.profile.sha256);
  assert(Array.isArray(origin.inputs) && origin.inputs.length > 0);
  for (const input of origin.inputs) {
    assert(record(input) && typeof input.target === "string" && digest(input.sha256));
    const path = join(target, input.target);
    assert(path === resolve(path) && path.startsWith(resolve(target) + "/"));
    if (Array.isArray(input.files)) {
      for (const file of input.files) {
        assert(record(file) && typeof file.path === "string" && digest(file.sha256));
        assert.equal(hash(join(path, file.path)), file.sha256);
      }
      continue;
    }
    assert.equal(hash(path), input.sha256);
  }
}

export function prepareEngineInputs(packetPath: string, target: string): void {
  assert.notEqual(resolve(target), resolve(dirname(packetPath)));
  const packet = parsePacket(readRecord(packetPath));
  verifyQualification(packet);
  mkdirSync(target, { recursive: true });
  copyVerified(packet.archive.source, join(target, "libspidermonkey_bunwasm.a"), packet.archive.sha256);
  copyVerified(packet.profile.source, join(target, "native-profile.json"), packet.profile.sha256);
  for (const input of packet.inputs) {
    const destination = join(target, input.target);
    assert(destination === resolve(destination) && destination.startsWith(resolve(target) + "/"), `Invalid target: ${input.target}`);
    if (input.files) {
      copyDirectory(input.source, destination, input.files);
      assert.equal(hashDirectory(destination, input.files), input.sha256, `Staged directory changed: ${input.name}`);
      continue;
    }
    copyVerified(input.source, destination, input.sha256);
  }
  const receipt = JSON.stringify({ schema: 2, status: "ACCEPTED_N1", parentAdmission: true, source: packet.source,
    qualification: packet.qualification, archive: { path: "libspidermonkey_bunwasm.a", bytes: packet.archive.bytes, sha256: packet.archive.sha256 },
    profile: { path: "native-profile.json", sha256: packet.profile.sha256 }, inputs: packet.inputs.map(input => ({ name: input.name, target: input.target, sha256: input.sha256, files: input.files })) }, null, 2) + "\n";
  const receiptPath = join(target, "native-inputs.json");
  if (existsSync(receiptPath)) assert.equal(readFileSync(receiptPath, "utf8"), receipt, "Existing N1 input receipt must not be relabeled");
  else writeFileSync(receiptPath, receipt);
  verifyEngineInputs(target);
}

function hashDirectory(path: string, files: readonly { path: string; sha256: string }[]): string {
  const manifest = files.toSorted((left, right) => left.path.localeCompare(right.path)).map(file => ({ path: file.path, sha256: hash(join(path, file.path)) }));
  return createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
}

if (import.meta.main) {
  const [packet, target] = process.argv.slice(2);
  assert(packet && target, "Usage: prepare-engine-inputs.ts ACCEPTED_N1.json TARGET");
  prepareEngineInputs(resolve(packet), resolve(target));
}
