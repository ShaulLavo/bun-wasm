import type { TrapRecord } from "./first-trap-allocation.local.ts";

// Bound to the unchanged held guest's actual memory declaration, not a host limit.
const declaredMaximumBytes = 1073741824;
const NativeBroadcastChannel = globalThis.BroadcastChannel;
let transport: BroadcastChannel | undefined;
let sent = false;
Object.defineProperty(globalThis, Symbol.for("bunwasm.local.firstNativeTrapAllocation"), {
  configurable: true,
  value: {
    declaredMaximumBytes,
    emit(record: TrapRecord) {
      if (sent) return;
      sent = true;
      transport = new NativeBroadcastChannel("bunwasm.local.firstNativeTrapAllocation.v1");
      transport.postMessage(record);
    },
  },
});
