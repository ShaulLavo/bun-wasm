import { rejectWithdrawnPublicationPath } from "./producer-closure.ts";
import { programProfile } from "../src/engine-kind.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describeGuest, prepareGuest, verifyGuest, type GuestArtifact, type GuestDescriptor } from "./guest-artifact.ts";
import { guestBuilds } from "./guest-source-manifest.ts";
import { assertShippedGuestHasNoNames } from "./wasm-name-sections.ts";
import { requiredGuestCompanions, verifyGuestBuildReceipt, verifyGuestCompanions, type GuestBuildReceipt, type ArtifactIdentity } from "./guest-build-receipt.ts";

const artifacts = ["bun.wasm", "bun-jsc.wasm", "bun-browser.wasm"] as const;
const PM_ARTIFACT = "bun-pm.wasm";
const browsers = ["chromium", "firefox", "webkit"] as const;
interface ArtifactReceipt { name: string; sha256: string; bytes: number }
interface SnapshotArtifact extends ArtifactReceipt { receipt: GuestBuildReceipt }
export interface PublicationSnapshot {
  directory: string;
  artifacts: readonly ArtifactReceipt[];
  selected: SnapshotArtifact;
  pm?: SnapshotArtifact;
}

async function verifyOptionalPmInput(dist: string, descriptor: GuestDescriptor): Promise<void> {
  if (!descriptor.pm) return;
  const path = join(dist, PM_ARTIFACT);
  const receiptPath = `${path}.build.json`;
  const missing: string[] = [];
  for (const file of [path, receiptPath]) {
    const metadata = await stat(file).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (!metadata?.isFile() || metadata.size === 0) missing.push(file);
  }
  if (missing.length) throw new Error(`Guest publication requires bun-pm.wasm and its build receipt; missing: ${missing.join(", ")}`);
  const candidate = await readFile(path);
  const receipt: unknown = JSON.parse(await readFile(receiptPath, "utf8"));
  assertShippedGuestHasNoNames(PM_ARTIFACT, candidate);
  verifyGuestBuildReceipt(candidate, receipt);
  if (guestBuilds[receipt.sourceManifest.build].artifact !== PM_ARTIFACT) {
    throw new Error(`Guest publication engine mismatch: ${PM_ARTIFACT}`);
  }
  verifyGuest(candidate, descriptor.pm);
}

/** Missing siblings are a hard failure for publication, never a skipped gate. */
export async function verifyPublicationInputs(dist: string, descriptor: GuestDescriptor): Promise<void> {
  const allowedReceipts = new Set(artifacts.map(name => `${name}.build.json`).concat([`${PM_ARTIFACT}.build.json`]));
  const entries = await readdir(dist).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return [] as string[];
  });
  for (const name of entries) rejectWithdrawnPublicationPath(name);
  const unexpectedReceipts = entries
    .filter(name => name.endsWith(".wasm.build.json") && !allowedReceipts.has(name))
    .map(name => join(dist, name));
  if (unexpectedReceipts.length) {
    throw new Error(`Guest publication has unexpected build receipts: ${unexpectedReceipts.join(", ")}`);
  }
  const missing: string[] = [];
  for (const name of artifacts) {
    const path = join(dist, name);
    const metadata = await stat(path).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (!metadata?.isFile() || metadata.size === 0) missing.push(path);
    const receiptPath = `${path}.build.json`;
    const receiptMetadata = await stat(receiptPath).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (!receiptMetadata?.isFile() || receiptMetadata.size === 0) missing.push(receiptPath);
  }
  if (missing.length) throw new Error(`Guest publication requires the full interruption matrix and build receipts; missing: ${missing.join(", ")}`);
  let matched = false;
  for (const name of artifacts) {
    const candidate = await readFile(join(dist, name));
    const receipt: unknown = JSON.parse(await readFile(`${join(dist, name)}.build.json`, "utf8"));
    assertShippedGuestHasNoNames(name, candidate);
    verifyGuestBuildReceipt(candidate, receipt);
    const side = await verifyGuestCompanions(receipt, dist);
    const companion = requiredGuestCompanions(receipt)[0];
    if (side && companion) assertShippedGuestHasNoNames(companion.name, side);
    if (guestBuilds[receipt.sourceManifest.build].artifact !== name) throw new Error(`Guest publication engine mismatch: ${name}`);
    const described = describeGuest(candidate);
    if (described.sha256 === descriptor.core.sha256 && described.bytes === descriptor.core.bytes && matchesProgram(receipt, descriptor)) matched = true;
  }
  if (!matched) throw new Error("Guest publication integrity mismatch: upload is not one of the tested matrix artifacts");
  await verifyOptionalPmInput(dist, descriptor);
}

async function snapshotOptionalPm(dist: string, descriptor: GuestDescriptor, directory: string): Promise<SnapshotArtifact | undefined> {
  if (!descriptor.pm) return undefined;
  const path = join(dist, PM_ARTIFACT);
  const bytes = await readFile(path);
  assertShippedGuestHasNoNames(PM_ARTIFACT, bytes);
  const receipt = JSON.parse(await readFile(`${path}.build.json`, "utf8"));
  verifyGuestBuildReceipt(bytes, receipt);
  if (guestBuilds[receipt.sourceManifest.build].artifact !== PM_ARTIFACT) {
    throw new Error(`Guest publication engine mismatch: ${PM_ARTIFACT}`);
  }
  verifyGuest(bytes, descriptor.pm);
  const described = describeGuest(bytes);
  await writeFile(join(directory, PM_ARTIFACT), bytes, { flag: "wx", mode: 0o400 });
  await writeFile(join(directory, `${PM_ARTIFACT}.build.json`), JSON.stringify(receipt, null, 2) + "\n", { flag: "wx", mode: 0o400 });
  return { name: PM_ARTIFACT, sha256: described.sha256, bytes: described.bytes, receipt };
}

/** The caller owns directory cleanup. Copy into new inodes, never links to a live build. */
export async function snapshotPublicationInputs(dist: string, descriptor: GuestDescriptor, directory: string): Promise<PublicationSnapshot> {
  await verifyPublicationInputs(dist, descriptor);
  await mkdir(directory, { mode: 0o700 });
  const receipts: SnapshotArtifact[] = [];
  for (const name of artifacts) {
    const path = join(dist, name);
    const bytes = await readFile(path);
    assertShippedGuestHasNoNames(name, bytes);
    const receipt = JSON.parse(await readFile(`${path}.build.json`, "utf8"));
    verifyGuestBuildReceipt(bytes, receipt);
    if (guestBuilds[receipt.sourceManifest.build].artifact !== name) throw new Error(`Guest publication engine mismatch: ${name}`);
    const candidate = describeGuest(bytes);
    await writeFile(join(directory, name), bytes, { flag: "wx", mode: 0o400 });
    await writeFile(join(directory, `${name}.build.json`), JSON.stringify(receipt, null, 2) + "\n", { flag: "wx", mode: 0o400 });
    receipts.push({ name, sha256: candidate.sha256, bytes: candidate.bytes, receipt });
  }
  const selected = receipts.find(candidate => candidate.sha256 === descriptor.core.sha256 && candidate.bytes === descriptor.core.bytes && matchesProgram(candidate.receipt, descriptor));
  if (!selected) throw new Error("Guest publication integrity mismatch: build changed before snapshot");
  const loaded: ArtifactReceipt[] = receipts.slice();
  const companions = companionUnion(receipts);
  for (const [name, identity] of companions) {
    const side = await readFile(join(dist, name));
    assertShippedGuestHasNoNames(name, side);
    const described = describeGuest(side);
    if (described.sha256 !== identity.artifactSha256 || described.bytes !== identity.artifactBytes) throw new Error(`Guest companion changed before snapshot: ${name}`);
    await writeFile(join(directory, name), side, { flag: "wx", mode: 0o400 });
    loaded.push({ name, sha256: described.sha256, bytes: described.bytes });
  }
  const pm = await snapshotOptionalPm(dist, descriptor, directory);
  for (const artifact of receipts) await verifyGuestCompanions(artifact.receipt, directory);
  await chmod(directory, 0o500);
  return { directory, artifacts: loaded, selected, ...(pm ? { pm } : undefined) };
}

function matchesProgram(receipt: GuestBuildReceipt, descriptor: GuestDescriptor): boolean {
  const { program } = receipt;
  if (program.kind !== descriptor.kind) return false;
  if (program.kind === "single" || descriptor.kind === "single") return true;
  return program.side.artifactSha256 === descriptor.side.sha256 && program.side.artifactBytes === descriptor.side.bytes;
}

function companionUnion(receipts: readonly SnapshotArtifact[]): Map<string, ArtifactIdentity> {
  const companions = new Map<string, ArtifactIdentity>();
  for (const artifact of receipts) {
    for (const { name, identity } of requiredGuestCompanions(artifact.receipt)) {
      const previous = companions.get(name);
      if (previous && (previous.artifactSha256 !== identity.artifactSha256 || previous.artifactBytes !== identity.artifactBytes)) throw new Error(`Conflicting companion identities: ${name}`);
      companions.set(name, identity);
    }
  }
  return companions;
}

/** Evidence comes from the exact ArrayBuffers each browser hashed and compiled. */
export function verifyPublicationReport(snapshot: PublicationSnapshot, report: unknown): void {
  const output = report as { ok?: boolean; cleanup?: { safe?: boolean }; unsafeCleanup?: unknown; reports?: {
    browser: string; ok: boolean; artifacts: ArtifactReceipt[];
  }[] };
  assert.equal(output?.ok, true, "publication browser matrix passed");
  assert.equal(output.cleanup?.safe, true, "publication runner cleanup passed");
  assert.ok(!output.unsafeCleanup, "publication has no unsafe cleanup");
  assert.ok(Array.isArray(output.reports), "publication includes browser receipts");
  assert.deepEqual(output.reports.map(browser => browser.browser).sort(), Array.from(browsers).sort(), "all publication browsers supplied receipts");
  for (const browser of output.reports) {
    assert.equal(browser.ok, true, `${browser.browser} acceptance passed`);
    assert.equal(browser.artifacts.length, snapshot.artifacts.length, `${browser.browser} artifact receipt count`);
    assert.equal(new Set(browser.artifacts.map(artifact => artifact.name)).size, snapshot.artifacts.length, "distinct artifact receipts");
    for (const expected of snapshot.artifacts) {
      const loaded = browser.artifacts.find(artifact => artifact.name === expected.name);
      assert.equal(loaded?.sha256, expected.sha256, `${browser.browser} loaded SHA-256 for ${expected.name}`);
      assert.equal(loaded?.bytes, expected.bytes, `${browser.browser} loaded byte count for ${expected.name}`);
    }
  }
}

async function runAcceptance(snapshot: PublicationSnapshot, output: string, signal: AbortSignal): Promise<void> {
  const web = fileURLToPath(new URL("../web/", import.meta.url));
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [join(web, "tests/browser-engine-interruption.ts")].concat(browsers), {
      cwd: web,
      env: { ...process.env, BUN_WASM_INTERRUPTION_DIST: snapshot.directory, ENGINE_INTERRUPTION_OUTPUT: output },
      stdio: "inherit",
    });
    // The runner owns browser/profile/listener teardown. Signal it normally and
    // await close before publication can remove its private artifact snapshot.
    const abort = () => { child.kill("SIGTERM"); };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    let failure: Error | undefined;
    child.once("error", error => { failure = error; });
    child.once("close", code => {
      signal.removeEventListener("abort", abort);
      if (failure) return reject(failure);
      if (signal.aborted) return reject(signal.reason);
      if (code !== 0) return reject(new Error(`Guest publication interruption gate failed (${code})`));
      resolve();
    });
  });
}

/** Upload data is read only from the tested snapshot, never from the live dist. */
export async function acceptedPublicationArtifact(snapshot: PublicationSnapshot, report: unknown, descriptor: GuestDescriptor): Promise<GuestArtifact> {
  verifyPublicationReport(snapshot, report);
  const bytes = await readFile(join(snapshot.directory, snapshot.selected.name));
  verifyGuest(bytes, descriptor.core);
  if (!matchesProgram(snapshot.selected.receipt, descriptor)) throw new Error("Guest program identity differs from accepted snapshot");
  await verifyGuestCompanions(snapshot.selected.receipt, snapshot.directory);
  const kind = snapshot.selected.receipt.program.kind;
  const origin = new URL(descriptor.core.url).origin;
  const pm = snapshot.pm && descriptor.pm ? await readFile(join(snapshot.directory, PM_ARTIFACT)) : undefined;
  if (pm && descriptor.pm) verifyGuest(pm, descriptor.pm);
  if (kind === "single") return prepareGuest({ kind, core: bytes, pm }, origin);
  const side = await readFile(join(snapshot.directory, programProfile(kind).side));
  return prepareGuest({ kind, core: bytes, side, pm }, origin);
}

export async function acceptGuestPublication(dist: string, descriptor: GuestDescriptor, signal: AbortSignal): Promise<GuestArtifact> {
  signal.throwIfAborted();
  const scratchRoot = process.env.TMPDIR ?? (existsSync("/work/tmp") ? "/work/tmp" : tmpdir());
  const scratch = await mkdtemp(join(scratchRoot, "bun-wasm-publication-"));
  const directory = join(scratch, "artifacts"), output = join(scratch, "acceptance.json");
  try {
    const snapshot = await snapshotPublicationInputs(dist, descriptor, directory);
    signal.throwIfAborted();
    await runAcceptance(snapshot, output, signal);
    signal.throwIfAborted();
    const artifact = await acceptedPublicationArtifact(snapshot, JSON.parse(await readFile(output, "utf8")), descriptor);
    console.log(JSON.stringify({ publicationAcceptance: { artifacts: snapshot.artifacts, upload: artifact.descriptor } }));
    return artifact;
  } finally {
    // Restore only our directory's delete permission after its consumers close.
    await chmod(directory, 0o700).catch(error => { if (error.code !== "ENOENT") throw error; });
    await rm(scratch, { recursive: true, force: true });
  }
}
