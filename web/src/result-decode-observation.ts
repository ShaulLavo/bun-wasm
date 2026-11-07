// Internal local diagnostic. Install the callback in the engine worker before its first call.
const hook = Symbol.for("bunwasm.internal.resultDecodeObservation");

export type DecodeOperation = "region" | "tag" | "u32" | "scalar" | "raw-range" | "copy" | "text" | "array" | "object" | "trailing";
export interface DecodeFailureRecord {
  kind: "result-decode-failure";
  nativeIndex: number | null;
  nativeStatus: number | null;
  backingByteLength: number;
  resultPointer: number;
  encodedLength: number;
  logicalEnd: number;
  operation: DecodeOperation;
  position: number;
  tag: number | null;
  header: number | null;
  requestedStart: number | null;
  requestedEnd: number | null;
  sliceStart: number | null;
  sliceEnd: number | null;
}

type DecodeState = Pick<DecodeFailureRecord, "operation" | "position" | "tag" | "header" | "requestedStart" | "requestedEnd" | "sliceStart" | "sliceEnd">;

interface ObservationState extends DecodeState {
  at(operation: DecodeOperation, position: number): void;
  reset(position: number): void;
  report(nativeIndex: number | null, nativeStatus: number | null, memory: WebAssembly.Memory, resultPointer: number, encodedLength: number): void;
}

export type DecodeObservationEvent = DecodeFailureRecord | { kind: "result-decode-observer-armed" };
type Listener = (record: DecodeObservationEvent) => void;

export function createResultDecodeObservation() {
  let listener: unknown;
  try { listener = Object.getOwnPropertyDescriptor(globalThis, hook)?.value; }
  catch { return; }
  if (typeof listener !== "function") return;
  const send: Listener = record => { try { listener(record); } catch { /* Reporting must not replace the decoder exception. */ } };
  let failed = false;
  const state: ObservationState = {
    operation: "region",
    position: 0,
    tag: null,
    header: null,
    requestedStart: null,
    requestedEnd: null,
    sliceStart: null,
    sliceEnd: null,
    at(operation: DecodeOperation, position: number) {
      state.operation = operation;
      state.position = position;
      state.requestedStart = state.requestedEnd = state.sliceStart = state.sliceEnd = null;
    },
    reset(position) {
      state.at("region", position);
      state.tag = state.header = null;
    },
    report(nativeIndex: number | null, nativeStatus: number | null, memory: WebAssembly.Memory, resultPointer: number, encodedLength: number) {
      if (failed) return;
      failed = true;
      try {
        send({ kind: "result-decode-failure", nativeIndex, nativeStatus, backingByteLength: memory.buffer.byteLength, resultPointer, encodedLength,
        logicalEnd: resultPointer + encodedLength, operation: state.operation, position: state.position,
        tag: state.tag, header: state.header, requestedStart: state.requestedStart, requestedEnd: state.requestedEnd,
          sliceStart: state.sliceStart, sliceEnd: state.sliceEnd });
      } catch { /* Even constructing the diagnostic record is best effort. */ }
    },
  };
  send({ kind: "result-decode-observer-armed" });
  return state;
}
