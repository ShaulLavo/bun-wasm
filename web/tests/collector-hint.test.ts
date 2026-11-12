import { expect, test } from "bun:test";
import { captureHintIntrinsics, createCollectorHint, hostCollectorHint, webKitHost, type HintIntrinsics } from "../src/collector-hint";
import { observeMemoryImports } from "../src/memory-channel";

/** Intrinsics with an injected clock and clone; the buffer reads and brand check are the real ones. */
function injected(options: { throwOn?: number } = {}) {
  const real = captureHintIntrinsics();
  if (!real) throw new Error("the test host lacks the hint's intrinsics");
  let time = 0;
  const reads: number[] = [];
  const clones: SharedArrayBuffer[] = [];
  const intrinsics: HintIntrinsics = {
    now() { reads.push(time); return time; },
    clone(buffer) {
      clones.push(buffer);
      if (clones.length === options.throwOn) throw new Error("clone refused");
      return undefined;
    },
    buffer: real.buffer,
    shared: real.shared,
  };
  return { intrinsics, reads, clones, at(value: number) { time = value; } };
}

const sharedMemory = () => new WebAssembly.Memory({ initial: 1, maximum: 4, shared: true });

test("attempts are at least one interval apart, exactly at the boundary, with no catch-up after a long gap", () => {
  const host = injected();
  const hint = createCollectorHint(host.intrinsics, 25);
  host.at(100);
  hint.bind(sharedMemory());
  for (const time of [110, 124.9]) { host.at(time); hint.tick(); }
  expect(host.clones).toHaveLength(0);
  host.at(125); hint.tick();
  expect(host.clones).toHaveLength(1);
  host.at(149.9); hint.tick();
  expect(host.clones).toHaveLength(1);
  // A ten-second gap earns one attempt, not four hundred.
  host.at(10_150); hint.tick();
  host.at(10_160); hint.tick();
  expect(host.clones).toHaveLength(2);
  host.at(10_175); hint.tick();
  expect(host.clones).toHaveLength(3);
  expect(hint.stats()).toMatchObject({ ticks: 7, attempts: 3, failures: 0 });
  expect(hint.stats().longestGapMs).toBeCloseTo(10_000.1, 6);
});

test("a failed clone disables the hint for the process without throwing", () => {
  const host = injected({ throwOn: 1 });
  const hint = createCollectorHint(host.intrinsics, 25);
  hint.bind(sharedMemory());
  host.at(25);
  expect(() => hint.tick()).not.toThrow();
  const reads = host.reads.length;
  for (const time of [50, 75, 100]) { host.at(time); hint.tick(); }
  hint.bind(sharedMemory());
  host.at(200); hint.tick();
  expect(host.clones).toHaveLength(1);
  expect(host.reads).toHaveLength(reads);
  expect(hint.stats()).toMatchObject({ attempts: 1, failures: 1 });
});

test("a released hint does no work", () => {
  const host = injected();
  const hint = createCollectorHint(host.intrinsics, 25);
  hint.bind(sharedMemory());
  hint.release();
  const reads = host.reads.length;
  for (const time of [25, 50, 1000]) { host.at(time); hint.tick(); }
  expect(host.reads).toHaveLength(reads);
  expect(host.clones).toHaveLength(0);
});

test("a disabled host does no clock or clone work", () => {
  const host = injected();
  const disabled = hostCollectorHint("global code@https://example.test/w.js:1:1", "Mozilla/5.0 (X11; Linux x86_64) Chrome/157.0 Safari/537.36", host.intrinsics);
  expect(disabled.enabled).toBe(false);
  disabled.bind(sharedMemory());
  for (const time of [25, 50, 1000]) { host.at(time); disabled.tick(); }
  expect(host.reads).toHaveLength(0);
  expect(host.clones).toHaveLength(0);
  expect(createCollectorHint(undefined).enabled).toBe(false);
});

test("an unshared memory never reaches the clone", () => {
  const host = injected();
  const hint = createCollectorHint(host.intrinsics, 25);
  hint.bind(new WebAssembly.Memory({ initial: 1, maximum: 4 }));
  hint.bind({ buffer: new SharedArrayBuffer(65536) });
  for (const time of [25, 50, 1000]) { host.at(time); hint.tick(); }
  expect(host.clones).toHaveLength(0);
  expect(hint.stats().ticks).toBe(0);
});

test("the real clone aliases the current shared memory after growth and leaves its bytes unchanged", () => {
  const intrinsics = captureHintIntrinsics();
  if (!intrinsics) throw new Error("the test host lacks the hint's intrinsics");
  const clones: unknown[] = [];
  let time = 0;
  const hint = createCollectorHint({ ...intrinsics, now: () => time, clone(buffer) { const copy = intrinsics.clone(buffer); clones.push(copy); return copy; } }, 25);
  const memory = sharedMemory();
  new Uint8Array(memory.buffer).set([1, 2, 3], 10);
  hint.bind(memory);
  memory.grow(2);
  new Uint8Array(memory.buffer).set([9], 3 * 65536 - 1);
  time = 25;
  hint.tick();
  const clone = clones[0];
  if (!(clone instanceof SharedArrayBuffer)) throw new Error("the clone is not a SharedArrayBuffer");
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
