import { expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { runInNewContext } from "node:vm";
import { websocketSource } from "./websocket-source.ts";

type Handler = (socket: object, value: unknown) => void;
interface Handlers { message?: Handler; error?: Handler }
interface Socket extends EventTarget { _fail(error: unknown): void; readyState: number }
interface Api {
  serverSocket(connection: Connection, handlers: () => Handlers, options: object, remove: () => void, publish: () => number): { activate(bytes: Uint8Array): void };
  clientClass(connection: typeof Connection): new(url: string) => Socket;
}

class Connection {
  closed = false;
  bufferedAmount = 0;
  onData: ((bytes: Uint8Array) => void) | null = null;
  onEnd: (() => void) | null = null;
  onError: ((error: Error) => void) | null = null;
  onClose: (() => void) | null = null;
  onDrain: (() => void) | null = null;
  trace: unknown[] = [];
  peer() { return { address: "127.0.0.1" }; }
  write(bytes: Uint8Array) { this.trace.push(["write", Array.from(bytes)]); }
  end() { this.trace.push("end"); }
  destroy() { this.trace.push("destroy"); }
  startReading() {}
}

class FixtureErrorEvent extends Event {
  readonly error: unknown;
  readonly message: unknown;
  constructor(type: string, init: { error?: unknown; message?: unknown }) {
    super(type);
    this.error = init.error;
    this.message = init.message || "";
  }
}

function api() {
  const factory: (internal: object) => Api = runInNewContext(websocketSource(), {
    TextEncoder, TextDecoder, EventTarget, Event, URL, Headers, crypto,
    ErrorEvent: FixtureErrorEvent, CloseEvent: Event, MessageEvent,
    setTimeout() { return 0; }, clearTimeout() {},
  });
  return factory({ require: () => ({ Buffer }), concatBytes: (parts: Uint8Array[]) => Buffer.concat(parts), native: { hostConnect: () => -1 } });
}

function capture(callback: () => void) {
  try { callback(); return { threw: false, value: undefined }; }
  catch (value) { return { threw: true, value }; }
}

function feed(error: unknown) {
  const connection = new Connection();
  const server = api().serverSocket(connection, () => ({ message() { throw error; } }), {}, () => {}, () => 0);
  server.activate(new Uint8Array());
  const outcome = capture(() => connection.onData?.(new Uint8Array([0x81, 0x81, 1, 2, 3, 4, 0x60])));
  return { ...outcome, trace: connection.trace };
}

function fail(error: unknown) {
  const Socket = api().clientClass(Connection);
  const socket = new Socket("ws://127.0.0.1/");
  const trace: unknown[] = [];
  socket.addEventListener("error", event => trace.push(event));
  socket.addEventListener("close", event => trace.push(event));
  return { ...capture(() => socket._fail(error)), trace, state: socket.readyState };
}

for (const value of [undefined, null, "thrown", 17, false, 23n, Symbol("thrown")]) {
  test(`feed propagates non-object throw ${String(value)} unchanged`, () => {
    const result = feed(value);
    expect(result.threw).toBe(true);
    expect(result.value).toBe(value);
    expect(result.trace).toEqual([]);
  });
  test(`client failure propagates non-object throw ${String(value)} after closing state`, () => {
    const result = fail(value);
    expect(result.threw).toBe(true);
    expect(result.value).toBe(value);
    expect(result.trace).toEqual([]);
    expect(result.state).toBe(3);
  });
}

test("object and function code getters retain receiver and one read before close write/end", () => {
  for (const error of [{}, function thrown() {}]) {
    const trace: unknown[] = [];
    Object.defineProperty(error, "code", { get() { trace.push(this); return 1008; } });
    const result = feed(error);
    expect(trace).toEqual([error]);
    expect(result.threw).toBe(false);
    expect(result.trace).toEqual([["write", [0x88, 2, 3, 0xf0]], "end"]);
  }
});

test("a throwing code getter propagates its own sentinel without closing", () => {
  const sentinel = {};
  const result = feed({ get code() { throw sentinel; } });
  expect(result.threw).toBe(true);
  expect(result.value).toBe(sentinel);
  expect(result.trace).toEqual([]);
});

test("a truthy non-number close code propagates the original error instead of coercing it", () => {
  const error = { code: "1008" };
  const result = feed(error);
  expect(result.threw).toBe(true);
  expect(result.value).toBe(error);
  expect(result.trace).toEqual([]);
});

test("message getters retain identity, receiver, one read and error/close order", () => {
  for (const error of [{}, function thrown() {}]) {
    const reads: unknown[] = [];
    const message = {};
    Object.defineProperty(error, "message", { get() { reads.push(this); return message; } });
    const result = fail(error);
    expect(reads).toEqual([error]);
    expect(result.threw).toBe(false);
    expect(result.trace.map(event => event instanceof Event ? event.type : "unexpected")).toEqual(["error", "close"]);
    const event = result.trace[0];
    expect(event instanceof FixtureErrorEvent && event.error).toBe(error);
    expect(event instanceof FixtureErrorEvent && event.message).toBe(message);
  }
});

test("a throwing message getter propagates after state transition without events", () => {
  const sentinel = {};
  const result = fail({ get message() { throw sentinel; } });
  expect(result.threw).toBe(true);
  expect(result.value).toBe(sentinel);
  expect(result.trace).toEqual([]);
  expect(result.state).toBe(3);
});

test("server error handler reads twice and invokes the second receiver", () => {
  const runtime = api();
  const connection = new Connection();
  const error = {};
  const trace: unknown[] = [];
  let reads = 0;
  const first = { get error() { trace.push("first"); return () => {}; } };
  const second = { get error() { trace.push("second"); return function(this: object, _socket: object, value: unknown) { trace.push(this, value); }; } };
  runtime.serverSocket(connection, () => reads++ < 1 ? {} : reads === 2 ? first : second, {}, () => {}, () => 0);
  expect(capture(() => connection.onError?.(error instanceof Error ? error : new Error("connection"))).threw).toBe(false);
  expect(trace.slice(0, 3)).toEqual(["first", "second", second]);
});
