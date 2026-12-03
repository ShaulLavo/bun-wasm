import type { Runtime } from "waffle";
import { GuestFileReader, type GuestRoots } from "./guest-file";
import { nextBuildFiles, record, type FileRead } from "./next-build-files";

declare const playground: { fs?: GuestRoots; runtime?: Pick<Runtime, "processes"> };
type Available<T> = { status: "observed"; value: T } | { status: "unavailable"; reason: string };
export interface NextBuildCapture { at: number; files: FileRead[]; memory: Available<unknown>; processes: Available<unknown> }
declare global {
  var __goalsNextBuildRead: ((deadline: number) => Promise<NextBuildCapture>) | undefined;
  var __goalsNextBuildClose: (() => void) | undefined;
}
const numberKeys = ["pid", "parentPid", "rootPid", "job", "bytes", "members", "reserved", "retained", "regions", "pins", "published", "holds", "watches", "committedBytes", "memberPages", "freeBytes"];
function selectedNumbers(value: unknown, keys: readonly string[]): Record<string, number | null> {
  const input = record(value);
  return Object.fromEntries(keys.map(key => [key, typeof input?.[key] === "number" && Number.isSafeInteger(input[key]) && input[key] >= 0 ? input[key] : null]));
}
function failure(value: unknown): unknown {
  const item = record(value);
  if (!item) return null;
  return { ...selectedNumbers(item, ["bytes", "previousUsableBytes", "allocatorLiveBytes", "allocatorPeakBytes", "wasmCapacityBeforeBytes", "wasmCapacityAfterBytes"]), category: typeof item.category === "string" ? item.category.slice(0, 128) : null, reason: "unknown" };
}
function memoryRow(value: unknown): unknown[] {
  const item = record(value);
  if (!item || item.engine !== "quickjs") return [];
  return [{ engine: "quickjs", id: typeof item.id === "string" ? item.id.slice(0, 128) : null, commandId: typeof item.commandId === "string" ? item.commandId.slice(0, 128) : null,
    ...selectedNumbers(item, ["time", "commandStartedAt", "commandSequence", "wasmCapacityBytes", "memoryLimitBytes", "allocatorLiveBytes", "allocatorPeakBytes", "jsHeapBytes", "arrayBufferBytes", "swcBytes"]),
    terminal: typeof item.terminal === "boolean" ? item.terminal : null, acknowledgement: "unknown; supported hook does not expose an acknowledgement field",
    notes: typeof item.notes === "string" ? item.notes.slice(0, 2048) : null,
    failedAllocation: failure(item.failedAllocation), allocatorFailure: failure(item.allocatorFailure), frozenAllocatorFailure: failure(item.frozenAllocatorFailure), engineFailure: failure(item.engineFailure),
    engineCounters: selectedNumbers(item.engineCounters, ["refreshSequence", "mallocBytes", "structuralHeapBytes", "arrayBufferBytes", "arrayBufferCount", "countersValid", "automaticGcCount", "mallocBytesAfterAutomaticGc", "mallocGcThreshold", "currentMallocBytes"]),
  }];
}
async function memory(active: () => void): Promise<unknown> {
  active();
  const getter: unknown = Reflect.get(globalThis, "__bunMemorySnapshots");
  if (typeof getter !== "function") throw new Error("QuickJS memory hook unavailable");
  const rows: unknown = await getter("quickjs", false);
  active();
  if (!Array.isArray(rows)) throw new Error("Unexpected memory snapshot shape");
  return { rows: rows.slice(0, 64).flatMap(memoryRow), truncated: rows.length > 64, freshness: "Counters can be stale between host-import boundaries; null is unknown, not headroom" };
}
async function processes(active: () => void): Promise<unknown> {
  active();
  if (!playground.runtime) throw new Error("Runtime process metadata unavailable");
  const service = await playground.runtime.processes();
  active();
  const workers: unknown = service.workerMemory();
  active();
  const groups: unknown = service.memoryGroups();
  active();
  if (!Array.isArray(workers) || !Array.isArray(groups)) throw new Error("Unexpected process metadata shape");
  return { workers: workers.slice(0, 64).map(row => selectedNumbers(row, numberKeys.slice(0, 5))),
    groups: groups.slice(0, 64).map(groupRow), truncated: workers.length > 64 || groups.length > 64,
    freshness: "Worker byte counts may be stale; group counters are owner metadata, not allocation headroom" };
}
function groupRow(value: unknown): unknown {
  const item = record(value);
  return { ...selectedNumbers(item, numberKeys.slice(5)), id: typeof item?.id === "string" ? item.id.slice(0, 128) : null,
    pids: Array.isArray(item?.pids) ? item.pids.filter((pid: unknown) => typeof pid === "number" && Number.isSafeInteger(pid) && pid >= 0).slice(0, 64) : null,
    bypassed: typeof item?.bypassed === "boolean" ? item.bypassed : null };
}
async function capture(deadline: number): Promise<NextBuildCapture> {
  const at = Date.now();
  if (at >= deadline - 25) throw new Error("Next observation deadline expired");
  let closed = false;
  function active(): void {
    if (closed || Date.now() >= deadline - 25) throw new Error("Next observation closed or deadline expired");
  }
  const reader = new GuestFileReader(playground.fs, active);
  let rejectClosed: (reason: Error) => void = () => {};
  const cancelled = new Promise<never>((_resolve, reject) => { rejectClosed = reject; });
  function close(): void {
    if (closed) return;
    closed = true;
    reader.close();
    rejectClosed(new Error("Next observation closed or deadline expired"));
  }
  globalThis.__goalsNextBuildClose = close;
  const timer = setTimeout(close, Math.max(0, deadline - Date.now() - 25));
  async function read(spec: typeof nextBuildFiles[number]): Promise<FileRead> {
    try {
      const { bytes, size, offset, sizeAfter } = await reader.read(spec.path, spec.limit, spec.tail);
      return { path: spec.path, status: "read", bytes: bytes.length, size, offset, truncated: offset > 0 || bytes.length !== size || sizeAfter !== size, text: new TextDecoder().decode(bytes) };
    } catch (error) { return { path: spec.path, status: "unavailable", reason: String(error) }; }
  }
  const available = async <T>(operation: () => Promise<T>): Promise<Available<T>> => {
    try { return { status: "observed", value: await Promise.race([operation(), cancelled]) }; }
    catch (error) { return { status: "unavailable", reason: String(error) }; }
  };
  try {
    const files = Promise.all(nextBuildFiles.map(spec => available(() => read(spec)).then(result => result.status === "observed" ? result.value : { path: spec.path, ...result })));
    const [observedFiles, observedMemory, observedProcesses] = await Promise.all([files, available(() => memory(active)), available(() => processes(active))]);
    return { at, files: observedFiles, memory: observedMemory, processes: observedProcesses };
  } finally { clearTimeout(timer); close(); }
}
globalThis.__goalsNextBuildRead = capture;
