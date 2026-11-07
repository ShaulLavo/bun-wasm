import { normalizeAllocationGrowth, safeCount, type GrowthTrap } from "./allocation-growth.local.ts";
export type { AllocationGrowth, GrowthTrap } from "./allocation-growth.local.ts";
let first: GrowthTrap | null = null;
const transport = new BroadcastChannel("bunwasm.local.allocationGrowth.v1");
function own(record: object, key: string): unknown { return Object.getOwnPropertyDescriptor(record, key)?.value; }
function flag(value: unknown): boolean | null { return typeof value === "boolean" ? value : null; }
transport.onmessage = (event: MessageEvent<unknown>) => {
  if (first !== null) return;
  const record = event.data;
  if (!record || typeof record !== "object" || Array.isArray(record)) return;
  if (own(record, "kind") !== "first-native-allocation-growth-v1") return;
  const name = own(record, "nativeName");
  first = Object.freeze({ kind: "first-native-allocation-growth-v1", nativeIndex: safeCount(own(record, "nativeIndex")),
    nativeName: typeof name === "string" ? name : null, callSequence: safeCount(own(record, "callSequence")),
    getterPresent: flag(own(record, "getterPresent")), readFailed: flag(own(record, "readFailed")),
    growth: normalizeAllocationGrowth(own(record, "growth")) });
};
export function readFirstAllocationGrowth(): GrowthTrap | null {
  return first === null ? null : { ...first, growth: first.growth === null ? null : { ...first.growth } };
}
export function closeAllocationGrowthTransport(): void { transport.close(); }
