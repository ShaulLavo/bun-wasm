const emit = console.info.bind(console);
const NativeBroadcastChannel = globalThis.BroadcastChannel;
let transport: BroadcastChannel | undefined;
Object.defineProperty(globalThis, Symbol.for("bunwasm.internal.resultDecodeObservation"), {
  configurable: true,
  value(record: { kind: string }) {
    emit("RESTORE_DECODE " + JSON.stringify(record));
    if (record.kind !== "result-decode-failure") return;
    transport ??= new NativeBroadcastChannel("bunwasm.local.resultDecodeObservation");
    transport.postMessage(record);
  },
});
