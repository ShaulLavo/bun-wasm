import type { GrowthTrap } from "./allocation-growth.local.ts";
const NativeBroadcastChannel = globalThis.BroadcastChannel;
let transport: BroadcastChannel | undefined;
let sent = false;
Object.defineProperty(globalThis, Symbol.for("bunwasm.local.allocationGrowth"), {
  configurable: true,
  value: { emit(record: GrowthTrap) {
    if (sent) return;
    sent = true;
    transport = new NativeBroadcastChannel("bunwasm.local.allocationGrowth.v1");
    transport.postMessage(record);
  } },
});
