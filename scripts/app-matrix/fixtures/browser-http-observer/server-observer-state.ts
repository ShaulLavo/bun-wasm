export type ObserverRecord = {
  probe: string;
  stage: string;
  at: number;
  details: Record<string, unknown>;
};

type Registration = {
  nextWorker: boolean;
  runtime: string | undefined;
  argv1: string;
  pid: number;
};

type ObserverState = {
  registered: boolean;
  registration: Registration | null;
  records: ObserverRecord[];
};

const stateKey = Symbol.for("bun-wasm.browser-serving-http-observer");
const globalState = globalThis as typeof globalThis & { [stateKey]?: ObserverState };

export function getObserverState(): ObserverState {
  const existing = globalState[stateKey];
  if (existing) return existing;
  const created: ObserverState = { registered: false, registration: null, records: [] };
  globalState[stateKey] = created;
  return created;
}

export function markRegistered(): void {
  const state = getObserverState();
  state.registered = true;
  state.registration = {
    nextWorker: process.env.NEXT_PRIVATE_WORKER === "1",
    runtime: process.env.NEXT_RUNTIME,
    argv1: process.argv[1] ?? "",
    pid: process.pid,
  };
}

export function record(probe: string, stage: string, details: Record<string, unknown> = {}): void {
  const state = getObserverState();
  if (state.records.length >= 64) return;
  const at = Date.now();
  state.records.push({ probe, stage, at, details });
  try {
    process.stderr.write("[guest-http] " + JSON.stringify({ probe, stage, at, ...details }) + "\n");
  } catch {}
}

export function observerSnapshot() {
  const state = getObserverState();
  return {
    hook: "next-instrumentation-register",
    servingContext: state.registered && state.registration?.nextWorker === true,
    registered: state.registered,
    registration: state.registration,
    records: state.records,
  };
}
