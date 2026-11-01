import assert from "node:assert/strict";
import { childEnvironment, labelsForHost, williamsSchedule, type ArmDescriptor, type ArmRegistry, type MeasurementHost } from "../engine-arm-registry.ts";

export function censusArms(registry: ArmRegistry, host: MeasurementHost): readonly ArmDescriptor[] {
  return host === "native" ? registry.nativeArms : registry.chromiumArms;
}

// The existing matrix selector cannot yet consume SpiderMonkey labels. Supply this
// typed request to its owner rather than disguising PBL as a new engine kind.
export function censusChild(arm: ArmDescriptor, host: MeasurementHost, inherited: NodeJS.ProcessEnv) {
  assert.ok(labelsForHost(host).includes(arm.label), "Browser is unavailable natively");
  return { label: arm.label, engine: arm.engineKind, program: arm.program, environment: childEnvironment(arm, inherited),
    sourceCommit: arm.sourceCommit, sourceTree: arm.sourceTree, tier: arm.tier, cacheIdentity: arm.label };
}

export function verifyCensusProvenance(provenance: Record<string, unknown>, registry: ArmRegistry, arm: ArmDescriptor): void {
  assert.equal(provenance.sourceCommit, registry.sourceCommit, "mixed-source census report");
  assert.equal(provenance.sourceTree, registry.sourceTree, "mixed-tree census report");
  assert.equal(provenance.armLabel, arm.label, "census arm label differs");
  assert.equal(provenance.engineKind, arm.engineKind, "census engine differs");
  assert.equal(provenance.tier, arm.tier, "census tier differs");
  assert.deepEqual(provenance.program, arm.program, "census program bytes differ");
  assert.equal(provenance.manifestSha256, arm.producerAdmission.manifest.sha256, "census generation differs");
  assert.equal(provenance.admissionSha256, arm.producerAdmission.receipt.sha256, "census admission differs");
}

export interface ChromiumMeasurement {
  readonly wallMs: number;
  // A direct compile-phase measurement from the host, not page-to-ready time.
  readonly compileMs: number | null;
}
export interface ChromiumContext {
  measure(workload: string): Promise<ChromiumMeasurement>;
  close(): Promise<void>;
}
export interface ChromiumDriver {
  open(child: ReturnType<typeof censusChild>): Promise<ChromiumContext>;
}

// Context creation owns the arm's environment before its first worker starts.
// Consumers provide the browser UI driver; the schedule never aliases PBL to a
// distinct production engine and always closes a context before the next arm.
export async function runChromiumSchedule(registry: ArmRegistry, workloads: readonly string[], driver: ChromiumDriver) {
  assert.ok(workloads.length && new Set(workloads).size === workloads.length, "choose distinct workloads");
  const block = williamsSchedule(registry.chromiumArms);
  const samples: Awaited<ReturnType<typeof measureChromiumArm>> = [];
  for (let round = 0; round < registry.chromiumRounds; round++) {
    for (const arm of block[round % block.length]!) samples.push(...await measureChromiumArm(arm, round, workloads, driver));
  }
  return samples;
}
async function measureChromiumArm(arm: ArmDescriptor, round: number, workloads: readonly string[], driver: ChromiumDriver) {
  const rows: { engine: string; round: number; workload: string; status: "pass" | "fail" | "blocked"; wallMs: number | null; compileMs: number | null; error: string | null }[] = [];
  let context: ChromiumContext | undefined;
  try {
    context = await driver.open(censusChild(arm, "chromium", {}));
    for (const workload of workloads) rows.push(await chromiumCell(context, arm.label, round, workload));
  } catch (error) {
    for (const workload of workloads) rows.push({ engine: arm.label, round, workload, status: "blocked", wallMs: null, compileMs: null, error: String(error) });
  } finally { await context?.close(); }
  return rows;
}
async function chromiumCell(context: ChromiumContext, engine: string, round: number, workload: string) {
  try {
    const timing = await context.measure(workload);
    assert.ok(Number.isFinite(timing.wallMs) && timing.wallMs >= 0, "invalid wall duration");
    assert.ok(timing.compileMs === null || Number.isFinite(timing.compileMs) && timing.compileMs >= 0, "invalid compile duration");
    return { engine, round, workload, status: "pass" as const, ...timing, error: null };
  } catch (error) {
    return { engine, round, workload, status: "fail" as const, wallMs: null, compileMs: null, error: String(error) };
  }
}
