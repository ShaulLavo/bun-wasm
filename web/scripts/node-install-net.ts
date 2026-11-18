// Rust CLI commands run synchronously before the host JS engine starts. Keep
// their fetches on a worker so WASI poll can wait without blocking Node I/O.
import { memoryViews } from "waffle/core/memory-views";
import { MessageChannel, MessagePort, Worker, receiveMessageOnPort, workerData } from "node:worker_threads";
import type { NodeWasiImports } from "./node-process.ts";
import { packageFetch } from "../src/net/package-fetch.ts";

const AGAIN = -2;
const ERROR = -1;
const PACKET_LIMIT = 64 * 1024;
const DOWNLOAD_LIMIT = 256 * 1024 * 1024;
const HOST_CALL_FD = 0x7fffb0b0;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

type FetchMeta = {
  url: string;
  method: string;
  headers: [string, string][];
  redirect: RequestRedirect;
  credentialPolicy: "package" | "default";
};
type RequestMessage = { kind: "request"; id: number; meta: FetchMeta; body: Uint8Array };
type CloseMessage = { kind: "close"; id: number };
type AcknowledgeMessage = { kind: "ack"; id: number };
type FetchHead = {
  status: number;
  statusText: string;
  url: string;
  redirected: boolean;
  headers: [string, string][];
};
type FetchError = { name: string; message: string };
type HeadPacket = { kind: "head"; id: number; head: FetchHead };
type ChunkPacket = { kind: "chunk"; id: number; body: Uint8Array };
type EndPacket = { kind: "end"; id: number };
type ErrorPacket = { kind: "error"; id: number; error: FetchError };
type WorkerPacket = HeadPacket | ChunkPacket | EndPacket | ErrorPacket;

type InstallWorkerData = { installFetch: true; port: MessagePort; wake: Int32Array };
type WorkerHandle = {
  head?: FetchHead;
  body?: Uint8Array;
  offset: number;
  ended?: boolean;
  error?: FetchError;
};

type FetcherState = {
  handles: Map<number, WorkerHandle>;
  memory?: WebAssembly.Memory;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isHeaders(value: unknown): value is [string, string][] {
  if (!Array.isArray(value)) return false;
  return value.every(entry => Array.isArray(entry) && entry.length === 2 && typeof entry[0] === "string" && typeof entry[1] === "string");
}

function isFetchMeta(value: unknown): value is FetchMeta {
  if (!isRecord(value)) return false;
  return typeof value.url === "string" && typeof value.method === "string" && isHeaders(value.headers)
    && (value.redirect === "follow" || value.redirect === "error" || value.redirect === "manual")
    && (value.credentialPolicy === "package" || value.credentialPolicy === "default");
}

function isRequestMessage(value: unknown): value is RequestMessage {
  if (!isRecord(value)) return false;
  return value.kind === "request" && typeof value.id === "number" && isFetchMeta(value.meta) && value.body instanceof Uint8Array;
}

function isCloseMessage(value: unknown): value is CloseMessage {
  return isRecord(value) && value.kind === "close" && typeof value.id === "number";
}

function isAcknowledgeMessage(value: unknown): value is AcknowledgeMessage {
  return isRecord(value) && value.kind === "ack" && typeof value.id === "number";
}

function isInstallWorkerData(value: unknown): value is InstallWorkerData {
  return isRecord(value) && value.installFetch === true && value.port instanceof MessagePort && value.wake instanceof Int32Array;
}

function isHeadPacket(value: unknown): value is HeadPacket {
  return isRecord(value) && value.kind === "head" && typeof value.id === "number" && isRecord(value.head);
}

function isChunkPacket(value: unknown): value is ChunkPacket {
  return isRecord(value) && value.kind === "chunk" && typeof value.id === "number" && value.body instanceof Uint8Array;
}

function isEndPacket(value: unknown): value is EndPacket {
  return isRecord(value) && value.kind === "end" && typeof value.id === "number";
}

function isErrorPacket(value: unknown): value is ErrorPacket {
  return isRecord(value) && value.kind === "error" && typeof value.id === "number" && isRecord(value.error)
    && typeof value.error.name === "string" && typeof value.error.message === "string";
}

export function checkedDownloadSize(received: number, added: number): number {
  const size = received + added;
  if (!Number.isSafeInteger(size) || size > DOWNLOAD_LIMIT) throw new Error("Download exceeds 256 MiB limit");
  return size;
}

function headFromResponse(response: Response): FetchHead {
  const headers: [string, string][] = [];
  response.headers.forEach((value, name) => headers.push([name, value]));
  return { status: response.status, statusText: response.statusText, url: response.url, redirected: response.redirected, headers };
}

function notify(wake: Int32Array): void {
  Atomics.add(wake, 0, 1);
  Atomics.notify(wake, 0);
}

function newFetcherState(): FetcherState {
  return { handles: new Map() };
}

function getMemory(state: FetcherState, getInstance: () => WebAssembly.Instance): WebAssembly.Memory {
  const current = getInstance().exports.memory;
  if (!(current instanceof WebAssembly.Memory)) throw new Error("Missing guest memory");
  return state.memory ??= current;
}

function serve({ port, wake }: InstallWorkerData): void {
  process.stderr.write("worker-start\n");
  const requests = new Map<number, AbortController>();
  const acknowledgements = new Map<number, () => void>();
  const closed = new Set<number>();

  function send(packet: WorkerPacket, transfer: ArrayBuffer[] = []): boolean {
    if (closed.has(packet.id)) return false;
    process.stderr.write(`worker-send:${packet.kind}:${packet.id}\\n`);
    port.postMessage(packet, transfer);
    notify(wake);
    return true;
  }

  function waitForAcknowledgement(id: number): Promise<void> {
    return new Promise(resolve => acknowledgements.set(id, resolve));
  }

  function acknowledge(id: number): void {
    const resolve = acknowledgements.get(id);
    if (!resolve) return;
    acknowledgements.delete(id);
    resolve();
  }

  function closeRequest(id: number): void {
    closed.add(id);
    requests.get(id)?.abort();
    requests.delete(id);
    acknowledge(id);
  }

  async function sendChunk(id: number, source: Uint8Array, start: number, length: number): Promise<boolean> {
    const body = new Uint8Array(length);
    body.set(source.subarray(start, start + length));
    const acknowledgement = waitForAcknowledgement(id);
    if (!send({ kind: "chunk", id, body }, [body.buffer])) {
      acknowledgements.delete(id);
      return false;
    }
    await acknowledgement;
    return !closed.has(id);
  }

  async function fetchRequest(message: RequestMessage): Promise<void> {
    process.stderr.write(`worker-fetch:${message.id}\\n`);
    const controller = new AbortController();
    requests.set(message.id, controller);
    try {
      const fetcher = message.meta.credentialPolicy === "package" ? packageFetch : fetch;
      const response = await fetcher(message.meta.url, {
        method: message.meta.method, headers: message.meta.headers, redirect: message.meta.redirect,
        signal: controller.signal, body: message.body.length ? message.body : undefined,
      });
      process.stderr.write(`worker-response:${response.status}\\n`);
      if (!send({ kind: "head", id: message.id, head: headFromResponse(response) })) return;
      let size = 0;
      for await (const bytes of response.body ?? []) {
        size = checkedDownloadSize(size, bytes.length);
        for (let offset = 0; offset < bytes.length; offset += PACKET_LIMIT) {
          const length = Math.min(PACKET_LIMIT, bytes.length - offset);
          if (!await sendChunk(message.id, bytes, offset, length)) return;
        }
      }
      send({ kind: "end", id: message.id });
    } catch (error) {
      process.stderr.write(`worker-catch:${error instanceof Error ? error.message : String(error)}\\n`);
      if (closed.has(message.id)) return;
      const cause = error instanceof Error ? error : new Error(String(error));
      send({ kind: "error", id: message.id, error: { name: "TypeError", message: cause.message } });
    } finally {
      requests.delete(message.id);
      acknowledge(message.id);
      closed.delete(message.id);
    }
  }

  port.on("message", (message: unknown) => {
    process.stderr.write(`worker-message:${JSON.stringify(message)}\n`);
    if (isAcknowledgeMessage(message)) {
      acknowledge(message.id);
      return;
    }
    if (isCloseMessage(message)) {
      closeRequest(message.id);
      return;
    }
    if (isRequestMessage(message)) void fetchRequest(message);
  });
}

if (isInstallWorkerData(workerData)) serve(workerData);

/** Installs only the synchronous fetch slots; the JS engine keeps node-net.mjs. */
export function installCliFetch(imports: NodeWasiImports, getInstance: () => WebAssembly.Instance, wake = new Int32Array(new SharedArrayBuffer(4))) {
  const { port1, port2 } = new MessageChannel();
  const state = newFetcherState();
  let worker: Worker | undefined;
  let next = 1;
  const views = () => memoryViews(getMemory(state, getInstance));
  const bytes = (ptr: number, length: number) => views().range(ptr, length);

  function drain(): boolean {
    let changed = false;
    for (let received; (received = receiveMessageOnPort(port1));) {
      const packet: unknown = received.message;
      if (!isRecord(packet) || typeof packet.id !== "number") continue;
      const handle = state.handles.get(packet.id);
      if (!handle) continue;
      changed = true;
      if (isHeadPacket(packet)) handle.head = packet.head;
      if (isChunkPacket(packet)) { handle.body = packet.body; handle.offset = 0; }
      if (isEndPacket(packet)) handle.ended = true;
      if (isErrorPacket(packet)) handle.error = packet.error;
    }
    return changed;
  }

  function start(meta: FetchMeta, body: Uint8Array): number {
    if (!worker) {
      process.stderr.write("worker-create\n");
      worker = new Worker(new URL(import.meta.url), { workerData: { installFetch: true, port: port2, wake }, transferList: [port2] });
      process.stderr.write("worker-created\n");
      worker.on("error", error => {
        process.stderr.write(`worker-error:${error instanceof Error ? error.message : String(error)}\n`);
        const cause = error instanceof Error ? error : new Error(String(error));
        for (const handle of state.handles.values()) handle.error = { name: "TypeError", message: cause.message };
        notify(wake);
      });
      worker.on("online", () => process.stderr.write("worker-online\n"));
    }
    const id = next++;
    if (process.env.BUN_WASM_TRACE || process.env.WASI_TRACE) process.stderr.write(`[bun_wasm] fetch(${body.length} body bytes) -> ${id}\n`);
    state.handles.set(id, { offset: 0 });
    const message: RequestMessage = { kind: "request", id, meta, body };
    port1.postMessage(message);
    return id;
  }

  function textResult(value: FetchHead | FetchError | undefined, ptr: number, cap: number): number {
    if (value === undefined) return AGAIN;
    const data = encoder.encode(JSON.stringify(value));
    if (data.length <= cap) bytes(ptr, data.length).set(data);
    return data.length;
  }

  function readBody(handle: WorkerHandle, ptr: number, cap: number, id: number): number {
    if (!handle.body) return handle.error ? ERROR : handle.ended ? 0 : AGAIN;
    const piece = handle.body.subarray(handle.offset, handle.offset + cap);
    bytes(ptr, piece.length).set(piece);
    handle.offset += piece.length;
    if (handle.offset >= handle.body.length) {
      handle.body = undefined;
      handle.offset = 0;
      port1.postMessage({ kind: "ack", id } satisfies AcknowledgeMessage);
    }
    return piece.length;
  }

  function call(slot: number, a: number, b: number, c: number, d: number): number {
    if (slot === 0) {
      if (drain()) return 1;
      const version = Atomics.load(wake, 0);
      if (drain()) return 1;
      Atomics.wait(wake, 0, version, a < 0 ? undefined : a);
      return drain() ? 1 : 0;
    }
    if (slot === 1) return start(JSON.parse(decoder.decode(bytes(a, b))), bytes(c, d).slice());
    drain();
    const handle = state.handles.get(a);
    if (!handle) return -3;
    if (slot === 10) return textResult(handle.error, b, c);
    if (slot === 5) {
      state.handles.delete(a);
      port1.postMessage({ kind: "close", id: a } satisfies CloseMessage);
      return 0;
    }
    if (slot === 2) return textResult(handle.head, b, c);
    if (slot === 3) return readBody(handle, b, c, a);
    if (handle.error) return ERROR;
    return AGAIN;
  }

  const original = imports.wasi_snapshot_preview1.sock_send!;
  imports.wasi_snapshot_preview1.sock_send = (fd, packet, _count, _flags, result) => {
    if (fd !== HOST_CALL_FD) return original(fd!, packet!, _count!, _flags!, result!);
    const view = views().view();
    const slot = view.getInt32(packet!, true);
    if (![0, 1, 2, 3, 5, 10].includes(slot)) return original(fd!, packet!, _count!, _flags!, result!);
    const value = call(slot, view.getInt32(packet! + 4, true), view.getInt32(packet! + 8, true), view.getInt32(packet! + 12, true), view.getInt32(packet! + 16, true));
    views().view().setInt32(result!, value, true);
    return 0;
  };

  return {
    call,
    install() {
      const pointer = getInstance().exports.bun_wasm_host_slots;
      if (typeof pointer !== "function") throw new Error("Missing host slots export");
      const view = views().view();
      for (const slot of [0, 1, 2, 3, 5, 10]) view.setUint32(pointer() + 8 + slot * 4, 0xffffffff, true);
    },
    dispose() {
      for (const id of state.handles.keys()) port1.postMessage({ kind: "close", id } satisfies CloseMessage);
      state.handles.clear();
      port1.close();
      if (!worker) port2.close();
      void worker?.terminate();
    },
  };
}
