import type { TrapRecord } from "./first-trap-allocation.local.ts";

type CopiedField<T> = T extends number ? number | null : T extends boolean ? boolean | null : T;
export type FirstNativeTrap = { readonly [K in keyof TrapRecord]: CopiedField<TrapRecord[K]> };

let first: FirstNativeTrap | null = null;
const transport = new BroadcastChannel("bunwasm.local.firstNativeTrapAllocation.v1");
function own(record: object, key: string): unknown {
  return Object.getOwnPropertyDescriptor(record, key)?.value;
}
function integer(record: object, key: string): number | null {
  const value = own(record, key);
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}
function text(record: object, key: string): string | null {
  const value = own(record, key);
  return typeof value === "string" ? value : null;
}
function boolean(record: object, key: string): boolean | null {
  const value = own(record, key);
  return typeof value === "boolean" ? value : null;
}
function copy(record: object): FirstNativeTrap {
  return {
    kind: "first-native-call-trap",
    nativeIndex: integer(record, "nativeIndex"), nativeName: text(record, "nativeName"), modulePath: text(record, "modulePath"),
    callSequence: integer(record, "callSequence"), inputPointer: integer(record, "inputPointer"), inputLength: integer(record, "inputLength"),
    declaredMaximumBytes: integer(record, "declaredMaximumBytes"),
    memoryBytesBeforeCall: integer(record, "memoryBytesBeforeCall"), memoryBytesAtTrap: integer(record, "memoryBytesAtTrap"),
    failuresBeforeCall: integer(record, "failuresBeforeCall"), failuresAtTrap: integer(record, "failuresAtTrap"),
    firstFailureCategoryBeforeCall: integer(record, "firstFailureCategoryBeforeCall"),
    frozenExportPresent: boolean(record, "frozenExportPresent"), telemetryReadFailed: boolean(record, "telemetryReadFailed"),
    firstFailedRequestBytes: integer(record, "firstFailedRequestBytes"), firstFailedCategory: integer(record, "firstFailedCategory"),
    firstFailurePreviousUsableBytes: integer(record, "firstFailurePreviousUsableBytes"),
    firstFailureAllocatorLiveBytes: integer(record, "firstFailureAllocatorLiveBytes"), firstFailureAllocatorPeakBytes: integer(record, "firstFailureAllocatorPeakBytes"),
    firstFailureMemoryBeforeBytes: integer(record, "firstFailureMemoryBeforeBytes"), firstFailureMemoryAfterBytes: integer(record, "firstFailureMemoryAfterBytes"),
    allocatorLiveBytesAtTrap: integer(record, "allocatorLiveBytesAtTrap"), allocatorPeakBytesAtTrap: integer(record, "allocatorPeakBytesAtTrap"),
  };
}
transport.onmessage = (event: MessageEvent<unknown>) => {
  if (first !== null) return;
  try {
    const record = event.data;
    if (!record || typeof record !== "object" || Array.isArray(record)) return;
    if (own(record, "kind") !== "first-native-call-trap") return;
    first = copy(record);
  } catch { /* A listener failure must not affect the command or retry a native. */ }
};

export function readFirstNativeTrap(): FirstNativeTrap | null {
  return first === null ? null : { ...first };
}
export function closeFirstNativeTrapTransport(): void {
  transport.close();
}
