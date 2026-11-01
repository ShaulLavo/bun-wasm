import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const scratch = mkdtempSync("/work/tmp/bun-wasm-tls-wss-source-");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

class SyntheticEvent extends Event {
  constructor(type: string, props: object = {}) {
    super(type);
    Object.assign(this, props);
  }
}

class Connection {
  closed = false;
  bufferedAmount = 0;
  writes: Uint8Array[] = [];
  destroys = 0;
  starts = 0;
  onData: ((bytes: Uint8Array) => void) | null = null;
  onEnd: (() => void) | null = null;
  onError: ((error: Error) => void) | null = null;
  onClose: (() => void) | null = null;
  write(bytes: Uint8Array) { this.writes.push(bytes.slice()); }
  startReading() { this.starts += 1; }
  end() {}
  destroy() { this.destroys += 1; this.closed = true; }
}

function field(value: unknown, key: PropertyKey): unknown {
  if (value === null || typeof value !== "object" && typeof value !== "function") throw new TypeError("Expected an object");
  return Reflect.get(value, key);
}

function call(value: unknown, name: PropertyKey, args: unknown[] = []): unknown {
  const method = field(value, name);
  if (typeof method !== "function") throw new TypeError(`Expected ${String(name)} to be callable`);
  return Reflect.apply(method, value, args);
}

function load() {
  const sourcePath = join(root, "crates/bunwasm-runtime/src/js/websocket.ts");
  const output = join(scratch, "websocket.js");
  const result = Bun.spawnSync(["node", join(root, "scripts/transpile-runtime.ts"), sourcePath, output]);
  expect(result.exitCode).toBe(0);
  const source = readFileSync(output, "utf8");
  const realm = runInNewContext(`({ factory: ${source}, globals: globalThis })`, {
    TextEncoder, TextDecoder, EventTarget, Event, URL, Headers, Blob, crypto,
    TypeError, Error, SyntaxError, RangeError, DOMException, Uint8Array,
    setTimeout, clearTimeout, MessageEvent: SyntheticEvent, ErrorEvent: SyntheticEvent, CloseEvent: SyntheticEvent,
  });
  const factory = field(realm, "factory");
  if (typeof factory !== "function") throw new TypeError("Expected the WebSocket factory");
  const api = Reflect.apply(factory, undefined, [{
    require: () => ({ Buffer }),
    builtin: () => ({ createHash }),
    concatBytes: (chunks: readonly Uint8Array[]) => Buffer.concat(chunks),
    toUint8: (data: Uint8Array) => data,
    native: { hostConnect() { throw new Error("raw hostConnect must not run for WSS"); } },
  }]);
  return api;
}

function events(socket: unknown) {
  const observed = { open: 0, error: 0, close: 0, messages: new Array<unknown>() };
  call(socket, "addEventListener", ["open", () => { observed.open += 1; }]);
  call(socket, "addEventListener", ["error", () => { observed.error += 1; }]);
  call(socket, "addEventListener", ["close", () => { observed.close += 1; }]);
  call(socket, "addEventListener", ["message", (event: { data: unknown }) => { observed.messages.push(event.data); }]);
  return observed;
}

function response(api: unknown, socket: unknown, protocol = "chat") {
  const key = field(socket, "_key");
  if (typeof key !== "string") throw new TypeError("Expected a handshake key");
  const accept = call(api, "acceptKey", [key]);
  if (typeof accept !== "string") throw new TypeError("Expected an accept hash");
  const headers = [
    "HTTP/1.1 101 Switching Protocols",
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Accept: ${accept}`,
    `Sec-WebSocket-Protocol: ${protocol}`,
    "",
    "",
  ].join("\r\n");
  return new TextEncoder().encode(headers);
}

test("WSS waits for verified readiness and normalizes HTTPS defaults", () => {
  const api = load();
  const connection = new Connection();
  let request: unknown;
  const secureFactory = (value: unknown) => {
    request = value;
    return { cancel() {} };
  };
  const Socket = call(api, "clientClass", [Connection, secureFactory]);
  if (typeof Socket !== "function") throw new TypeError("Expected a WebSocket class");
  const socket = Reflect.construct(Socket, ["https://example.com/chat", { protocols: ["chat"], tls: { rejectUnauthorized: false } }]);
  const observed = events(socket);
  expect(field(socket, "url")).toBe("wss://example.com/chat");
  expect(field(connection, "writes")).toEqual([]);
  const secureRequest = field(request, "callbacks");
  expect(field(request, "host")).toBe("example.com");
  expect(field(request, "port")).toBe(443);
  expect(field(field(request, "tls"), "rejectUnauthorized")).toBe(false);
  expect(field(field(request, "tls"), "servername")).toBe("example.com");
  call(secureRequest, "ready", [connection, false]);
  expect(connection.writes).toHaveLength(1);
  expect(connection.starts).toBe(1);
  const upgrade = Buffer.from(connection.writes[0] ?? []).toString("latin1");
  expect(upgrade).toContain("GET /chat HTTP/1.1");
  expect(upgrade).toContain("host: example.com");
  expect(upgrade).toContain("sec-websocket-protocol: chat");
  connection.onData?.(response(api, socket));
  expect(observed.open).toBe(1);
});

test("WSS preserves IP identity without sending IP SNI and rejects options before dialing", () => {
  const api = load();
  const requests: unknown[] = [];
  const Socket = call(api, "clientClass", [Connection, (request: unknown) => { requests.push(request); return { cancel() {} }; }]);
  if (typeof Socket !== "function") throw new TypeError("Expected a WebSocket class");
  Reflect.construct(Socket, ["wss://127.0.0.1:8443/"]);
  expect(field(requests[0], "port")).toBe(8443);
  expect(field(field(requests[0], "tls"), "servername")).toBe("");
  Reflect.construct(Socket, ["wss://example.com/", { tls: { servername: "127.0.0.1" } }]);
  expect(field(field(requests[1], "tls"), "servername")).toBe("");
  const invalid: unknown = { tls: { rejectUnauthorized: "no" } };
  expect(() => Reflect.construct(Socket, ["wss://127.0.0.1/", invalid])).toThrow("rejectUnauthorized");
  const h2: unknown = { tls: { ALPNProtocols: ["h2"] } };
  expect(() => Reflect.construct(Socket, ["wss://127.0.0.1/", h2])).toThrow("HTTP/1.1 ALPN");
  const malformed: unknown = { tls: { servername: "not a DNS name" } };
  expect(() => Reflect.construct(Socket, ["wss://127.0.0.1/", malformed])).toThrow("servername");
  expect(requests).toHaveLength(2);
});

test("WSS reports factory absence and verification failure once without an Upgrade", async () => {
  const api = load();
  const Socket = call(api, "clientClass", [Connection]);
  if (typeof Socket !== "function") throw new TypeError("Expected a WebSocket class");
  const unavailable = Reflect.construct(Socket, ["wss://example.com/"]);
  const unavailableEvents = events(unavailable);
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 0));
  expect(unavailableEvents).toEqual({ open: 0, error: 1, close: 1, messages: [] });

  let request: unknown;
  const connection = new Connection();
  const factory = (value: unknown) => { request = value; return { cancel() {} }; };
  const SecureSocket = call(api, "clientClass", [Connection, factory]);
  if (typeof SecureSocket !== "function") throw new TypeError("Expected a secure WebSocket class");
  const socket = Reflect.construct(SecureSocket, ["wss://example.com/"]);
  const observed = events(socket);
  const callbacks = field(request, "callbacks");
  call(callbacks, "error", [new Error("certificate rejected")]);
  expect(connection.writes).toHaveLength(0);
  expect(observed).toEqual({ open: 0, error: 1, close: 1, messages: [] });
  call(callbacks, "error", [new Error("late error")]);
  expect(observed).toEqual({ open: 0, error: 1, close: 1, messages: [] });
});

test("WSS rejects a negotiated HTTP/2 protocol before the Upgrade and ignores stale readiness", async () => {
  const api = load();
  let request: unknown;
  const connection = new Connection();
  const factory = (value: unknown) => { request = value; return { cancel() {} }; };
  const Socket = call(api, "clientClass", [Connection, factory]);
  if (typeof Socket !== "function") throw new TypeError("Expected a WebSocket class");
  const socket = Reflect.construct(Socket, ["wss://example.com/"]);
  const observed = events(socket);
  const callbacks = field(request, "callbacks");
  call(callbacks, "ready", [connection, "h2"]);
  expect(connection.writes).toHaveLength(0);
  expect(connection.destroys).toBe(1);
  expect(observed).toEqual({ open: 0, error: 1, close: 1, messages: [] });

  let staleRequest: unknown;
  const staleConnection = new Connection();
  const staleFactory = (value: unknown) => { staleRequest = value; return { cancel() {} }; };
  const StaleSocket = call(api, "clientClass", [Connection, staleFactory]);
  if (typeof StaleSocket !== "function") throw new TypeError("Expected a secure WebSocket class");
  const staleSocket = Reflect.construct(StaleSocket, ["wss://example.com/"]);
  const staleEvents = events(staleSocket);
  call(staleSocket, "close", []);
  call(field(staleRequest, "callbacks"), "ready", [staleConnection, false]);
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 0));
  expect(staleConnection.destroys).toBe(1);
  expect(staleEvents.open).toBe(0);
  expect(staleEvents.close).toBe(1);
});

test("WSS retains the RFC 6455 accept hash, subprotocol, masking, and fragmentation path", () => {
  const api = load();
  let request: unknown;
  const connection = new Connection();
  const factory = (value: unknown) => { request = value; return { cancel() {} }; };
  const Socket = call(api, "clientClass", [Connection, factory]);
  if (typeof Socket !== "function") throw new TypeError("Expected a secure WebSocket class");
  const socket = Reflect.construct(Socket, ["wss://example.com/", ["chat"]]);
  const observed = events(socket);
  const callbacks = field(request, "callbacks");
  call(callbacks, "ready", [connection, "http/1.1"]);
  const handshake = response(api, socket);
  connection.onData?.(handshake.subarray(0, 9));
  expect(observed.open).toBe(0);
  connection.onData?.(handshake.subarray(9));
  expect(observed.open).toBe(1);
  const first = Uint8Array.from([0x01, 0x01, 0x78]);
  const second = Uint8Array.from([0x80, 0x01, 0x79]);
  connection.onData?.(first);
  connection.onData?.(second);
  expect(observed.messages).toEqual(["xy"]);
  call(socket, "send", ["ok"]);
  const frame = connection.writes.at(-1);
  expect(frame?.[0]).toBe(0x81);
  expect(frame?.[1] && frame[1] & 0x80).toBe(0x80);
  expect(createHash("sha1").update(field(socket, "_key") + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64")).toBe(call(api, "acceptKey", [field(socket, "_key")]));
});
