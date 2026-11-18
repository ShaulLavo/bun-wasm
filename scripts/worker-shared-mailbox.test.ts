import { afterEach, expect, test } from "bun:test";
import { createSharedMailbox } from "../web/src/shared-objects/mailbox";
import { createSharedObjectBroker } from "../web/src/shared-objects/broker";
import { createSharedObjects } from "../web/src/shared-objects/service";
import { bindSharedObjectHost } from "../web/src/shared-objects/host";
import type { SharedPort, SharedRequest, SharedResponse } from "../web/src/shared-objects/protocol";
import { sourcePorts } from "./fixtures/shared-objects/source-runtime";
const cleanup = new Set<() => void>();
afterEach(() => { for (const close of Array.from(cleanup).reverse()) close(); cleanup.clear(); });
function client(broker: ReturnType<typeof createSharedObjectBroker>) {
  const lease = broker.register();
  const channel = new MessageChannel();
  const port: SharedPort = { postMessage(packet: SharedRequest | SharedResponse) { channel.port2.postMessage(packet); }, start: () => channel.port2.start(), close: () => channel.port2.close(),
    addEventListener: (type, listener) => channel.port2.addEventListener(type, listener), removeEventListener: (type, listener) => channel.port2.removeEventListener(type, listener) };
  lease.attach(port);
  const service = createSharedObjects(lease.id, channel.port1);
  cleanup.add(() => { service.close(); lease.close(); channel.port1.close(); channel.port2.close(); });
  return service;
}

test("enabled worker mailbox decodes through the native UTF-8 ABI", () => {
  const broker = createSharedObjectBroker();
  cleanup.add(broker.dispose);
  const service = client(broker);
  service.routes?.enable();
  const runtime = sourcePorts({ sharedObjects: service });
  expect(service.mailbox?.write(new TextEncoder().encode(JSON.stringify({ kind: "closed", id: "missing" })))).toBe(true);
  runtime.pump();
  expect(service.mailbox?.inspect().queued).toBe(0);
  expect(service.mailbox?.write(new Uint8Array([123, 34]))).toBe(true);
  expect(() => runtime.pump()).toThrow();
});
test("host wrapper installs the mailbox route capability", () => {
  const broker = createSharedObjectBroker();
  cleanup.add(broker.dispose);
  const service = client(broker);
  const wrapped = bindSharedObjectHost(service, { active: () => true, pending() {}, wake() {} });
  expect(wrapped.mailbox).toBe(service.mailbox);
  expect(wrapped.routes?.enabled).toBe(true);
});

test("enabled route returns false before detachment when its outbound ring is full", () => {
  const broker = createSharedObjectBroker();
  cleanup.add(broker.dispose);
  const service = client(broker);
  service.routes?.enable();
  const command = { kind: "port-data", id: "future:1", from: "sender:1", sequence: 0, graph: { root: 0, nodes: [] } } as const;
  let accepted = 0;
  while (service.routes?.send(command)) accepted++;
  expect(accepted).toBe(8);
  expect(service.routes?.send(command)).toBe(false);
  expect(service.inspect().closed).toBe(false);
});

test("cursor wrap remains bounded and malformed frames poison the endpoint", () => {
  const mailbox = createSharedMailbox();
  cleanup.add(mailbox.close);
  const header = new Int32Array(mailbox.buffer, 0, 4);
  header[0] = 0x7fffffff; header[1] = 0x7fffffff;
  expect(mailbox.write(new Uint8Array([1]))).toBe(true);
  expect(mailbox.inspect().queued).toBe(1);
  expect(mailbox.drain(() => {})).toBe(1);
  expect(mailbox.inspect().queued).toBe(0);
  expect(mailbox.write(new Uint8Array([2]))).toBe(true);
  expect(() => mailbox.drain(() => { throw new Error("malformed"); })).toThrow("malformed");
  expect(mailbox.inspect()).toEqual({ queued: 0, closed: true });
});

test("closing an origin purges pending routes before a later bind", async () => {
  const broker = createSharedObjectBroker();
  cleanup.add(broker.dispose);
  const sender = client(broker), receiver = client(broker);
  sender.routes?.enable(); receiver.routes?.enable();
  sender.routes?.send({ kind: "port-data", id: "future:1", from: "sender:1", sequence: 0, graph: { root: 0, nodes: [] } });
  await new Promise<void>(resolve => setTimeout(resolve, 5));
  sender.close();
  receiver.routes?.send({ kind: "bind", snapshot: { id: "future:1", peer: null, version: 0, sent: 0 } });
  await new Promise<void>(resolve => setTimeout(resolve, 5));
  expect(receiver.mailbox?.inspect().queued).toBe(0);
});

test("receiver credit resumes a full destination without rebinding", async () => {
  const broker = createSharedObjectBroker();
  cleanup.add(broker.dispose);
  const sender = client(broker), receiver = client(broker);
  sender.routes?.enable(); receiver.routes?.enable();
  receiver.routes?.send({ kind: "bind", snapshot: { id: "credit:receiver", peer: null, version: 0, sent: 0 } });
  await new Promise<void>(resolve => setTimeout(resolve, 5));
  for (let sequence = 0; sequence < 9; sequence++) {
    expect(sender.routes?.send({ kind: "port-data", id: "credit:receiver", from: "sender", sequence, graph: { root: 0, nodes: [] } })).toBe(true);
    await new Promise<void>(resolve => setTimeout(resolve, 5));
  }
  const first: number[] = [];
  receiver.mailbox?.drain(bytes => first.push(JSON.parse(new TextDecoder().decode(bytes)).sequence));
  expect(first).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  receiver.routes?.credit();
  await new Promise<void>(resolve => setTimeout(resolve, 5));
  const resumed: number[] = [];
  receiver.mailbox?.drain(bytes => resumed.push(JSON.parse(new TextDecoder().decode(bytes)).sequence));
  expect(resumed).toEqual([8]);
});

test("mailbox carries source-shaped port bytes before notification", () => {
  const mailbox = createSharedMailbox();
  cleanup.add(mailbox.close);
  const packet = { kind: "port-data", id: "[]:1", from: "mailbox", sequence: 0, graph: { root: 0, nodes: [["object", [["answer", 1]]], ["number", "42"]] } };
  expect(mailbox.write(new TextEncoder().encode(JSON.stringify(packet)))).toBe(true);
  const received: unknown[] = [];
  expect(mailbox.drain(bytes => received.push(JSON.parse(new TextDecoder().decode(bytes))))).toBe(1);
  expect(received).toEqual([packet]);
});

test("broker registers a stable endpoint and commits route bytes before drain", async () => {
  const broker = createSharedObjectBroker();
  cleanup.add(broker.dispose);
  const senderService = client(broker), receiverService = client(broker);
  const lifetime = { active: () => true, pending() {}, wake() {} };
  const sender = bindSharedObjectHost(senderService, lifetime), receiver = bindSharedObjectHost(receiverService, lifetime);
  receiver.routes?.send({ kind: "bind", snapshot: { id: "receiver:1", peer: null, version: 0, sent: 0 } });
  await new Promise<void>(resolve => setTimeout(resolve, 5));
  const packet = { kind: "port-data", id: "receiver:1", from: "sender:1", sequence: 0, graph: { root: 0, nodes: [["object", [["answer", 1]]], ["number", "42"]] } };
  sender.routes?.send(packet);
  await new Promise<void>(resolve => setTimeout(resolve, 5));
  const received: unknown[] = [];
  expect(receiver.mailbox?.drain(bytes => received.push(JSON.parse(new TextDecoder().decode(bytes))))).toBe(1);
  expect(received).toEqual([packet]);
  expect(broker.inspect()).toEqual({ clients: 2, objects: 0, waiting: 0 });
  receiverService.close();
  expect(receiver.mailbox?.inspect()).toEqual({ queued: 0, closed: true });
});

test("mailbox applies bounded backpressure and closes without replacing its buffer", () => {
  const mailbox = createSharedMailbox();
  cleanup.add(mailbox.close);
  const buffer = mailbox.buffer;
  const frame = new Uint8Array(8 * 1024 - 4);
  let accepted = 0;
  while (mailbox.write(frame)) accepted++;
  expect(accepted).toBe(8);
  expect(mailbox.write(frame)).toBe(false);
  expect(mailbox.inspect()).toEqual({ queued: 8, closed: false });
  let drained = 0;
  expect(mailbox.drain(() => { drained++; })).toBe(8);
  expect(drained).toBe(8);
  mailbox.close();
  expect(mailbox.buffer).toBe(buffer);
  expect(mailbox.write(frame)).toBe(false);
  expect(mailbox.inspect()).toEqual({ queued: 0, closed: true });
});
