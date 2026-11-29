// Rust CLI commands run synchronously before the host JS engine starts. Keep
// their fetches on a worker so WASI poll can wait without blocking Node I/O.
import { memoryViews } from "waffle/core/memory-views";
import * as net from "node:net";
import { MessageChannel, MessagePort, Worker, receiveMessageOnPort, workerData } from "node:worker_threads";
import type { NodeWasiImports } from "./node-process.ts";
import { packageFetch } from "../src/net/package-fetch.ts";

const AGAIN = -2, ERROR = -1, PACKET_LIMIT = 64 * 1024, DOWNLOAD_LIMIT = 256 * 1024 * 1024;
const HOST_CALL_FD = 0x7fffb0b0;
const SLOTS = [0, 1, 2, 3, 5, 6, 7, 9, 10, 11];
const encoder = new TextEncoder(), decoder = new TextDecoder();

type FetchMeta = {
  url: string;
  method: string;
  headers: [string, string][];
  redirect: RequestRedirect;
  credentialPolicy?: "package";
};
type RequestMessage = { kind: "request"; id: number; meta: FetchMeta; body: Uint8Array<ArrayBuffer> };
type TcpMessage = { kind: "listen" | "connect"; id: number; host: string; port: number };
type ControlMessage = { kind: "ack" | "close"; id: number };
type WorkerMessage = RequestMessage | TcpMessage | ControlMessage;
type FetchHead = { status: number; statusText: string; url: string; redirected: boolean; headers: [string, string][] };
type PeerAddr = { address: string; port: number; family: string };
type FetchError = { name: string; message: string };
type FetchPacket =
  | { kind: "head"; id: number; head: FetchHead }
  | { kind: "chunk"; id: number; body: Uint8Array<ArrayBuffer> }
  | { kind: "end"; id: number }
  | { kind: "listening"; id: number; port: number }
  | { kind: "connected"; id: number; peer: PeerAddr }
  | { kind: "error"; id: number; error: FetchError };
type WorkerPacket = FetchPacket | { kind: "fatal"; error: FetchError };
type InstallWorkerData = { installFetch: true; port: MessagePort; wake: Int32Array };
type PendingRequest = { controller: AbortController; acknowledge?: () => void };
type Completion = { kind: "pending" | "end" } | { kind: "error"; error: FetchError };
type Handle = { head?: FetchHead; packet?: { body: Uint8Array; offset: number }; port?: number; peer?: PeerAddr; completion: Completion };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isHeaders(value: unknown): value is [string, string][] {
  return Array.isArray(value) && value.every(entry => Array.isArray(entry) && entry.length === 2
    && typeof entry[0] === "string" && typeof entry[1] === "string");
}

function isFetchMeta(value: unknown): value is FetchMeta {
  return isRecord(value) && typeof value.url === "string" && typeof value.method === "string" && isHeaders(value.headers)
    && (value.redirect === "follow" || value.redirect === "error" || value.redirect === "manual")
    && (value.credentialPolicy === undefined || value.credentialPolicy === "package");
}

function isBody(value: unknown): value is Uint8Array<ArrayBuffer> {
  return value instanceof Uint8Array && value.buffer instanceof ArrayBuffer;
}

function isWorkerMessage(value: unknown): value is WorkerMessage {
  if (!isRecord(value) || typeof value.id !== "number") return false;
  if (value.kind === "ack" || value.kind === "close") return true;
  if (value.kind === "listen" || value.kind === "connect") return typeof value.host === "string" && typeof value.port === "number";
  return value.kind === "request" && isFetchMeta(value.meta) && isBody(value.body);
}

function isPeerAddr(value: unknown): value is PeerAddr {
  return isRecord(value) && typeof value.address === "string" && typeof value.port === "number" && typeof value.family === "string";
}

function isFetchHead(value: unknown): value is FetchHead {
  return isRecord(value) && typeof value.status === "number" && typeof value.statusText === "string"
    && typeof value.url === "string" && typeof value.redirected === "boolean" && isHeaders(value.headers);
}

function isFetchError(value: unknown): value is FetchError {
  return isRecord(value) && typeof value.name === "string" && typeof value.message === "string";
}

function isWorkerPacket(value: unknown): value is WorkerPacket {
  if (!isRecord(value)) return false;
  if (value.kind === "fatal") return isFetchError(value.error);
  if (typeof value.id !== "number") return false;
  if (value.kind === "head") return isFetchHead(value.head);
  if (value.kind === "chunk") return isBody(value.body) && value.body.length > 0 && value.body.buffer.byteLength <= PACKET_LIMIT;
  if (value.kind === "end") return true;
  if (value.kind === "listening") return typeof value.port === "number";
  if (value.kind === "connected") return isPeerAddr(value.peer);
  return value.kind === "error" && isFetchError(value.error);
}

function isInstallWorkerData(value: unknown): value is InstallWorkerData {
  return isRecord(value) && value.installFetch === true && value.port instanceof MessagePort
    && value.wake instanceof Int32Array && value.wake.length > 0 && value.wake.buffer instanceof SharedArrayBuffer;
}

export function checkedDownloadSize(received: number, added: number): number {
  const size = received + added;
  if (size > DOWNLOAD_LIMIT) throw new Error("Download exceeds 256 MiB limit");
  return size;
}

function notify(wake: Int32Array): void {
  Atomics.add(wake, 0, 1);
  Atomics.notify(wake, 0);
}

function acknowledge(request: PendingRequest): void {
  const resolve = request.acknowledge;
  request.acknowledge = undefined;
  resolve?.();
}

async function pumpBody(response: Response, request: PendingRequest, send: (packet: Uint8Array<ArrayBuffer>) => void): Promise<void> {
  let size = 0;
  for await (const source of response.body ?? []) {
    size = checkedDownloadSize(size, source.length);
    await splitChunk(source, request, send);
  }
}

async function splitChunk(source: Uint8Array, request: PendingRequest, send: (packet: Uint8Array<ArrayBuffer>) => void): Promise<void> {
  for (let offset = 0; offset < source.length; offset += PACKET_LIMIT) {
    request.controller.signal.throwIfAborted();
    const body = new Uint8Array(Math.min(PACKET_LIMIT, source.length - offset));
    body.set(source.subarray(offset, offset + body.length));
    const consumed = new Promise<void>(resolve => { request.acknowledge = resolve; });
    send(body);
    await consumed;
    request.controller.signal.throwIfAborted();
  }
}

function serve({ port, wake }: InstallWorkerData): void {
  const requests = new Map<number, PendingRequest>();
  const listeners = new Map<number, net.Server>();
  const sockets = new Map<number, net.Socket>();
  function send(packet: FetchPacket, transfer: ArrayBuffer[] = []): void {
    port.postMessage(packet, transfer);
    notify(wake);
  }
  function listenTcp(message: TcpMessage): void {
    const server = net.createServer(socket => socket.end());
    server.unref();
    listeners.set(message.id, server);
    server.once("error", error => {
      listeners.delete(message.id);
      send({ kind: "error", id: message.id, error: { name: "Error", message: error.message } });
    });
    server.listen(message.port, message.host, () => {
      const address = server.address();
      const boundPort = typeof address === "object" && address ? address.port : 0;
      send({ kind: "listening", id: message.id, port: boundPort });
    });
  }
  function connectTcp(message: TcpMessage): void {
    const socket = net.connect({ host: message.host, port: message.port });
    socket.unref();
    sockets.set(message.id, socket);
    let connected = false;
    socket.once("connect", () => {
      connected = true;
      send({
        kind: "connected",
        id: message.id,
        peer: {
          address: socket.remoteAddress ?? message.host,
          port: socket.remotePort ?? message.port,
          family: socket.remoteFamily ?? "IPv4",
        },
      });
    });
    socket.once("error", error => {
      sockets.delete(message.id);
      if (connected) return;
      send({ kind: "error", id: message.id, error: { name: "Error", message: error.message } });
    });
  }
  function closeHandle(id: number): void {
    const listener = listeners.get(id);
    if (listener) { listeners.delete(id); listener.close(); }
    const socket = sockets.get(id);
    if (socket) { sockets.delete(id); socket.destroy(); }
    const request = requests.get(id);
    if (!request) return;
    requests.delete(id);
    request.controller.abort();
    acknowledge(request);
  }
  async function fetchRequest(message: RequestMessage): Promise<void> {
    const request: PendingRequest = { controller: new AbortController() };
    requests.set(message.id, request);
    try {
      const fetcher = message.meta.credentialPolicy === "package" ? packageFetch : fetch;
      const response = await fetcher(message.meta.url, {
        method: message.meta.method, headers: message.meta.headers, redirect: message.meta.redirect,
        signal: request.controller.signal, body: message.body.length ? message.body : undefined,
      });
      send({ kind: "head", id: message.id, head: { status: response.status, statusText: response.statusText,
        url: response.url, redirected: response.redirected, headers: Array.from(response.headers) } });
      await pumpBody(response, request, body => send({ kind: "chunk", id: message.id, body }, [body.buffer]));
      send({ kind: "end", id: message.id });
    } catch (error) {
      if (request.controller.signal.aborted) return;
      send({ kind: "error", id: message.id, error: { name: "TypeError", message: error instanceof Error ? error.message : String(error) } });
    } finally {
      requests.delete(message.id);
      acknowledge(request);
    }
  }
  port.on("message", (message: unknown) => {
    if (!isWorkerMessage(message)) return;
    if (message.kind === "request") { void fetchRequest(message); return; }
    if (message.kind === "listen") { listenTcp(message); return; }
    if (message.kind === "connect") { connectTcp(message); return; }
    if (message.kind === "close") { closeHandle(message.id); return; }
    const request = requests.get(message.id);
    if (request) acknowledge(request);
  });
}

if (isInstallWorkerData(workerData)) serve(workerData);

// This typed bootstrap is serialized after type stripping. Its observers must be
// installed before importing the fetch worker, while the consumer cannot yield.
async function bootstrapWorker(entry: string): Promise<void> {
  const { workerData: value, MessagePort } = await import("node:worker_threads");
  const data: unknown = value;
  if (!data || typeof data !== "object" || !("port" in data) || !(data.port instanceof MessagePort)) throw new TypeError("Invalid CLI fetch worker port");
  if (!("wake" in data) || !(data.wake instanceof Int32Array) || data.wake.length === 0
    || !(data.wake.buffer instanceof SharedArrayBuffer)) throw new TypeError("Invalid CLI fetch worker wake");
  const port = data.port, wake = data.wake;
  let reported = false;
  const reportFailure = (error: unknown): void => {
    if (reported) return;
    reported = true;
    port.postMessage({ kind: "fatal", error: { name: "TypeError", message: error instanceof Error ? error.message : String(error) } } satisfies WorkerPacket);
    Atomics.add(wake, 0, 1);
    Atomics.notify(wake, 0);
  };
  process.once("uncaughtExceptionMonitor", reportFailure);
  process.once("exit", code => reportFailure(new Error(`CLI fetch worker exited (${code})`)));
  try {
    await import(entry);
  } catch (error) {
    reportFailure(error);
    port.close();
    process.exitCode = 1;
  }
}

function applyFetchPacket(handle: Handle, packet: FetchPacket): void {
  switch (packet.kind) {
    case "head": handle.head = packet.head; break;
    case "chunk": handle.packet = { body: packet.body, offset: 0 }; break;
    case "end": handle.completion = { kind: "end" }; break;
    case "listening": handle.port = packet.port; break;
    case "connected": handle.peer = packet.peer; break;
    case "error": handle.completion = { kind: "error", error: packet.error }; break;
  }
}

/** Installs only the synchronous fetch slots; the JS engine keeps node-net.mjs. */
export function installCliFetch(imports: NodeWasiImports, getInstance: () => WebAssembly.Instance, wake: Int32Array = new Int32Array(new SharedArrayBuffer(4))) {
  const { port1, port2 } = new MessageChannel();
  const handles = new Map<number, Handle>();
  let worker: Worker | undefined, failure: FetchError | undefined, memory: ReturnType<typeof memoryViews> | undefined;
  let next = 1, disposed = false;
  const views = () => {
    if (memory) return memory;
    const exported = getInstance().exports.memory;
    if (!(exported instanceof WebAssembly.Memory)) throw new Error("Missing guest memory");
    return memory = memoryViews(exported);
  };
  const bytes = (ptr: number, length: number) => views().range(ptr, length);
  function recordFailure(error: FetchError): void {
    if (disposed) return;
    failure ??= error;
    for (const handle of handles.values()) {
      if (handle.completion.kind === "pending") handle.completion = { kind: "error", error: failure };
    }
  }
  function applyPacket(packet: WorkerPacket): boolean {
    if (packet.kind === "fatal") {
      recordFailure(packet.error);
      return true;
    }
    const handle = handles.get(packet.id);
    if (!handle) return false;
    applyFetchPacket(handle, packet);
    return true;
  }
  function drain(): boolean {
    let changed = false;
    for (let received; (received = receiveMessageOnPort(port1));) {
      const packet: unknown = received.message;
      if (isWorkerPacket(packet)) changed = applyPacket(packet) || changed;
    }
    return changed;
  }
  function fail(error: Error): void {
    if (disposed) return;
    drain();
    recordFailure({ name: "TypeError", message: error.message });
    notify(wake);
  }
  function ensureWorker(): void {
    if (worker) return;
    const code = `(${bootstrapWorker.toString()})(${JSON.stringify(import.meta.url)})`;
    worker = new Worker(code, { eval: true, workerData: { installFetch: true, port: port2, wake }, transferList: [port2] });
    worker.on("error", fail);
    worker.on("exit", code => fail(new Error(`CLI fetch worker exited (${code})`)));
  }
  function start(meta: unknown, body: Uint8Array<ArrayBuffer>): number {
    if (disposed) return ERROR;
    if (!isFetchMeta(meta)) throw new TypeError("Invalid CLI fetch metadata");
    ensureWorker();
    const id = next++;
    if (process.env.BUN_WASM_TRACE || process.env.WASI_TRACE) process.stderr.write(`[bun_wasm] fetch(${body.length} body bytes) -> ${id}\n`);
    handles.set(id, { completion: failure ? { kind: "error", error: failure } : { kind: "pending" } });
    if (!failure) port1.postMessage({ kind: "request", id, meta, body } satisfies RequestMessage);
    return id;
  }
  function startListen(host: string, port: number): number {
    if (disposed || failure) return ERROR;
    ensureWorker();
    const id = next++;
    const handle: Handle = { completion: { kind: "pending" } };
    handles.set(id, handle);
    port1.postMessage({ kind: "listen", id, host, port } satisfies TcpMessage);
    const deadline = Date.now() + 2000;
    while (handle.port === undefined && handle.completion.kind === "pending" && Date.now() < deadline) {
      if (drain()) continue;
      const version = Atomics.load(wake, 0);
      if (drain()) continue;
      Atomics.wait(wake, 0, version, 25);
    }
    drain();
    if (handle.port !== undefined) return id;
    handles.delete(id);
    port1.postMessage({ kind: "close", id } satisfies ControlMessage);
    return ERROR;
  }
  function startConnect(host: string, port: number): number {
    if (disposed) return ERROR;
    ensureWorker();
    const id = next++;
    handles.set(id, { completion: failure ? { kind: "error", error: failure } : { kind: "pending" } });
    if (!failure) port1.postMessage({ kind: "connect", id, host, port } satisfies TcpMessage);
    return id;
  }
  function textResult(value: FetchHead | FetchError | PeerAddr | undefined, ptr: number, cap: number): number {
    if (value === undefined) return AGAIN;
    const data = encoder.encode(JSON.stringify(value));
    if (data.length <= cap) bytes(ptr, data.length).set(data);
    return data.length;
  }
  function readBody(handle: Handle, ptr: number, cap: number, id: number): number {
    const packet = handle.packet;
    if (!packet) return handle.completion.kind === "error" ? ERROR : handle.completion.kind === "end" ? 0 : AGAIN;
    const piece = packet.body.subarray(packet.offset, packet.offset + cap);
    bytes(ptr, piece.length).set(piece);
    packet.offset += piece.length;
    if (packet.offset === packet.body.length) {
      handle.packet = undefined;
      port1.postMessage({ kind: "ack", id } satisfies ControlMessage);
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
    if (slot === 6) return startListen(decoder.decode(bytes(a, b)), c);
    if (slot === 9) return startConnect(decoder.decode(bytes(a, b)), c);
    drain();
    const handle = handles.get(a);
    if (!handle) return -3;
    const error = handle.completion.kind === "error" ? handle.completion.error : undefined;
    if (slot === 10) return textResult(error, b, c);
    if (slot === 5) { handles.delete(a); port1.postMessage({ kind: "close", id: a } satisfies ControlMessage); return 0; }
    if (slot === 7) return handle.port ?? AGAIN;
    if (slot === 11) {
      if (handle.peer) return textResult(handle.peer, b, c);
      return error ? ERROR : AGAIN;
    }
    if (slot === 2) return handle.head ? textResult(handle.head, b, c) : error ? ERROR : AGAIN;
    if (slot === 3) return readBody(handle, b, c, a);
    return error ? ERROR : AGAIN;
  }
  const original = imports.wasi_snapshot_preview1.sock_send!;
  imports.wasi_snapshot_preview1.sock_send = (fd, packet, count, flags, result) => {
    if (fd !== HOST_CALL_FD) return original(fd!, packet!, count!, flags!, result!);
    const view = views().view();
    const slot = view.getInt32(packet!, true);
    if (!SLOTS.includes(slot)) return original(fd!, packet!, count!, flags!, result!);
    const value = call(slot, view.getInt32(packet! + 4, true), view.getInt32(packet! + 8, true),
      view.getInt32(packet! + 12, true), view.getInt32(packet! + 16, true));
    views().view().setInt32(result!, value, true);
    return 0;
  };
  return {
    call,
    install() {
      const pointer = getInstance().exports.bun_wasm_host_slots;
      if (typeof pointer !== "function") throw new Error("Missing host slots export");
      const address = pointer();
      const view = views().view();
      for (const slot of SLOTS) view.setUint32(address + 8 + slot * 4, 0xffffffff, true);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const id of handles.keys()) port1.postMessage({ kind: "close", id } satisfies ControlMessage);
      handles.clear();
      port1.close();
      if (!worker) port2.close();
      void worker?.terminate();
    },
  };
}
