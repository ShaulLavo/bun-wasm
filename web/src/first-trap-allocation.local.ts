import { readTelemetryRecord, telemetryCount } from "./memory-telemetry.ts";

const hook = Symbol.for("bunwasm.local.firstNativeTrapAllocation");
export type TrapRecord = Readonly<{
  kind: "first-native-call-trap";
  nativeIndex: number;
  nativeName: string | null;
  modulePath: string | null;
  callSequence: number;
  inputPointer: number;
  inputLength: number;
  declaredMaximumBytes: number | null;
  memoryBytesBeforeCall: number | null;
  memoryBytesAtTrap: number | null;
  failuresBeforeCall: number | null;
  failuresAtTrap: number | null;
  firstFailureCategoryBeforeCall: number | null;
  frozenExportPresent: boolean;
  telemetryReadFailed: boolean;
  firstFailedRequestBytes: number | null;
  firstFailedCategory: number | null;
  firstFailurePreviousUsableBytes: number | null;
  firstFailureAllocatorLiveBytes: number | null;
  firstFailureAllocatorPeakBytes: number | null;
  firstFailureMemoryBeforeBytes: number | null;
  firstFailureMemoryAfterBytes: number | null;
  allocatorLiveBytesAtTrap: number | null;
  allocatorPeakBytesAtTrap: number | null;
}>;

type Configuration = { declaredMaximumBytes: number | null; emit(record: TrapRecord): void };
function configured(): Configuration | undefined {
  const value: unknown = Object.getOwnPropertyDescriptor(globalThis, hook)?.value;
  if (!value || typeof value !== "object") return;
  const declaredMaximumBytes: unknown = Object.getOwnPropertyDescriptor(value, "declaredMaximumBytes")?.value;
  const emit: unknown = Object.getOwnPropertyDescriptor(value, "emit")?.value;
  if (typeof emit !== "function") return;
  if (declaredMaximumBytes !== null && (typeof declaredMaximumBytes !== "number" || !Number.isSafeInteger(declaredMaximumBytes) || declaredMaximumBytes < 0)) return;
  return { declaredMaximumBytes, emit: record => { emit(record); } };
}

function cached(exports: WebAssembly.Exports) {
  const memory = exports.memory;
  if (!(memory instanceof WebAssembly.Memory)) throw new TypeError("Missing core memory");
  const current = readTelemetryRecord(memory, exports, "bun_memory_telemetry", 80);
  const frozen = readTelemetryRecord(memory, exports, "bun_memory_failure_telemetry", 72);
  return { memoryBytes: memory.buffer.byteLength, current, frozen };
}
function sample(exports: WebAssembly.Exports) {
  try { return { data: cached(exports), readFailed: false }; }
  catch { return { data: null, readFailed: true }; }
}

// Local only. Reads two nonallocating core getters, never RESULT or engine refresh.
export function createFirstTrapAllocation(exports: WebAssembly.Exports, configuration = configured()) {
  if (!configuration) return;
  const options = configuration;
  let names: readonly string[] = [];
  let failed = false;
  let sequence = 0;
  let first: TrapRecord | null = null;
  function capture(index: number, args: readonly unknown[], pointer: number, length: number, before: ReturnType<typeof sample>) {
    if (failed) return;
    failed = true;
    const after = sample(exports);
    const current = after.data?.current;
    const frozen = after.data?.frozen;
    const category = telemetryCount(frozen?.[3]);
    const recorded = category !== null && category !== 0 ? frozen : null;
    const nativeName = names[index] ?? null;
    const moduleCall = nativeName === "hostModuleRecord" || nativeName === "hostModuleSource" || nativeName === "hostCjsSource";
    first = Object.freeze({ kind: "first-native-call-trap", nativeIndex: index, nativeName,
      modulePath: moduleCall && typeof args[0] === "string" ? args[0] : null,
      callSequence: sequence, inputPointer: pointer, inputLength: length,
      declaredMaximumBytes: options.declaredMaximumBytes,
      memoryBytesBeforeCall: before.data?.memoryBytes ?? null, memoryBytesAtTrap: after.data?.memoryBytes ?? null,
      failuresBeforeCall: telemetryCount(before.data?.current?.[6]), failuresAtTrap: telemetryCount(current?.[6]),
      firstFailureCategoryBeforeCall: telemetryCount(before.data?.current?.[5]),
      frozenExportPresent: typeof exports.bun_memory_failure_telemetry === "function",
      telemetryReadFailed: before.readFailed || after.readFailed,
      firstFailedRequestBytes: telemetryCount(recorded?.[2]), firstFailedCategory: recorded ? category : null,
      firstFailurePreviousUsableBytes: telemetryCount(recorded?.[4]),
      firstFailureAllocatorLiveBytes: telemetryCount(recorded?.[5]), firstFailureAllocatorPeakBytes: telemetryCount(recorded?.[6]),
      firstFailureMemoryBeforeBytes: telemetryCount(recorded?.[7]), firstFailureMemoryAfterBytes: telemetryCount(recorded?.[8]),
      allocatorLiveBytesAtTrap: telemetryCount(current?.[2]), allocatorPeakBytesAtTrap: telemetryCount(current?.[3]),
    });
    options.emit(first);
  }
  return {
    describe(value: unknown) {
      if (!value || typeof value !== "object" || !("natives" in value)) return;
      if (Array.isArray(value.natives) && value.natives.every(name => typeof name === "string")) names = value.natives.slice();
    },
    call(index: number, args: readonly unknown[], pointer: number, length: number) {
      const native = exports.bunwasm_call;
      if (typeof native !== "function") throw new TypeError("Missing bunwasm_call");
      if (failed) return native(index, pointer, length);
      sequence++;
      const before = sample(exports);
      try { return native(index, pointer, length); }
      catch (error) {
        try { capture(index, args, pointer, length, before); } catch { /* Keep the original exception. */ }
        throw error;
      }
    },
    readFirstTrap(): TrapRecord | null { return first === null ? null : { ...first }; },
  };
}
