import { expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import * as util from "node:util";
import { runInNewContext } from "node:vm";
import { netAddressSource } from "../../scripts/net-address-source";

const runtime = new URL("../../crates/bunwasm-runtime/src/js/", import.meta.url);

function factory(name: string, extension = "js") {
  if (name === "net_address") return runInNewContext(netAddressSource(), { Buffer, AbortController, AbortSignal });
  const source = readFileSync(new URL(`${name}.${extension}`, runtime), "utf8");
  const text = extension === "ts" ? new Bun.Transpiler({ loader: "ts" }).transformSync(`globalThis.__factory = ${source}`) : source;
  return runInNewContext(text, { Buffer, AbortController, AbortSignal });
}

function fixture() {
  const held = () => { throw new Error("Held transport, timer or lifecycle operation invoked"); };
  const native = new Proxy({}, { get: held });
  const processStub = { nextTick: held, env: {}, emitWarning: held };
  const ports = factory("net_port", "ts")();
  const address = factory("net_address")({ primordials: { Boolean }, require: () => ports });
  const streamInternal = {
    primordials: { Boolean },
    builtin(name: string) {
      if (name === "node:process") return processStub;
      if (name === "node:buffer") return { Buffer };
      if (name === "node:events") return EventEmitter;
      if (name === "node:util") return util;
      return held();
    },
    require: held,
  };
  // Run the checked-in stream implementation, not the host's Duplex or a watermark model.
  const { Stream } = factory("node_stream_core")(streamInternal);
  const internal = {
    primordials: { Boolean },
    native,
    builtin(name: string) { if (name !== "node:stream") return held(); return Stream; },
    require(name: string) {
      if (name === "events") return EventEmitter;
      if (name === "buffer") return { Buffer };
      if (name === "net_address") return address;
      if (name === "node_net_socket_options") return factory(name, "ts")();
      if (name === "node_net_socket_state") return factory(name, "ts")();
      if (name === "node_net_onread") return factory(name, "ts")(internal);
      if (name === "node_net_server") return factory(name, "ts")(internal);
      return held();
    },
    nextTick: held,
  };
  const net: { Socket: new(options?: unknown) => { readableHighWaterMark: number; writableHighWaterMark: number; allowHalfOpen: boolean } } = factory("node_net")(internal)({
    Connection: held, addWaiter: held, waiters: new Set(), hostError: held,
    listenOrThrow: held, acceptLoop: held, trackServerConnection: held,
    closeNodeServer: held, disposeNodeServer: held,
  });
  return net;
}

test("Socket constructor honors independent readable and writable watermarks", () => {
  const { Socket } = fixture();
  const socket = new Socket({ readableHighWaterMark: 17, writableHighWaterMark: 23 });
  expect(socket.readableHighWaterMark).toBe(17);
  expect(socket.writableHighWaterMark).toBe(23);
  const readableOnly = new Socket({ readableHighWaterMark: 0 });
  expect(readableOnly.readableHighWaterMark).toBe(0);
  expect(readableOnly.writableHighWaterMark).toBe(65536);
  const writableOnly = new Socket({ writableHighWaterMark: 29 });
  expect(writableOnly.readableHighWaterMark).toBe(65536);
  expect(writableOnly.writableHighWaterMark).toBe(29);
});

test.each([
  { readableHighWaterMark: undefined },
  { readableHighWaterMark: null },
  { writableHighWaterMark: undefined },
  { writableHighWaterMark: null },
])("Socket retains 65536 defaults for nullish directional options %j", options => {
  const { Socket } = fixture();
  const socket = new Socket(options);
  expect(socket.readableHighWaterMark).toBe(65536);
  expect(socket.writableHighWaterMark).toBe(65536);
});

test("Socket generic watermark still overrides both directions, including zero", () => {
  const { Socket } = fixture();
  for (const highWaterMark of [0, 31]) {
    const socket = new Socket({ highWaterMark, readableHighWaterMark: 17, writableHighWaterMark: 23 });
    expect(socket.readableHighWaterMark).toBe(highWaterMark);
    expect(socket.writableHighWaterMark).toBe(highWaterMark);
  }
});

test("Socket keeps null/default options, allowHalfOpen and caller option ownership", () => {
  const { Socket } = fixture();
  for (const options of [undefined, null, {}]) {
    const socket = new Socket(options);
    expect(socket.readableHighWaterMark).toBe(65536);
    expect(socket.writableHighWaterMark).toBe(65536);
    expect(socket.allowHalfOpen).toBe(false);
  }
  const options = Object.freeze({ readableHighWaterMark: 17, writableHighWaterMark: 23, allowHalfOpen: true });
  expect(new Socket(options).allowHalfOpen).toBe(true);
  expect(options).toEqual({ readableHighWaterMark: 17, writableHighWaterMark: 23, allowHalfOpen: true });
});

test("Socket still rejects invalid directional watermarks through the stream constructor", () => {
  const { Socket } = fixture();
  for (const options of [
    { readableHighWaterMark: -1 }, { writableHighWaterMark: 1.5 },
    { readableHighWaterMark: "17" }, { writableHighWaterMark: Number.NaN },
    { readableHighWaterMark: Number.POSITIVE_INFINITY },
  ]) {
    expect(() => new Socket(options)).toThrow(expect.objectContaining({ code: "ERR_INVALID_ARG_VALUE" }));
  }
});

test("Socket defers nullish generic limits and keeps numeric generic precedence over invalid directions", () => {
  const { Socket } = fixture();
  for (const highWaterMark of [undefined, null]) {
    const socket = new Socket({ highWaterMark, readableHighWaterMark: 17, writableHighWaterMark: 23 });
    expect(socket.readableHighWaterMark).toBe(17);
    expect(socket.writableHighWaterMark).toBe(23);
  }
  const socket = new Socket({ highWaterMark: 0, readableHighWaterMark: -1, writableHighWaterMark: "invalid" });
  expect(socket.readableHighWaterMark).toBe(0);
  expect(socket.writableHighWaterMark).toBe(0);
});

test("Socket copies nullish option getters once in source order with the original receiver", () => {
  const { Socket } = fixture();
  const reads: string[] = [];
  const receivers: unknown[] = [];
  const options = Object.defineProperties({}, {
    readableHighWaterMark: { enumerable: true, get() { reads.push("readable"); receivers.push(this); return null; } },
    highWaterMark: { enumerable: true, get() { reads.push("generic"); receivers.push(this); return undefined; } },
    writableHighWaterMark: { enumerable: true, get() { reads.push("writable"); receivers.push(this); return undefined; } },
    allowHalfOpen: { enumerable: true, get() { reads.push("half"); receivers.push(this); return true; } },
  });
  const socket = new Socket(Object.freeze(options));
  expect(reads).toEqual(["readable", "generic", "writable", "half"]);
  expect(receivers.every(receiver => receiver === options)).toBe(true);
  expect(socket.allowHalfOpen).toBe(true);
});

test("Socket keeps the actual subclass receiver", () => {
  const { Socket } = fixture();
  class SubSocket extends Socket {}
  const socket = new SubSocket({ readableHighWaterMark: 17, writableHighWaterMark: 23 });
  expect(socket).toBeInstanceOf(SubSocket);
  expect(socket).toBeInstanceOf(Socket);
  expect(socket.readableHighWaterMark).toBe(17);
  expect(socket.writableHighWaterMark).toBe(23);
});
