// A collection hint for process workers on WebKit hosts.
//
// JavaScriptCore counts the full size of every shared Wasm memory a worker references as part of
// that worker's heap, and lets the worker allocate in proportion to that count before it collects.
// A worker holding a large shared memory can therefore pile up gigabytes of ordinary garbage.
// Cloning the memory's SharedArrayBuffer creates one more buffer object that JavaScriptCore counts
// as a fresh allocation of the memory's size, which moves the next collection closer. The clone
// aliases the existing backing bytes; it still allocates a wrapper and serialization metadata.
//
// This is a best-effort hint, not a bound: the web platform has no supported way to request a
// collection or cap a worker's heap. Hints may reduce garbage that builds up while host boundaries
// occur often enough. Nothing bounds garbage from a long stretch of guest JavaScript without a host
// call, or what a worker still holds when it parks. Imports a Wasm start section calls before the
// executor sees the memory run unhinted.

/** Minimum time between hint attempts. A starting value from the reproducer, not a tuned optimum. */
export const COLLECTOR_HINT_INTERVAL_MS = 25;

/** Host callables, captured before any guest code can replace the globals they come from. */
export interface HintIntrinsics {
  now(): number;
  clone(buffer: SharedArrayBuffer): unknown;
  /** The memory's current buffer, through the native `WebAssembly.Memory.prototype.buffer` getter. */
  buffer(memory: WebAssembly.Memory): unknown;
  /** A brand check: true only for a real SharedArrayBuffer. */
  shared(value: unknown): value is SharedArrayBuffer;
}

export interface CollectorHintStats {
  /** Host boundaries observed while a memory was bound. */
  readonly ticks: number;
  readonly attempts: number;
  readonly failures: number;
  /** The longest time between two observed boundaries. */
  readonly longestGapMs: number;
  /** Time between boundaries beyond the interval, summed: how long hints could not run when due. */
  readonly uncoveredMs: number;
}

export interface CollectorHint {
  readonly enabled: boolean;
  /** Admits the process memory. Anything but a shared memory leaves the hint idle. */
  bind(memory: unknown): void;
  /** One host boundary. Never throws. */
  tick(): void;
  /** Drops the memory; later ticks do nothing. */
  release(): void;
  stats(): CollectorHintStats;
}

const apply = Reflect.apply;
const describe = Object.getOwnPropertyDescriptor;

function getter(target: object | undefined, key: string): ((this: unknown) => unknown) | undefined {
  const get = target ? describe(target, key)?.get : undefined;
  return typeof get === "function" ? get : undefined;
}

/** The host's intrinsics, or undefined when any is missing (no isolation, no Wasm, an old engine). */
export function captureHintIntrinsics(scope: typeof globalThis = globalThis): HintIntrinsics | undefined {
  const performance = scope.performance;
  const now = typeof performance?.now === "function" ? performance.now.bind(performance) : undefined;
  const clone = typeof scope.structuredClone === "function" ? scope.structuredClone : undefined;
  const memoryBuffer = getter(scope.WebAssembly?.Memory?.prototype, "buffer");
  const sharedLength = getter(typeof scope.SharedArrayBuffer === "function" ? scope.SharedArrayBuffer.prototype : undefined, "byteLength");
  if (!now || !clone || !memoryBuffer || !sharedLength) return undefined;
  return {
    now,
    clone: buffer => apply(clone, scope, [buffer]),
    buffer: memory => apply(memoryBuffer, memory, []),
    shared(value): value is SharedArrayBuffer {
      try { apply(sharedLength, value, []); return true; }
      catch { return false; }
    },
  };
}

// Captured when the worker loads this module, before the guest runs.
const hostIntrinsics = captureHintIntrinsics();

const browserImpostors = /Chrome\/|Chromium\/|HeadlessChrome|Edg\/|OPR\/|Firefox\/|Android|SamsungBrowser|Electron\//;

/**
 * Whether the worker runs on JavaScriptCore, from positive evidence: a JavaScriptCore-style stack
 * (`name@url:line:column`, never V8's `at` frames) and a WebKit user agent that names no other
 * engine. This covers desktop Safari, Linux WebKit and every iOS browser. Unknown hosts stay off.
 */
export function webKitHost(stack: string, userAgent: string): boolean {
  if (!stack || /\n\s+at /.test(stack)) return false;
  if (!/@\S+:\d+:\d+$/m.test(stack)) return false;
  return /\bAppleWebKit\/\d/.test(userAgent) && !browserImpostors.test(userAgent);
}

/** The hint for this worker: active on a WebKit host with every intrinsic, otherwise inert. */
export function hostCollectorHint(stack: string, userAgent: string, intrinsics = hostIntrinsics): CollectorHint {
  return createCollectorHint(webKitHost(stack, userAgent) ? intrinsics : undefined);
}

const inert: CollectorHint = {
  enabled: false,
  bind() {},
  tick() {},
  release() {},
  stats: () => ({ ticks: 0, attempts: 0, failures: 0, longestGapMs: 0, uncoveredMs: 0 }),
};

export function createCollectorHint(intrinsics: HintIntrinsics | undefined, intervalMs = COLLECTOR_HINT_INTERVAL_MS): CollectorHint {
  if (!intrinsics) return inert;
  const { now, clone, buffer, shared } = intrinsics;
  let memory: WebAssembly.Memory | undefined;
  let disabled = false;
  let last = 0;
  let previous = 0;
  let ticks = 0, attempts = 0, failures = 0, longestGapMs = 0, uncoveredMs = 0;

  // A fresh read each time: after growth an older wrapper still shows the older length. Neither
  // the clone nor an exception is kept.
  function cloned(target: WebAssembly.Memory): boolean {
    try {
      const current = buffer(target);
      if (!shared(current)) return false;
      clone(current);
      return true;
    } catch { return false; }
  }

  function attempt(target: WebAssembly.Memory): void {
    attempts++;
    if (cloned(target)) return;
    failures++;
    disabled = true;
    memory = undefined;
  }

  return {
    enabled: true,
    bind(candidate) {
      if (disabled || !(candidate instanceof WebAssembly.Memory) || !shared(buffer(candidate))) return;
      memory = candidate;
      last = previous = now();
    },
    tick() {
      const target = memory;
      if (!target) return;
      const at = now();
      const gap = at - previous;
      previous = at;
      ticks++;
      if (gap > longestGapMs) longestGapMs = gap;
      if (gap > intervalMs) uncoveredMs += gap - intervalMs;
      if (at - last < intervalMs) return;
      // The next attempt is one interval after this one, however long the gap was: no catch-up.
      last = at;
      attempt(target);
    },
    release() { memory = undefined; },
    stats: () => ({ ticks, attempts, failures, longestGapMs, uncoveredMs }),
  };
}
