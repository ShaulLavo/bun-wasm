import { expect, test } from "bun:test";
import { hasChildCoverage, failedChildCoverage, sanitizeChild, type ChildObservation } from "./iphone-memory-collector";
import type { MemorySnapshot } from "../../web/src/memory-telemetry";

function observation(): ChildObservation {
  const live: MemorySnapshot = {
    id: "memory-child", commandId: "runtime:7", commandStartedAt: 1, commandSequence: 1, engine: "spidermonkey", time: 2,
    terminal: false, wasmCapacityBytes: 33_554_432, memoryLimitBytes: 1_073_741_824,
    allocatorLiveBytes: 100, allocatorPeakBytes: 200, jsHeapBytes: null, arrayBufferBytes: null, swcBytes: null,
    failedAllocation: null, allocatorFailure: null, frozenAllocatorFailure: null, engineFailure: null, engineCounters: {}, notes: "",
  };
  return { process: { id: live.id, engine: "spidermonkey", pid: 4, parentPid: 1, job: 7,
    argv: ["bun", "run", "/tmp/__sm_memory_positive.ts"], stage: "positive-control", terminal: true, exit: { kind: "exited", code: 0 } },
    live, terminal: { ...live, terminal: true, time: 3 } };
}

test("coverage requires the live and terminal actual positive child with numeric capacity", () => {
  expect(hasChildCoverage(observation())).toBe(true);
  const missing = observation(); missing.live = null; expect(hasChildCoverage(missing)).toBe(false);
  const capacity = observation(); if (capacity.live) capacity.live.wasmCapacityBytes = null; expect(hasChildCoverage(capacity)).toBe(false);
  const shell = observation(); shell.process.argv = ["bash"]; expect(hasChildCoverage(shell)).toBe(false);
  const job = observation(); job.process.job = 8; expect(hasChildCoverage(job)).toBe(false);
  const id = observation(); id.process.id = "parent-memory"; expect(hasChildCoverage(id)).toBe(false);
  const failed = observation(); failed.process.exit = { kind: "exited", code: 134 }; expect(hasChildCoverage(failed)).toBe(false);
});

test("sanitization preserves unknown SM counters and excludes raw argv", () => {
  const safe = JSON.stringify(sanitizeChild(observation()));
  expect(safe).toContain('"jsHeapBytes":null');
  expect(safe).toContain('"engineCounters":{}');
  expect(safe).not.toContain("/tmp/__sm_memory_positive.ts");
  expect(safe).not.toContain("runtime:7");
});

test("failed-child coverage names missing counters rather than crediting the shell or unknown capacity", () => {
  const row = observation(); row.process.exit = { kind: "exited", code: 134 };
  if (!row.terminal) throw new Error("Missing fixture terminal");
  row.terminal.allocatorFailure = { bytes: 1_048_576, category: "libc.posix_memalign" };
  expect(failedChildCoverage(row)).toEqual([]);
  row.terminal.wasmCapacityBytes = null;
  expect(failedChildCoverage(row)).toContain("wasmCapacityBytes");
  row.process.id = "shell";
  expect(failedChildCoverage(row)).toContain("exact process and command correlation");
});
