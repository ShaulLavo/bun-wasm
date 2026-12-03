import { expect, spyOn, test } from "bun:test";
import { createTestFilesystemIdentity } from "../../tests/helpers/filesystem-identity.ts";
import type { RuntimeNetwork } from "waffle";
import { NetHost as RuntimeNetHost } from "waffle/adapter/net";
import { NetNamespace } from "waffle/adapter/net";

import { NetHost } from "../src/net/host";
import { NetHelper, createBunNetworkHelper, dispatchBunNetwork, disposeBunNetworkHelper } from "../src/net/helper";
import { trampolineModule } from "../src/net/trampoline";
import { createRing } from "../src/net/ring";

function pathHost() {
  const saved = new Map(["listenPath", "connectPath"].map(name => [name, Object.getOwnPropertyDescriptor(RuntimeNetHost.prototype, name)]));
  const calls: unknown[][] = [];
  Object.defineProperties(RuntimeNetHost.prototype, {
    listenPath: { configurable: true, value(path: string, options: unknown) { calls.push(["listen", path, options]); return 31; } },
    connectPath: { configurable: true, value(path: string) { calls.push(["connect", path]); return 32; } },
  });
  return { calls, dispose() {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(RuntimeNetHost.prototype, name, descriptor);
      else Reflect.deleteProperty(RuntimeNetHost.prototype, name);
    }
  } };
}

test("Unix pointer slots and browser natives call the same fixed Waffle path API", () => {
  const fixture = pathHost();
  try {
    const host = new NetHost(createRing(), () => {});
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true });
    host.attach(memory);
    memory.grow(1);
    const path = "/tmp/nuxt-é.sock";
    const bytes = new TextEncoder().encode(path);
    new Uint8Array(memory.buffer).set(bytes, 65536);
    const slots = host.slots();
    expect(slots.listen_path!(65536, bytes.length, 1)).toBe(31);
    expect(slots.listen_path!(65536, bytes.length, 0)).toBe(31);
    expect(slots.connect_path!(65536, bytes.length)).toBe(32);
    const net = host.engineNet();
    expect(Reflect.apply(net.natives.hostListenPath!, null, [path, 1])).toBe(31);
    expect(Reflect.apply(net.natives.hostConnectPath!, null, [path])).toBe(32);
    expect(net.caps.listen_path).toBe(true);
    expect(net.caps.connect_path).toBe(true);
    expect(fixture.calls).toEqual([
      ["listen", path, { unlinkOnClose: true }], ["listen", path, { unlinkOnClose: false }],
      ["connect", path], ["listen", path, { unlinkOnClose: true }], ["connect", path],
    ]);
    const bomPath = new TextEncoder().encode("\uFEFF/tmp/pipe.sock");
    new Uint8Array(memory.buffer).set(bomPath, 65536);
    slots.connect_path!(65536, bomPath.length);
    expect(fixture.calls.at(-1)).toEqual(["connect", "\uFEFF/tmp/pipe.sock"]);
  } finally { fixture.dispose(); }
});

test("invalid UTF-8, out-of-range path bytes, and reserved flags report EINVAL without calling Waffle", () => {
  const fixture = pathHost();
  try {
    const host = new NetHost(createRing(), () => {});
    const memory = new WebAssembly.Memory({ initial: 1 });
    host.attach(memory);
    const bytes = new Uint8Array(memory.buffer);
    bytes.set([0xff], 16);
    const slots = host.slots();
    expect(slots.connect_path!(16, 1)).toBe(-1);
    const length = slots.error!(0, 128, 4096);
    expect(JSON.parse(new TextDecoder().decode(bytes.subarray(128, 128 + length)))).toMatchObject({ code: "EINVAL", syscall: "connect" });
    expect(slots.listen_path!(16, 0, 2)).toBe(-1);
    expect(slots.connect_path!(65535, 2)).toBe(-1);
    expect(slots.connect_path!(16, -1)).toBe(-1);
    expect(fixture.calls).toEqual([]);
    expect(slots.fetch!(16, 1, 0, 0)).toBe(-1);
    const size = slots.error!(0, 128, 4096);
    expect(new TextDecoder().decode(bytes.subarray(128, 128 + size))).toContain("malformed request metadata");
  } finally { fixture.dispose(); }
});

test("Bun request admission forwards Unix requests and rejects malformed fields", async () => {
  const namespace = await NetNamespace.create();
  const helper = new NetHelper(createRing(), namespace);
  const seen: unknown[] = [];
  const handle = spyOn(helper, "handle").mockImplementation(request => { seen.push(request); });
  try {
    const reply = new SharedArrayBuffer(12);
    const requests = [
      { type: "unix-listen", id: 1, path: "/tmp/t.sock", unlinkOnClose: true, reply },
      { type: "unix-connect", id: 2, path: "/tmp/t.sock", reply },
      { type: "unix-close", id: 1, reply },
    ];
    for (const req of requests) dispatchBunNetwork(helper, { type: "net", req });
    expect(seen).toEqual(requests);
    for (const req of [
      { ...requests[0], path: 1 }, { ...requests[0], unlinkOnClose: 1 },
      { ...requests[1], reply: new SharedArrayBuffer(8) }, { ...requests[2], reply: undefined },
    ]) expect(() => dispatchBunNetwork(helper, { type: "net", req })).toThrow("Invalid Bun network request");
  } finally { handle.mockRestore(); try { helper.dispose(); } finally { namespace.dispose(); } }
});


test("path call trampolines preserve their three- and two-argument signatures", () => {
  const calls: number[][] = [];
  const module = new WebAssembly.Module(trampolineModule([3, 2]));
  const { f0, f1 } = new WebAssembly.Instance(module, { h: {
    f0: (...args: number[]) => { calls.push(args); return 11; },
    f1: (...args: number[]) => { calls.push(args); return 12; },
  } }).exports;
  if (typeof f0 !== "function" || typeof f1 !== "function") throw new Error("Missing path trampolines");
  expect(f0(100, 20, 1)).toBe(11);
  expect(f1(100, 20)).toBe(12);
  expect(calls).toEqual([[100, 20, 1], [100, 20]]);
});


test("Bun forwards the trusted guest scope without putting it in guest requests", async () => {
  const ring = createRing();
  const namespace = await NetNamespace.create();
  const helper = new NetHelper(ring, namespace);
  let captured: unknown;
  const network: RuntimeNetwork = {
    runtimeId: "test",
    lookup: () => [],
    createHelper(options) { captured = options; return helper; },
    getListenerSnapshot: () => [],
    subscribeListeners: () => () => {},
    resolveListener: () => undefined,
  };
  const pathScope = { filesystem: createTestFilesystemIdentity(), directory: 1 };
  try {
    expect(createBunNetworkHelper(network, ring, { pathScope })).toBe(helper);
    expect(captured).toMatchObject({ pathScope });
  } finally { try { helper.dispose(); } finally { namespace.dispose(); } }
});

test("bunx abstract leases use origin-wide Web Locks across independent network helpers", async () => {
  const held = new Set<string>();
  const fakeLocks = {
    async request(name: string, _opts: { ifAvailable?: boolean }, cb: (lock: { name: string } | null) => unknown) {
      if (held.has(name)) return cb(null);
      held.add(name);
      try { return await cb({ name }); }
      finally { held.delete(name); }
    },
  };
  const savedLocks = Object.getOwnPropertyDescriptor(navigator, "locks");
  Object.defineProperty(navigator, "locks", { configurable: true, value: fakeLocks });
  const nsA = await NetNamespace.create();
  const nsB = await NetNamespace.create();
  const helperA = new NetHelper(createRing(), nsA);
  const helperB = new NetHelper(createRing(), nsB);
  const baseNetwork = { runtimeId: "test", lookup: () => [], getListenerSnapshot: () => [], subscribeListeners: () => () => {}, resolveListener: () => undefined };
  const netA: RuntimeNetwork = { ...baseNetwork, createHelper: () => helperA };
  const netB: RuntimeNetwork = { ...baseNetwork, createHelper: () => helperB };
  const bunA = createBunNetworkHelper(netA, createRing());
  const bunB = createBunNetworkHelper(netB, createRing());
  const sendAndWait = async (target: typeof bunA, req: Record<string, unknown>) => {
    const reply = new SharedArrayBuffer(12);
    const cells = new Int32Array(reply);
    dispatchBunNetwork(target, { type: "net", req: { ...req, reply } });
    for (let i = 0; i < 50 && Atomics.load(cells, 0) === 0; i++) await Promise.resolve();
    expect(Atomics.load(cells, 0)).toBe(1);
    return [Atomics.load(cells, 1), Atomics.load(cells, 2)] as const;
  };
  try {
    const path = "\0bunx-lease-deadbeefcafebabe";
    // Helper A acquires the lease; helper B (a separate tab/namespace) sees EADDRINUSE (3) on both acquire and probe.
    expect(await sendAndWait(bunA, { type: "unix-listen", id: 1, path, unlinkOnClose: false })).toEqual([0, 0]);
    expect(await sendAndWait(bunB, { type: "unix-listen", id: 1, path, unlinkOnClose: false })).toEqual([-1, 3]);
    expect(await sendAndWait(bunB, { type: "unix-listen", id: 1, path, unlinkOnClose: true })).toEqual([-1, 3]);
    // Closing on helper A releases the lock before the reply completes so helper B can probe dead and bind immediately.
    expect(await sendAndWait(bunA, { type: "unix-close", id: 1 })).toEqual([0, 0]);
    expect(await sendAndWait(bunB, { type: "unix-listen", id: 2, path, unlinkOnClose: false })).toEqual([0, 0]);
    // Disposing helper B releases its active lease so helper A can bind again.
    disposeBunNetworkHelper(bunB);
    await Promise.resolve();
    await Promise.resolve();
    expect(await sendAndWait(bunA, { type: "unix-listen", id: 2, path, unlinkOnClose: false })).toEqual([0, 0]);
    // Without Web Locks, return ENOTSUP (58) so the guest fails closed instead of using timeouts.
    Object.defineProperty(navigator, "locks", { configurable: true, value: undefined });
    const fallbackPath = "\0bunx-lease-feedfacecafebeef";
    expect(await sendAndWait(bunA, { type: "unix-listen", id: 3, path: fallbackPath, unlinkOnClose: false })).toEqual([-1, 58]);
    expect(await sendAndWait(bunA, { type: "unix-listen", id: 4, path: fallbackPath, unlinkOnClose: true })).toEqual([-1, 58]);
  } finally {
    disposeBunNetworkHelper(bunA);
    disposeBunNetworkHelper(bunB);
    nsA.dispose();
    nsB.dispose();
    if (savedLocks) Object.defineProperty(navigator, "locks", savedLocks);
    else Reflect.deleteProperty(navigator, "locks");
  }
});
