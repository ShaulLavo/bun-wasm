/** Runtime calls the interruption harness is awaiting, so a hung run names the stuck call. */
const inflight = new Map<number, { label: string; since: number }>();
let nextCall = 0;

export async function trackCall<T>(label: string, call: () => Promise<T>): Promise<T> {
  const id = nextCall++;
  inflight.set(id, { label, since: performance.now() });
  try { return await call(); }
  finally { inflight.delete(id); }
}

export function inflightCalls(): string[] {
  const now = performance.now();
  return Array.from(inflight.values(), call => `${call.label} (${Math.round(now - call.since)} ms)`);
}
