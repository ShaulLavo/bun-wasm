import type { MemorySnapshot } from "../../web/src/memory-telemetry";

interface Identity { id: string; engine: string; pid: number; parentPid: number; job: number; argv: readonly string[]; terminal: boolean; exit: { kind: string; code: number } | null }
interface ProcessIdentity extends Identity { stage: string }
export interface ChildObservation { process: ProcessIdentity; live: MemorySnapshot | null; terminal: MemorySnapshot | null }
interface Collector {
  stage: string;
  read(): Promise<ChildObservation[]>;
  stop(): void;
}
declare global {
  var __bunMemorySnapshots: (engine: string, refresh: boolean) => Promise<MemorySnapshot[]>;
  var __bunDiagnosticMemoryProcess: ((value: Identity) => void) | undefined;
  var __smMemoryCollector: Collector | undefined;
}

export function armMemoryCollector(): void {
  if (typeof globalThis.__bunMemorySnapshots !== "function") throw new Error("Existing SM snapshot observer is unavailable");
  if (globalThis.__smMemoryCollector || globalThis.__bunDiagnosticMemoryProcess) throw new Error("Diagnostic observer already armed");
  const records = new Map<string, ChildObservation>();
  let pending: Promise<void> | undefined;
  let stopped = false;
  let errorMessage: string | undefined;
  const observer = (value: Identity) => {
    if (value.engine !== "spidermonkey") return;
    const previous = records.get(value.id);
    if (previous) { previous.process.exit = value.exit; previous.process.terminal = value.terminal; return; }
    const process = { ...value, stage: collector.stage, argv: Array.from(value.argv) };
    records.set(value.id, { process, live: null, terminal: null });
  };
  async function sample(): Promise<void> {
    const snapshots = await globalThis.__bunMemorySnapshots("spidermonkey", false);
    for (const snapshot of snapshots) {
      const row = records.get(snapshot.id);
      if (!row) continue;
      if (snapshot.terminal) row.terminal = snapshot;
      else if (typeof snapshot.wasmCapacityBytes === "number") row.live = snapshot;
    }
  }
  function tick(): Promise<void> {
    if (stopped) return Promise.resolve();
    return pending ??= sample().catch(error => { errorMessage = String(error); }).finally(() => { pending = undefined; });
  }
  const timer = setInterval(() => { void tick(); }, 100);
  const collector: Collector = {
    stage: "positive-control",
    async read() { await tick(); if (errorMessage) throw new Error(errorMessage); return Array.from(records.values()); },
    stop() { stopped = true; clearInterval(timer); delete globalThis.__bunDiagnosticMemoryProcess; },
  };
  globalThis.__bunDiagnosticMemoryProcess = observer;
  globalThis.__smMemoryCollector = collector;
}

export function hasChildCoverage(row: ChildObservation): boolean {
  const { process, live, terminal } = row;
  if (!live || !terminal || process.engine !== "spidermonkey" || process.pid <= 0 || process.parentPid <= 0) return false;
  if (!process.terminal || process.exit?.kind !== "exited" || process.exit.code !== 0 || live.terminal || !terminal.terminal || live.id !== terminal.id || process.id !== live.id || live.commandId !== terminal.commandId) return false;
  if (!process.argv.some(value => value.includes("__sm_memory_positive.ts"))) return false;
  return [live, terminal].every(snapshot => snapshot.engine === "spidermonkey"
    && Number(snapshot.commandId.slice(snapshot.commandId.lastIndexOf(":") + 1)) === process.job
    && typeof snapshot.wasmCapacityBytes === "number" && snapshot.wasmCapacityBytes > 0
    && typeof snapshot.allocatorLiveBytes === "number" && snapshot.allocatorLiveBytes > 0
    && typeof snapshot.allocatorPeakBytes === "number" && snapshot.allocatorPeakBytes >= snapshot.allocatorLiveBytes
    && snapshot.memoryLimitBytes === 1_073_741_824 && snapshot.jsHeapBytes === null);
}

export function failedChildCoverage(row: ChildObservation): string[] {
  const missing: string[] = [];
  const snapshot = row.terminal;
  if (!snapshot) return ["terminal child snapshot"];
  if (!row.live || row.live.id !== snapshot.id) missing.push("matching live child snapshot");
  if (!row.process.terminal || row.process.exit === null || row.process.exit.code === 0) missing.push("terminal nonzero child outcome");
  if (row.process.id !== snapshot.id || Number(snapshot.commandId.slice(snapshot.commandId.lastIndexOf(":") + 1)) !== row.process.job) missing.push("exact process and command correlation");
  if (snapshot.engine !== "spidermonkey" || !snapshot.terminal) missing.push("terminal SM identity");
  for (const key of ["wasmCapacityBytes", "memoryLimitBytes", "allocatorLiveBytes", "allocatorPeakBytes"]) {
    const value: unknown = Reflect.get(snapshot, key);
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) missing.push(key);
  }
  const failure = snapshot.frozenAllocatorFailure ?? snapshot.allocatorFailure ?? snapshot.failedAllocation;
  if (!failure || typeof failure.bytes !== "number" || !failure.category) missing.push("numeric allocation request and failure category");
  return missing;
}

export function sanitizeChild(row: ChildObservation): unknown {
  const hash = (value: string) => new Bun.CryptoHasher("sha256").update(value).digest("hex");
  const snapshot = (value: MemorySnapshot | null) => value === null ? null : {
    id: hash(value.id), commandId: hash(value.commandId), commandSequence: value.commandSequence,
    commandStartedAt: value.commandStartedAt, time: value.time, engine: value.engine, terminal: value.terminal,
    wasmCapacityBytes: value.wasmCapacityBytes, memoryLimitBytes: value.memoryLimitBytes,
    allocatorLiveBytes: value.allocatorLiveBytes, allocatorPeakBytes: value.allocatorPeakBytes,
    failedAllocation: value.failedAllocation, allocatorFailure: value.allocatorFailure,
    frozenAllocatorFailure: value.frozenAllocatorFailure, engineFailure: value.engineFailure,
    jsHeapBytes: value.jsHeapBytes, arrayBufferBytes: value.arrayBufferBytes, swcBytes: value.swcBytes,
    engineCounters: value.engineCounters,
  };
  return {
    process: { id: hash(row.process.id), pid: row.process.pid, parentPid: row.process.parentPid,
      job: row.process.job, stage: row.process.stage, engine: row.process.engine,
      argvSHA256: hash(JSON.stringify(row.process.argv)), executable: row.process.argv[0]?.split("/").at(-1),
      script: row.process.argv.find(arg => /^\/home\/user\/.*\.(?:[cm]?js|tsx?)$/.test(arg))?.replace("/home/user/", "<project>/") ?? null,
      commandClass: row.process.argv.some(arg => arg.includes("__sm_memory_positive.ts")) ? "positive-control"
        : row.process.argv.some(arg => arg.startsWith("--service=")) ? "esbuild-service" : "bun-package-command",
      terminal: row.process.terminal, exit: row.process.exit },
    live: snapshot(row.live), terminal: snapshot(row.terminal),
  };
}
