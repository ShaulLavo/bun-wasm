import { readTelemetryRecord, telemetryCount } from "./memory-telemetry.ts";

export const growthExport = "bun_memory_allocation_growth_v1";
export const growthByteLength = 232;
export const growthFields = ["version", "byteLength", "state", "coverage", "transaction", "category", "requestedBytes",
  "memoryBeforeBytes", "memoryAfterBytes", "attempts", "completed", "successes", "failures", "zeroQueries", "pending",
  "firstFailedOrdinal", "firstFailedRequestedBytes", "firstFailedPages", "firstFailedOutcome", "firstFailedPreviousPages", "firstFailedMemoryBeforeBytes", "firstFailedMemoryAfterBytes",
  "lastOrdinal", "lastRequestedBytes", "lastPages", "lastOutcome", "lastPreviousPages", "lastMemoryBeforeBytes", "lastMemoryAfterBytes"] as const;
export type AllocationGrowth = Readonly<Record<typeof growthFields[number], number | null>>;
export type GrowthTrap = Readonly<{
  kind: "first-native-allocation-growth-v1";
  nativeIndex: number | null;
  nativeName: string | null;
  callSequence: number | null;
  getterPresent: boolean | null;
  readFailed: boolean | null;
  growth: AllocationGrowth | null;
}>;

export function readAllocationGrowth(exports: WebAssembly.Exports): AllocationGrowth | null {
  if (!(exports.memory instanceof WebAssembly.Memory)) throw new TypeError("Missing core memory");
  const words = readTelemetryRecord(exports.memory, exports, growthExport, growthByteLength);
  if (!words || words[2] === 0n) return null;
  const record = Object.fromEntries(growthFields.map((key, index) => [key, telemetryCount(words[index])]));
  // An absent attempt is not an attempt whose previous memory happened to be zero.
  if (words[18] === 0n) for (const key of growthFields.slice(15, 22)) record[key] = null;
  if (words[25] === 0n) for (const key of growthFields.slice(22)) record[key] = null;
  return normalizeAllocationGrowth(record);
}

function own(record: object, key: string): unknown {
  return Object.getOwnPropertyDescriptor(record, key)?.value;
}
export function safeCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}
export function normalizeAllocationGrowth(value: unknown): AllocationGrowth | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (own(value, "version") !== 1 || own(value, "byteLength") !== growthByteLength) return null;
  // Construct through the authoritative field list, then validate the complete key set.
  const result = Object.fromEntries(growthFields.map(key => [key, safeCount(own(value, key))]));
  return result as AllocationGrowth;
}

export function createAllocationGrowthTrap(exports: WebAssembly.Exports) {
  const hook: unknown = Object.getOwnPropertyDescriptor(globalThis, Symbol.for("bunwasm.local.allocationGrowth"))?.value;
  if (!hook || typeof hook !== "object") return;
  const emit: unknown = own(hook, "emit");
  if (typeof emit !== "function") return;
  let failed = false;
  let sequence = 0;
  let names: readonly string[] = [];
  return {
    describe(value: unknown) {
      if (!value || typeof value !== "object" || !("natives" in value)) return;
      if (Array.isArray(value.natives) && value.natives.every(name => typeof name === "string")) names = value.natives.slice();
    },
    call<T>(index: number, invoke: () => T): T {
      if (failed) return invoke();
      sequence++;
      try { return invoke(); }
      catch (error) {
        failed = true;
        let growth: AllocationGrowth | null = null;
        let readFailed = false;
        let getterPresent = false;
        try { getterPresent = typeof exports[growthExport] === "function"; growth = readAllocationGrowth(exports); }
        catch { readFailed = true; }
        const record: GrowthTrap = Object.freeze({ kind: "first-native-allocation-growth-v1", nativeIndex: index,
          nativeName: names[index] ?? null, callSequence: sequence, getterPresent, readFailed, growth });
        try { emit(record); } catch { /* A secondary sink cannot replace the original exception. */ }
        throw error;
      }
    },
  };
}
