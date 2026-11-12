// An experimental collection hint for process workers on WebKit hosts. Not a shipped fix.
//
// JavaScriptCore counts the size of the Wasm memory a worker references, shared or not, as part
// of that worker's heap, and lets the worker allocate in proportion to that count before it
// collects. A worker can therefore pile up gigabytes of ordinary garbage. Cloning a
// SharedArrayBuffer creates one more buffer object that JavaScriptCore counts as a fresh
// allocation of the buffer's size, which moves the next collection closer. The clone aliases
// the existing backing bytes; it still allocates a wrapper and serialization metadata.
//
// A shared process memory is cloned through its current buffer. An unshared one cannot be: its
// clone would copy the bytes. For it the hint allocates one private, never-touched
// SharedArrayBuffer of a fixed size and clones that. The private buffer is worker-local: it never
// replaces, grows or transfers the guest's memory and is never handed to guest code.
//
// This is a best-effort hint, not a bound. The web platform has no supported way to request a
// collection or cap a worker's heap, and dropping a reference does not return pages. Hints may
// reduce garbage that builds up while host boundaries occur often enough. Nothing bounds garbage
// from a long stretch of guest JavaScript without a host call, or what a worker still holds when
// it parks. Imports a Wasm start section calls before the executor binds run unhinted.

/** Minimum time between hint attempts. A fixed experimental input, not a tuned optimum. */
const COLLECTOR_HINT_INTERVAL_MS = 25;
/** The private pressure buffer for an unshared memory. A fixed experimental input. */
const PRESSURE_BUFFER_BYTES = 512 * 1024 * 1024;

/** Host callables, captured before any guest code can replace the globals they come from. */
export interface HintIntrinsics {
  now(): number;
  clone(buffer: SharedArrayBuffer): unknown;
  /** The memory's current buffer through the native `WebAssembly.Memory.prototype.buffer` getter; throws for anything else. */
  buffer(memory: unknown): unknown;
  /** A brand check: true only for a real SharedArrayBuffer. */
  shared(value: unknown): value is SharedArrayBuffer;
  /** The captured SharedArrayBuffer constructor. May throw when the host refuses the reservation. */
  allocate(bytes: number): unknown;
}

type HintTargetKind = "shared-memory" | "private-buffer";
type HintEnd ="released" | "not-memory" | "allocation" | "trial-clone" | "clone";

/** What one process's hint did. Reported once, after every owned reference is dropped. */
export interface CollectorHintRecord {
  readonly state: "idle" | "active" | "finished";
  readonly kind: HintTargetKind | null;
  /** Bytes the target reported at admission: the memory's size, or the private buffer's. */
  readonly targetBytes: number;
  /** The private buffer's size while it is held, else 0. */
  readonly privateBytes: number;
  readonly boundAt: number | null;
  readonly firstAttemptAt: number | null;
  readonly lastBoundaryAt: number | null;
  readonly endedAt: number | null;
  readonly end: HintEnd | null;
  /** Host boundaries observed while active. */
  readonly ticks: number;
  /** Clone attempts, including the trial at admission. */
  readonly attempts: number;
  readonly failures: number;
  /** The longest time between two boundaries, counting admission and the end. */
  readonly longestGapMs: number;
  /** Time between boundaries beyond the interval, summed, counting admission and the end. */
  readonly uncoveredMs: number;
}

export interface CollectorHint {
  readonly enabled: boolean;
  /** Admits the process memory once and trial-clones its target. Later calls do nothing. Never throws. */
  bind(memory: unknown): void;
  /** One host boundary. Never throws. */
  tick(): void;
  /** Drops every owned reference, then reports. Terminal and idempotent. Never throws. */
  release(): void;
  record(): CollectorHintRecord;
}

export interface HintOptions {
  readonly intervalMs?: number;
  readonly pressureBytes?: number;
  /** Called once with the final record after references are dropped. Its failures are ignored. */
  readonly report?: (record: CollectorHintRecord) => void;
}

const apply = Reflect.apply;
const construct = Reflect.construct;
const describe = Object.getOwnPropertyDescriptor;

function getter(target: object | undefined, key: string): ((this: unknown) => unknown) | undefined {
  const get = target ? describe(target, key)?.get : undefined;
  return typeof get === "function" ? get : undefined;
}

/** The host's intrinsics, or undefined when any is missing (no isolation, no Wasm, an old engine). */
export function captureHintIntrinsics(scope: typeof globalThis = globalThis): HintIntrinsics | undefined {
  if (scope.crossOriginIsolated === false) return undefined;
  const performance = scope.performance;
  const now = typeof performance?.now === "function" ? performance.now.bind(performance) : undefined;
  const clone = typeof scope.structuredClone === "function" ? scope.structuredClone : undefined;
  const Shared = typeof scope.SharedArrayBuffer === "function" ? scope.SharedArrayBuffer : undefined;
  const memoryBuffer = getter(scope.WebAssembly?.Memory?.prototype, "buffer");
  const sharedLength = getter(Shared?.prototype, "byteLength");
  if (!now || !clone || !Shared || !memoryBuffer || !sharedLength) return undefined;
  return {
    now,
    clone: buffer => apply(clone, scope, [buffer]),
    buffer: memory => apply(memoryBuffer, memory, []),
    shared(value): value is SharedArrayBuffer {
      try { apply(sharedLength, value, []); return true; }
      catch { return false; }
    },
    allocate: bytes => construct(Shared, [bytes]),
  };
}

// Captured when the worker loads this module, before the guest runs.
const hostIntrinsics = captureHintIntrinsics();

const browserImpostors = /Chrome\/|Chromium\/|HeadlessChrome|Edg\/|OPR\/|Firefox\/|Android|SamsungBrowser|Electron\//;

/**
 * A conservative admission heuristic, not an engine attestation: a JavaScriptCore-style stack
 * (`name@url:line:column`, never V8's `at` frames) and a WebKit user agent that names no other
 * engine. This covers desktop Safari, Linux WebKit and every iOS browser. Unknown hosts stay off.
 */
export function webKitHost(stack: string, userAgent: string): boolean {
  if (!stack || /\n\s+at /.test(stack)) return false;
  if (!/@\S+:\d+:\d+$/m.test(stack)) return false;
  return /\bAppleWebKit\/\d/.test(userAgent) && !browserImpostors.test(userAgent);
}

/** The hint for this worker: active on a WebKit host with every intrinsic, otherwise inert. */
export function hostCollectorHint(stack: string, userAgent: string, intrinsics = hostIntrinsics, options: HintOptions = {}): CollectorHint {
  return createCollectorHint(webKitHost(stack, userAgent) ? intrinsics : undefined, options);
}

const idleRecord: CollectorHintRecord = {
  state: "idle", kind: null, targetBytes: 0, privateBytes: 0, boundAt: null, firstAttemptAt: null, lastBoundaryAt: null,
  endedAt: null, end: null, ticks: 0, attempts: 0, failures: 0, longestGapMs: 0, uncoveredMs: 0,
};

const inert: CollectorHint = { enabled: false, bind() {}, tick() {}, release() {}, record: () => idleRecord };

type Target = { readonly kind: "shared-memory"; readonly memory: unknown } | { readonly kind: "private-buffer"; readonly buffer: SharedArrayBuffer };
type Admission = { readonly target: Target; readonly bytes: number };

export function createCollectorHint(intrinsics: HintIntrinsics | undefined, options: HintOptions = {}): CollectorHint {
  if (!intrinsics) return inert;
  const { now, clone, buffer, shared, allocate } = intrinsics;
  const intervalMs = options.intervalMs ?? COLLECTOR_HINT_INTERVAL_MS;
  const pressureBytes = options.pressureBytes ?? PRESSURE_BUFFER_BYTES;
  const report = options.report;
  let state: CollectorHintRecord["state"] = "idle";
  let target: Target | undefined;
  let kind: HintTargetKind | null = null;
  let targetBytes = 0;
  let boundAt: number | null = null;
  let firstAttemptAt: number | null = null;
  let lastBoundaryAt: number | null = null;
  let endedAt: number | null = null;
  let end: HintEnd | null = null;
  let ticks = 0, attempts = 0, failures = 0, longestGapMs = 0, uncoveredMs = 0;
  let last = 0;
  let previous = 0;

  const snapshot = (): CollectorHintRecord => ({ state, kind, targetBytes, privateBytes: target?.kind === "private-buffer" ? targetBytes : 0,
    boundAt, firstAttemptAt, lastBoundaryAt, endedAt, end, ticks, attempts, failures, longestGapMs, uncoveredMs });

  function observeGap(at: number): void {
    const gap = at - previous;
    previous = at;
    if (gap > longestGapMs) longestGapMs = gap;
    if (gap > intervalMs) uncoveredMs += gap - intervalMs;
  }

  // A fresh read each time: after growth an older wrapper still shows the older length. Neither
  // the clone nor an exception is kept.
  function cloned(chosen: Target): boolean {
    try {
      const current = chosen.kind === "private-buffer" ? chosen.buffer : buffer(chosen.memory);
      if (!shared(current)) return false;
      clone(current);
      return true;
    } catch { return false; }
  }

  function admit(candidate: unknown): Admission | HintEnd {
    let current: unknown;
    try { current = buffer(candidate); }
    catch { return "not-memory"; }
    if (shared(current)) return { target: { kind: "shared-memory", memory: candidate }, bytes: current.byteLength };
    let pressure: unknown;
    try { pressure = allocate(pressureBytes); }
    catch { return "allocation"; }
    return shared(pressure) ? { target: { kind: "private-buffer", buffer: pressure }, bytes: pressureBytes } : "allocation";
  }

  function finish(reason: HintEnd): void {
    // Every owned reference goes first; reporting can then fail without keeping anything alive.
    target = undefined;
    const wasActive = state === "active";
    state = "finished";
    end = reason;
    endedAt = now();
    if (wasActive) observeGap(endedAt);
    if (!report) return;
    try { report(snapshot()); }
    catch { /* diagnostics never reach the guest or teardown */ }
  }

  function attempt(chosen: Target, at: number): void {
    last = at;
    attempts++;
    firstAttemptAt ??= at;
    if (cloned(chosen)) return;
    failures++;
    finish(attempts === 1 ? "trial-clone" : "clone");
  }

  return {
    enabled: true,
    bind(candidate) {
      if (state !== "idle") return;
      const admitted = admit(candidate);
      if (typeof admitted === "string") { finish(admitted); return; }
      const at = now();
      state = "active";
      target = admitted.target;
      kind = admitted.target.kind;
      targetBytes = admitted.bytes;
      boundAt = previous = at;
      // The trial runs now, before any later await or guest wait could park an untested buffer.
      attempt(admitted.target, at);
    },
    tick() {
      const chosen = target;
      if (!chosen) return;
      const at = now();
      observeGap(at);
      ticks++;
      lastBoundaryAt = at;
      // The next attempt is one interval after the last, however long the gap was: no catch-up.
      if (at - last >= intervalMs) attempt(chosen, at);
    },
    release() {
      if (state !== "finished") finish("released");
    },
    record: snapshot,
  };
}
