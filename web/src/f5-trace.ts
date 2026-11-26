// F5 measurement only (never merged): per-module cost split of the Browser engine's record
// loader. Events are kept on the worker global (`__f5`) and harvested with Playwright's
// Worker.evaluate. Times are epoch milliseconds (timeOrigin + now) so they line up across
// realms.

type Event = [kind: string, start: number, ms: number, extra?: string | number];

interface Trace {
  events: Event[];
  phase: string;
  imports: Record<string, Record<string, [number, number]>>;
  bucketMs: number;
}

const now = () => performance.timeOrigin + performance.now();
const g = globalThis as unknown as { __f5?: Trace };
const trace: Trace = g.__f5 ??= { events: [], phase: "other", imports: {}, bucketMs: 250 };

export const f5Now = now;

export function f5Event(kind: string, start: number, extra?: string | number): void {
  trace.events.push([kind, start, now() - start, extra]);
}

/** Runs `fn` as `phase`, recording its duration under `kind`. */
export function f5Phase<T>(kind: string, extra: string | number | undefined, fn: () => T): T {
  const previous = trace.phase;
  trace.phase = kind;
  const start = now();
  try {
    return fn();
  } finally {
    trace.events.push([kind, start, now() - start, extra]);
    trace.phase = previous;
  }
}

/** Wraps a guest import so its calls count per phase and time bucket. */
export function f5Import(name: string, target: (...args: unknown[]) => unknown, args: unknown[]): unknown {
  const start = now();
  try {
    return Reflect.apply(target, undefined, args);
  } finally {
    const end = now();
    const bucket = String(Math.floor(start / trace.bucketMs));
    const key = `${trace.phase}|${name}`;
    const perBucket = trace.imports[bucket] ??= {};
    const slot = perBucket[key] ??= [0, 0];
    slot[0] += 1;
    slot[1] += end - start;
  }
}
