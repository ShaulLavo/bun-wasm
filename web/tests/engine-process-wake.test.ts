import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { createIoPumpGate } from "../src/io-pump-gate.ts";
import { GuestWatchTable } from "../node_modules/waffle/core/guest-watch.ts";

const source = readFileSync(new URL("../src/engine-host.js", import.meta.url), "utf8")
  .replace(/^import .*;\n/gm, "")
  .replace("export function startEngineHost", "function startEngineHost");
type Wait = ReturnType<typeof Atomics.waitAsync>;

function engineMethods(atomics: object) {
  const methods: unknown = runInNewContext(source.concat(`\n({
    pump: EngineHost.prototype.pump,
    enterRoot: EngineHost.prototype.enterRoot,
    wakeOnProcessChange: EngineHost.prototype.wakeOnProcessChange,
    exit: EngineHost.prototype.exit,
  });`), {
    TextEncoder, TextDecoder, URL, Blob, setTimeout, clearTimeout, queueMicrotask,
    SLOT_NAMES: [], Atomics: atomics, AggregateError,
  });
  if (typeof methods !== "object" || methods === null
    || !("pump" in methods) || typeof methods.pump !== "function"
    || !("enterRoot" in methods) || typeof methods.enterRoot !== "function"
    || !("wakeOnProcessChange" in methods) || typeof methods.wakeOnProcessChange !== "function"
    || !("exit" in methods) || typeof methods.exit !== "function") {
    throw new Error("Expected the real engine loop methods");
  }
  return { pump: methods.pump, enterRoot: methods.enterRoot, wakeOnProcessChange: methods.wakeOnProcessChange, exit: methods.exit };
}

// Only the guest and scheduler boundary is stubbed. Atomics registrations are real.
function fixture(waitAsync = true, withWord = true) {
  const waits: Wait[] = [];
  const word = new Int32Array(new SharedArrayBuffer(4));
  const methods = engineMethods({
    load: Atomics.load,
    waitAsync: waitAsync ? (...args: Parameters<typeof Atomics.waitAsync>) => {
      const wait = Atomics.waitAsync(...args);
      waits.push(wait);
      return wait;
    } : undefined,
  });
  const delays: number[] = [];
  let finished = 0;
  function publish() {
    Atomics.add(word, 0, 1);
    return Atomics.notify(word, 0);
  }
  const host = {
    exited: false, testComplete: false, pendingAsync: 0, wakeArmed: false,
    timer: null, timerAt: Infinity,
    o: { processWake: withWord ? word : undefined, onExit(_code: number) { publish(); } },
    native: { hostCaps: { signal: true }, closeAllDirs() {}, tlsDispose() {} },
    internal: {
      workerStartup: { cancel() {} },
      pumpSignals() { return false; }, runTimers() { return -1; },
      ioPending() { return 1; }, pumpIo() { return false; },
    },
    pump() { Reflect.apply(methods.pump, this, []); },
    enterRoot() { Reflect.apply(methods.enterRoot, this, []); },
    wakeOnProcessChange(observed: number) { Reflect.apply(methods.wakeOnProcessChange, this, [observed]); },
    exit(code: number) { Reflect.apply(methods.exit, this, [code]); },
    guard<T>(callback: () => T) { return callback(); },
    schedule(delay: number) { if (!this.exited) delays.push(delay); },
    flush() {}, finish() { finished++; }, resolveDone(_code?: number) {},
  };
  async function settle() { await Promise.all(waits.map(wait => wait.value)); }
  return {
    host, word, waits, delays, publish, settle, finished: () => finished,
    async [Symbol.asyncDispose]() {
      host.exit(0);
      publish();
      await settle();
      expect(host.wakeArmed).toBe(false);
      expect(Atomics.notify(word, 0)).toBe(0);
    },
  };
}

test("process wake arms only one waiter across unchanged fallback turns", async () => {
  await using f = fixture();
  for (let index = 0; index < 1000; index++) f.host.pump();
  expect(f.waits).toHaveLength(1);
  expect(f.host.wakeArmed).toBe(true);
  expect(f.delays).toHaveLength(1000);
  expect(f.delays.every(delay => delay === 25)).toBe(true);
  expect(f.publish()).toBe(1);
  await f.settle();
  expect(f.host.wakeArmed).toBe(false);
  expect(f.delays.at(-1)).toBe(0);
  expect(Atomics.notify(f.word, 0)).toBe(0);
});

test("process wake generation changed during readiness is not lost before subscription", async () => {
  await using f = fixture();
  f.host.internal.pumpIo = () => { f.publish(); return false; };
  f.host.pump();
  expect(f.waits).toHaveLength(1);
  expect(f.waits[0]?.async).toBe(false);
  expect(f.host.wakeArmed).toBe(false);
  expect(f.delays).toEqual([0, 25]);
});

test("process wake after subscription schedules immediately and rearms without spinning", async () => {
  await using f = fixture();
  f.host.pump();
  expect(f.waits[0]?.async).toBe(true);
  expect(f.publish()).toBe(1);
  await f.settle();
  expect(f.delays).toEqual([25, 0]);
  f.host.pump();
  expect(f.waits).toHaveLength(2);
  expect(f.waits[1]?.async).toBe(true);
  expect(f.delays).toEqual([25, 0, 25]);
});

test("process wake already published before a turn does not spin on an old generation", async () => {
  await using f = fixture();
  f.publish();
  f.host.pump();
  expect(f.waits[0]?.async).toBe(true);
  expect(f.delays).toEqual([25]);
});

test("process wake ready I/O or EOF progress uses the immediate path without a waiter", async () => {
  await using f = fixture();
  f.host.internal.pumpIo = () => true;
  f.host.pump();
  expect(f.waits).toHaveLength(0);
  expect(f.delays).toEqual([0]);
});

test("process wake terminal publication drains the waiter without scheduling after exit", async () => {
  await using f = fixture();
  f.host.pump();
  expect(f.host.wakeArmed).toBe(true);
  f.host.exit(0);
  await f.settle();
  expect(f.host.wakeArmed).toBe(false);
  expect(f.delays).toEqual([25]);
  expect(Atomics.notify(f.word, 0)).toBe(0);
  f.host.pump();
  expect(f.waits).toHaveLength(1);
  expect(f.delays).toEqual([25]);
});

test("process wake signal cancellation drains an armed waiter without another turn", async () => {
  await using f = fixture();
  f.host.pump();
  f.host.internal.pumpSignals = () => { f.host.exit(143); return false; };
  f.host.pump();
  await f.settle();
  expect(f.host.exited).toBe(true);
  expect(f.host.wakeArmed).toBe(false);
  expect(f.waits).toHaveLength(1);
  expect(f.delays).toEqual([25]);
  expect(Atomics.notify(f.word, 0)).toBe(0);
});

for (const [waitAsync, withWord] of [[false, true], [true, false]]) {
  test(`process wake fallback with waitAsync=${waitAsync} word=${withWord}`, async () => {
    await using f = fixture(waitAsync, withWord);
    f.host.pump();
    expect(f.waits).toHaveLength(0);
    expect(f.delays).toEqual([25]);
  });
}

test("process wake unreferenced I/O does not subscribe or keep the guest alive", async () => {
  await using f = fixture();
  f.host.internal.ioPending = () => 0;
  f.host.pump();
  expect(f.waits).toHaveLength(0);
  expect(f.delays).toHaveLength(0);
  expect(f.finished()).toBe(1);
});


test("terminal TLS disposal precedes onExit and is not repeated", async () => {
  await using f = fixture();
  const order: string[] = [];
  f.host.native.tlsDispose = () => { order.push("tls"); };
  f.host.o.onExit = () => { order.push("exit"); };
  f.host.resolveDone = () => { order.push("done"); };
  f.host.exit(0);
  f.host.exit(0);
  expect(order).toEqual(["tls", "exit", "done"]);
});

test("terminal TLS disposal still runs if startup cancellation throws", async () => {
  await using f = fixture();
  const failure = new Error("startup cancellation marker");
  const order: string[] = [];
  let caught: unknown;
  f.host.internal.workerStartup.cancel = () => { throw failure; };
  f.host.native.tlsDispose = () => { order.push("tls"); };
  f.host.o.onExit = () => { order.push("exit"); };
  try { f.host.exit(1); } catch (error) { caught = error; }
  expect(caught).toBe(failure);
  expect(order).toEqual(["tls", "exit"]);
  f.host.exit(1);
  expect(order).toEqual(["tls", "exit"]);
});

test("terminal cleanup preserves cancellation and disposal failures", async () => {
  await using f = fixture();
  const cancellation = new Error("startup cancellation marker");
  const disposal = new Error("TLS disposal marker");
  let caught: unknown;
  f.host.internal.workerStartup.cancel = () => { throw cancellation; };
  f.host.native.tlsDispose = () => { throw disposal; };
  try { f.host.exit(1); } catch (error) { caught = error; }
  expect(caught).toBeInstanceOf(AggregateError);
  if (!(caught instanceof AggregateError)) throw new Error("Expected both cleanup errors");
  expect(caught.errors).toEqual([cancellation, disposal]);
});

test("terminal callback errors do not mask cleanup errors or skip completion", async () => {
  await using f = fixture();
  const cancellation = new Error("cancel marker");
  const disposal = new Error("TLS marker");
  const onExit = new Error("onExit marker");
  const resolved: number[] = [];
  f.host.internal.workerStartup.cancel = () => { throw cancellation; };
  f.host.native.tlsDispose = () => { throw disposal; };
  f.host.o.onExit = () => { throw onExit; };
  f.host.resolveDone = code => { if (code !== undefined) resolved.push(code); };
  let caught: unknown;
  try { f.host.exit(1); } catch (error) { caught = error; }
  expect(caught).toBeInstanceOf(AggregateError);
  if (!(caught instanceof AggregateError)) throw new Error("Expected aggregate cleanup error");
  expect(caught.errors).toEqual([cancellation, disposal, onExit]);
  expect(resolved).toEqual([1]);
});

test("createIoPumpGate skips idle hot turns and wakes immediately on process, watch, dirty, or forced events", () => {
  const processWake = new Int32Array(new SharedArrayBuffer(4));
  const watchWord = new Int32Array(new SharedArrayBuffer(16));
  let watchReady = false;
  let now = 1000;
  const gate = createIoPumpGate({
    processWake,
    fsWatchWord: () => watchWord,
    fsWatchReady: () => watchReady,
    now: () => now,
  });

  // Initial turn runs.
  expect(gate.beginPump(false)).toBe(true);
  gate.endPump(false);

  // 500 hot turns with no wake, no watch change, and < 16ms elapsed all skip.
  let ran = 0;
  for (let i = 0; i < 500; i++) {
    if (gate.beginPump(false)) { ran++; gate.endPump(false); }
  }
  expect(ran).toBe(0);

  // processWake bump wakes immediately.
  Atomics.add(processWake, 0, 1);
  expect(gate.beginPump(false)).toBe(true);
  gate.endPump(false);
  expect(gate.beginPump(false)).toBe(false);

  // watchWord[3] bump wakes immediately and retains watchStillReady until drained.
  watchReady = true;
  Atomics.add(watchWord, 3, 1);
  expect(gate.beginPump(false)).toBe(true);
  expect(gate.watchReady()).toBe(true);
  gate.endPump(false);
  expect(gate.beginPump(false)).toBe(true);
  watchReady = false;
  gate.endPump(false);
  expect(gate.beginPump(false)).toBe(false);

  // markIoDirty wakes immediately.
  gate.markIoDirty();
  expect(gate.beginPump(false)).toBe(true);
  gate.endPump(false);
  expect(gate.beginPump(false)).toBe(false);

  // Progress keeps pumping until quiescent.
  gate.markIoDirty();
  expect(gate.beginPump(false)).toBe(true);
  gate.endPump(true);
  expect(gate.beginPump(false)).toBe(true);
  gate.endPump(false);
  expect(gate.beginPump(false)).toBe(false);

  // force=true (idle turn) always runs, and 16ms safety ceiling wakes during hot bursts.
  expect(gate.beginPump(true)).toBe(true);
  gate.endPump(false);
  now += 16;
  expect(gate.beginPump(false)).toBe(true);
  gate.endPump(false);
  expect(gate.beginPump(false)).toBe(false);
});

test("createIoPumpGate exposes real Waffle per-process revocation readiness even when watch generation is unchanged", () => {
  const processWake = new Int32Array(new SharedArrayBuffer(4));
  const watchCells = new Int32Array(new SharedArrayBuffer(16));
  let revoked = false;
  let now = 2000;
  const table = new GuestWatchTable({
    cells: watchCells,
    get revoked() { return revoked; },
    open: () => 1,
    read: () => ({ kind: "events", events: [] }),
    close: () => {},
  });
  const watchId = table.open(1, false);
  const gate = createIoPumpGate({
    processWake,
    fsWatchWord: () => table.word,
    fsWatchReady: () => table.ready(),
    now: () => now,
  });

  // Prime cache at generation 0 while healthy.
  expect(gate.beginPump(false)).toBe(true);
  expect(gate.watchReady()).toBe(false);
  gate.endPump(false);
  expect(gate.beginPump(false)).toBe(false);

  // Per-process revocation notifies the watch word WITHOUT incrementing watchCells[3].
  revoked = true;
  expect(Atomics.load(watchCells, 3)).toBe(0);
  expect(table.ready()).toBe(true);

  // 1. net.onNews wakes the pump and queries GuestWatchTable.ready() authoritatively.
  gate.onNetNews();
  expect(gate.beginPump(false)).toBe(true);
  expect(gate.watchReady()).toBe(true);
  gate.endPump(false);

  // 2. Even if watchStillReady is cleared on a forced scan, force=true still sees authoritative readiness.
  expect(gate.beginPump(true)).toBe(true);
  expect(gate.watchReady()).toBe(true);
  expect(table.read(watchId, 256)).toEqual({ kind: "error", errno: 11 });
  expect(table.close(watchId)).toBe(0);
  gate.endPump(true);
  expect(gate.watchReady()).toBe(false);
});
