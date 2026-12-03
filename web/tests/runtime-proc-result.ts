import assert from "node:assert/strict";
import { inspect } from "node:util";
import { runtimeProcChecks, runtimeProcJobWaitChecks } from "./runtime-proc-fixtures";

export type RuntimeProcResult = Record<string, unknown> & {
  ok: boolean;
  checks: string[];
  stopCodes: number[];
  admissionReports: number;
  cleanup: { activeWorkers: number };
  teardown: { forcedWorkers: number; activeWorkers: number };
};

export function checkRuntimeProcResult(completed: unknown, scenario: string, errors: unknown): void {
  assert.ok(completed !== null && typeof completed === "object", "runtime_proc result required");
  // A failed case publishes { ok: false, error } without its success fields: name its cause first.
  if (!("ok" in completed) || completed.ok !== true) assert.fail(`runtime_proc case failed: ${failureCause(completed)}`);
  // The result is the page's report: one that JSON cannot carry is not a pass.
  assert.ok(serializable(completed), "runtime_proc result must be JSON-serializable");
  assert.ok("checks" in completed && "stopCodes" in completed && "cleanup" in completed && "teardown" in completed, "runtime_proc result fields required");
  assert.deepEqual(completed.checks, Array.from<string>(scenario === "job-wait" ? runtimeProcJobWaitChecks : runtimeProcChecks));
  assert.deepEqual(completed.stopCodes, scenario === "pipes" ? [130, 137] : []);
  const { cleanup, teardown } = completed;
  assert.ok(cleanup !== null && typeof cleanup === "object" && "activeWorkers" in cleanup, "cleanup required");
  assert.ok(teardown !== null && typeof teardown === "object" && "forcedWorkers" in teardown && "activeWorkers" in teardown, "teardown required");
  assert.equal(cleanup.activeWorkers, 0);
  assert.equal(teardown.forcedWorkers, 0);
  assert.equal(teardown.activeWorkers, 0);
  assert.deepEqual(errors, []);
}

function failureCause(result: object): string {
  for (const key of ["error", "teardownError"]) {
    const cause = Reflect.get(result, key);
    if (typeof cause === "string" && cause) return cause.split("\n", 1)[0]!;
  }
  // inspect, not JSON: a failed result may hold values JSON cannot represent (BigInt, cycles).
  return `ok is ${inspect(Reflect.get(result, "ok"))}: ${inspect(result, { depth: 4, breakLength: Infinity })}`;
}

function serializable(value: object): boolean {
  try {
    JSON.stringify(value);
    return true;
  } catch {
    return false;
  }
}
