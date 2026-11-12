import { expect, test } from "bun:test";
import { captureHintIntrinsics, createCollectorHint, hostCollectorHint, webKitHost, type CollectorHintRecord, type HintIntrinsics } from "../src/collector-hint";
import { observeMemoryImports } from "../src/memory-channel";

const SMALL = 65536;

/**
 * Intrinsics with an injected clock, clone and allocation; the buffer reads and brand check are
 * the real ones. Allocation is small so no test reserves the production 512 MiB.
 */
function injected(options: { throwOn?: number; refuseAllocation?: boolean; allocateUnshared?: boolean } = {}) {
  const real = captureHintIntrinsics();
  if (!real) throw new Error("the test host lacks the hint's intrinsics");
  let time = 0;
  const reads: number[] = [];
  const clones: SharedArrayBuffer[] = [];
  const allocations: number[] = [];
  const intrinsics: HintIntrinsics = {
    now() { reads.push(time); return time; },
    clone(buffer) {
      clones.push(buffer);
      if (clones.length === options.throwOn) throw new Error("clone refused");
      return undefined;
    },
    buffer: real.buffer,
    shared: real.shared,
    allocate(bytes) {
      allocations.push(bytes);
      if (options.refuseAllocation) throw new RangeError("reservation refused");
      return options.allocateUnshared ? new ArrayBuffer(bytes) : new SharedArrayBuffer(bytes);
    },
  };
  return { intrinsics, reads, clones, allocations, at(value: number) { time = value; } };
}

function hint(host: ReturnType<typeof injected>, reports: CollectorHintRecord[] = []) {
  return createCollectorHint(host.intrinsics, { intervalMs: 25, pressureBytes: SMALL, report: record => { reports.push(record); } });
}

const sharedMemory = () => new WebAssembly.Memory({ initial: 1, maximum: 4, shared: true });
const unsharedMemory = () => new WebAssembly.Memory({ initial: 1, maximum: 4 });

test("admission trial-clones at once, then attempts are at least one interval apart with no catch-up", () => {
  const host = injected();
  const subject = hint(host);
  host.at(100);
  subject.bind(sharedMemory());
  expect(host.clones).toHaveLength(1);
  for (const time of [110, 124.9]) { host.at(time); subject.tick(); }
  expect(host.clones).toHaveLength(1);
  host.at(125); subject.tick();
  expect(host.clones).toHaveLength(2);
  // A ten-second gap earns one attempt, not four hundred.
  host.at(10_125); subject.tick();
  host.at(10_140); subject.tick();
  expect(host.clones).toHaveLength(3);
  host.at(10_150); subject.tick();
  expect(host.clones).toHaveLength(4);
  expect(subject.record()).toMatchObject({ state: "active", kind: "shared-memory", targetBytes: SMALL, privateBytes: 0, boundAt: 100, firstAttemptAt: 100,
    lastBoundaryAt: 10_150, ticks: 6, attempts: 4, failures: 0, longestGapMs: 10_000 });
});

test("an unshared memory gets exactly one private buffer, and only that buffer is cloned", () => {
  const host = injected();
  const memory = unsharedMemory();
  new Uint8Array(memory.buffer).set([4, 5, 6]);
  const subject = hint(host);
  subject.bind(memory);
  subject.bind(memory);
  subject.bind(sharedMemory());
  host.at(25); subject.tick();
  expect(host.allocations).toEqual([SMALL]);
  expect(host.clones).toHaveLength(2);
  expect(host.clones[0]).toBe(host.clones[1]!);
  expect(host.clones[0]).not.toBe(memory.buffer);
  expect(host.clones[0]!.byteLength).toBe(SMALL);
  expect(Array.from(new Uint8Array(memory.buffer).subarray(0, 3))).toEqual([4, 5, 6]);
  expect(memory.buffer).toBeInstanceOf(ArrayBuffer);
  expect(subject.record()).toMatchObject({ kind: "private-buffer", targetBytes: SMALL, privateBytes: SMALL, attempts: 2 });
});

test("a refused allocation ends the hint without throwing or cloning", () => {
  const host = injected({ refuseAllocation: true });
  const reports: CollectorHintRecord[] = [];
  const subject = hint(host, reports);
  expect(() => subject.bind(unsharedMemory())).not.toThrow();
  host.at(25); subject.tick();
  subject.release();
  expect(host.clones).toHaveLength(0);
  expect(reports).toEqual([expect.objectContaining({ state: "finished", end: "allocation", kind: null, privateBytes: 0 })]);
});

test("an allocation that is not a SharedArrayBuffer never reaches the clone", () => {
  const host = injected({ allocateUnshared: true });
  const subject = hint(host);
  subject.bind(unsharedMemory());
  host.at(25); subject.tick();
  expect(host.clones).toHaveLength(0);
  expect(subject.record().end).toBe("allocation");
});

test("a failed trial drops the private buffer at once and disables the hint for good", () => {
  const host = injected({ throwOn: 1 });
  const reports: CollectorHintRecord[] = [];
  const subject = hint(host, reports);
  expect(() => subject.bind(unsharedMemory())).not.toThrow();
  const reads = host.reads.length;
  for (const time of [25, 50, 1000]) { host.at(time); subject.tick(); }
  subject.bind(unsharedMemory());
  subject.release();
  expect(host.clones).toHaveLength(1);
  expect(host.allocations).toHaveLength(1);
  expect(host.reads).toHaveLength(reads);
  expect(reports).toEqual([expect.objectContaining({ end: "trial-clone", attempts: 1, failures: 1, privateBytes: 0 })]);
});

test("a later failed clone ends the hint without throwing", () => {
  const host = injected({ throwOn: 2 });
  const subject = hint(host);
  subject.bind(unsharedMemory());
  host.at(25);
  expect(() => subject.tick()).not.toThrow();
  host.at(50); subject.tick();
  expect(host.clones).toHaveLength(2);
  expect(subject.record()).toMatchObject({ state: "finished", end: "clone", attempts: 2, failures: 1, privateBytes: 0 });
});

test("release is terminal, idempotent and reports once, after references are dropped", () => {
  const host = injected();
  const reports: CollectorHintRecord[] = [];
  const subject = hint(host, reports);
  subject.bind(unsharedMemory());
  host.at(40);
  subject.release();
  subject.release();
  subject.bind(unsharedMemory());
  const reads = host.reads.length;
  for (const time of [75, 100, 1000]) { host.at(time); subject.tick(); }
  expect(host.reads).toHaveLength(reads);
  expect(host.allocations).toHaveLength(1);
  expect(reports).toHaveLength(1);
  // The final gap, admission to finish, is counted.
  expect(reports[0]).toMatchObject({ state: "finished", end: "released", endedAt: 40, privateBytes: 0, longestGapMs: 40, uncoveredMs: 15 });
});

test("a throwing report neither escapes nor keeps the hint alive", () => {
  const host = injected();
  const subject = createCollectorHint(host.intrinsics, { pressureBytes: SMALL, report() { throw new Error("report refused"); } });
  subject.bind(unsharedMemory());
  expect(() => subject.release()).not.toThrow();
  host.at(1000); subject.tick();
  expect(host.clones).toHaveLength(1);
  expect(subject.record()).toMatchObject({ state: "finished", end: "released", privateBytes: 0 });
});

test("an unbound hint still reports once when released", () => {
  const host = injected();
  const reports: CollectorHintRecord[] = [];
  const subject = hint(host, reports);
  subject.release();
  expect(reports).toEqual([expect.objectContaining({ state: "finished", end: "released", kind: null, attempts: 0 })]);
});

test("anything but a memory is refused without allocating", () => {
  const host = injected();
  const subject = hint(host);
  subject.bind({ buffer: new SharedArrayBuffer(SMALL) });
  expect(host.allocations).toHaveLength(0);
  expect(subject.record().end).toBe("not-memory");
});

test("a disabled host does no clock, allocation or clone work", () => {
  const host = injected();
  const disabled = hostCollectorHint("global code@https://example.test/w.js:1:1", "Mozilla/5.0 (X11; Linux x86_64) Chrome/157.0 Safari/537.36", host.intrinsics, { pressureBytes: SMALL });
  expect(disabled.enabled).toBe(false);
  disabled.bind(unsharedMemory());
  for (const time of [25, 50, 1000]) { host.at(time); disabled.tick(); }
  disabled.release();
  expect(host.reads).toHaveLength(0);
  expect(host.allocations).toHaveLength(0);
  expect(host.clones).toHaveLength(0);
  expect(createCollectorHint(undefined).enabled).toBe(false);
});

test("missing capabilities leave the host without intrinsics", () => {
  const base = { performance, structuredClone, SharedArrayBuffer, WebAssembly };
  const scope = (changes: Record<string, unknown>) => ({ ...base, ...changes }) as unknown as typeof globalThis;
  expect(captureHintIntrinsics(scope({}))).toBeDefined();
  for (const missing of ["performance", "structuredClone", "SharedArrayBuffer", "WebAssembly"]) expect(captureHintIntrinsics(scope({ [missing]: undefined }))).toBeUndefined();
  expect(captureHintIntrinsics(scope({ crossOriginIsolated: false }))).toBeUndefined();
});

test("intrinsics captured before guest code ignore later global and prototype replacement", () => {
  const scope = { performance, structuredClone, SharedArrayBuffer, WebAssembly } as unknown as typeof globalThis;
  const intrinsics = captureHintIntrinsics(scope);
  if (!intrinsics) throw new Error("capture failed");
  const original = Object.getOwnPropertyDescriptor(WebAssembly.Memory.prototype, "buffer")!;
  Object.assign(scope, { structuredClone: () => { throw new Error("replaced clone"); }, SharedArrayBuffer: function Fake() { throw new Error("replaced constructor"); } });
  Object.defineProperty(WebAssembly.Memory.prototype, "buffer", { configurable: true, get() { throw new Error("replaced getter"); } });
  try {
    const memory = sharedMemory();
    expect(intrinsics.shared(intrinsics.buffer(memory))).toBe(true);
    expect(intrinsics.shared(intrinsics.allocate(SMALL))).toBe(true);
    expect(intrinsics.shared(intrinsics.clone(new SharedArrayBuffer(SMALL)))).toBe(true);
  } finally { Object.defineProperty(WebAssembly.Memory.prototype, "buffer", original); }
});

test("the real clone aliases the current shared memory after growth and leaves its bytes unchanged", () => {
  const intrinsics = captureHintIntrinsics();
  if (!intrinsics) throw new Error("the test host lacks the hint's intrinsics");
  const clones: unknown[] = [];
  let time = 0;
  const subject = createCollectorHint({ ...intrinsics, now: () => time, clone(buffer) { const copy = intrinsics.clone(buffer); clones.push(copy); return copy; },
    allocate() { throw new Error("a shared memory needs no private buffer"); } }, { intervalMs: 25 });
  const memory = sharedMemory();
  new Uint8Array(memory.buffer).set([1, 2, 3], 10);
  subject.bind(memory);
  memory.grow(2);
  new Uint8Array(memory.buffer).set([9], 3 * 65536 - 1);
  time = 25;
  subject.tick();
  const clone = clones[1];
  if (!(clone instanceof SharedArrayBuffer)) throw new Error("the clone is not a SharedArrayBuffer");
  expect((clones[0] as SharedArrayBuffer).byteLength).toBe(65536);
  expect(clone.byteLength).toBe(3 * 65536);
  const view = new Uint8Array(clone);
  expect(Array.from(view.subarray(10, 13))).toEqual([1, 2, 3]);
  expect(view[3 * 65536 - 1]).toBe(9);
  // Aliasing, not a copy: a write through either is visible through the other.
  view[20] = 7;
  expect(new Uint8Array(memory.buffer)[20]).toBe(7);
  new Uint8Array(memory.buffer)[21] = 5;
  expect(view[21]).toBe(5);
  expect(Array.from(new Uint8Array(memory.buffer).subarray(10, 13))).toEqual([1, 2, 3]);
});

test("only JavaScriptCore stack evidence with a WebKit user agent enables the hint", () => {
  const jsc = "createBunExecutor@https://example.test/worker.js:12:34\nglobal code@https://example.test/worker.js:1:1";
  const v8 = "Error\n    at createBunExecutor (https://example.test/worker.js:12:34)";
  const gecko = "createBunExecutor@https://example.test/worker.js:12:34\n@https://example.test/worker.js:1:1\n";
  const safari = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.4 Safari/605.1.15";
  const linuxWebKit = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15";
  const iosChrome = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/140.0 Mobile/15E148 Safari/604.1";
  const iosFirefox = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/140.0 Mobile/15E148 Safari/605.1.15";
  const chrome = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36";
  const firefox = "Mozilla/5.0 (X11; Linux x86_64; rv:157.0) Gecko/20100101 Firefox/157.0";
  for (const agent of [safari, linuxWebKit, iosChrome, iosFirefox]) expect(webKitHost(jsc, agent)).toBe(true);
  expect(webKitHost(v8, chrome)).toBe(false);
  expect(webKitHost(jsc, chrome)).toBe(false);
  expect(webKitHost(gecko, firefox)).toBe(false);
  expect(webKitHost(v8, safari)).toBe(false);
  expect(webKitHost("", safari)).toBe(false);
  expect(webKitHost("Error", safari)).toBe(false);
  expect(webKitHost(jsc, "")).toBe(false);
  expect(webKitHost(jsc, "Bun/1.4.4")).toBe(false);
});

test("an observed import keeps the guest's return value and thrown identity", () => {
  const failure = new Error("guest failure");
  let ticks = 0;
  const imports = observeMemoryImports({ wasi_snapshot_preview1: {
    sched_yield: () => 42,
    proc_raise() { throw failure; },
  } }, () => { ticks++; }, false);
  const calls = imports.wasi_snapshot_preview1 as Record<string, () => number>;
  expect(calls.sched_yield!()).toBe(42);
  expect(() => calls.proc_raise!()).toThrow(failure);
  expect(ticks).toBe(2);
});
