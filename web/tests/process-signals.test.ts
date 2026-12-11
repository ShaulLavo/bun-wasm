import { controlLoad } from "waffle/adapter/host";
import { createSignalState } from "waffle/adapter/host";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { createNodeSignalController } from "../scripts/node-signals.ts";

const eventsSource = new Bun.Transpiler({ loader: "ts" }).transformSync(`globalThis.__eventsFactory = ${readFileSync(new URL("../../crates/bunwasm-runtime/src/js/events.ts", import.meta.url), "utf8")}`);
const processSource = new Bun.Transpiler({ loader: "ts" }).transformSync(`globalThis.__processFactory = ${readFileSync(new URL("../../crates/bunwasm-runtime/src/js/process.ts", import.meta.url), "utf8")}`);
const processSignalsSource = new Bun.Transpiler({ loader: "ts" }).transformSync(`globalThis.__signalFactory = ${readFileSync(new URL("../../crates/bunwasm-runtime/src/js/process_signals.ts", import.meta.url), "utf8")}`);

class GuestExit extends Error {
  constructor(readonly code: number) { super(`guest exit ${code}`); }
}

test("shared public identity keeps zero, ignored, handled and fatal self signals on the calling member", () => {
  const current = fixture();
  const sibling = fixture();
  expect(current.process.pid).toBe(sibling.process.pid);
  expect(current.process.pid).not.toBe(1);
  expect(current.process.kill(current.process.pid, 0)).toBe(true);
  expect(current.process.kill(current.process.pid, "SIGPIPE")).toBe(true);
  expect(current.selected()).toBeUndefined();
  const calls: string[] = [];
  current.process.on("SIGUSR1", () => calls.push("current"));
  sibling.process.on("SIGUSR1", () => calls.push("sibling"));
  current.process.kill(current.process.pid, "SIGUSR1");
  current.internal.pumpSignals!();
  sibling.internal.pumpSignals!();
  expect(calls).toEqual(["current"]);
  expect(() => current.process.kill(current.process.pid, "SIGTERM")).toThrow(GuestExit);
  expect(current.selected()).toEqual({ status: 143, signal: 15 });
  expect(sibling.selected()).toBeUndefined();
});

function fixture(procProbeProcess: (pid: number) => number = () => -71) {
  const dispositions = new Map<number, number>();
  const pending = new Set<number>();
  const changes: number[][] = [];
  const killCalls: number[][] = [];
  const probeCalls: number[] = [];
  const ticks: (() => void)[] = [];
  const writes: unknown[][] = [];
  let writeError: Error | undefined;
  let cancelIoWaitersCalls = 0;
  let selected: { status: number; signal: number } | undefined;
  let polls = 0;
  let fatalChecks = 0;
  const context = createContext({ TextEncoder, TextDecoder, Uint8Array, Error });
  const internal = {
    primordials: { Boolean },
    native: {
      platformInfo: { version: "test", revision: "test", arch: "wasm32" },
      env: () => ({}), argv: () => ["bun"], execArgv: () => [], processIdentity: () => [50, 7], execPath: () => "/bin/bun", cwd: () => "/", isatty: () => false,
      writeStdout(...args: unknown[]) { writes.push(args); if (writeError) throw writeError; }, writeStderr() {},
      tlsDispose() {}, closeAllDirs() {},
      exit(code: number): never { throw new GuestExit(code); },
      procKill(pid: number, signal: number) {
        killCalls.push([pid, signal]);
        return -52;
      },
      procProbeProcess(pid: number) {
        probeCalls.push(pid);
        return procProbeProcess(pid);
      },
      hostSignal(signal: number, mode: number) {
        // Mode 4 reads only the fatal outcome, as Waffle's runtime_proc.signal does.
        if (signal === 0 && mode === 4) {
          fatalChecks++;
          if (selected) throw new GuestExit(selected.status);
          return 0;
        }
        if (signal === 0) {
          polls++;
          const next = pending.values().next();
          if (next.done) return 0;
          pending.delete(next.value);
          return next.value;
        }
        // The JS runtime publishes Node's SIGPIPE=IGNORE default during construction;
        // keep the mutation log focused on test actions below.
        if (!(signal === 13 && mode === 1 && !dispositions.has(signal))) changes.push([signal, mode]);
        if (mode === 3) {
          const disposition = signal === 9 ? 0 : dispositions.get(signal) ?? 0;
          if (disposition === 2) pending.add(signal);
          else if (disposition === 0) {
            selected = { status: 128 + signal, signal };
            throw new GuestExit(128 + signal);
          }
          return 0;
        }
        if (signal === 9) return -22;
        dispositions.set(signal, mode);
        if (mode !== 2 && pending.delete(signal) && mode === 0) selected = { status: 128 + signal, signal };
        return 0;
      },
    },
    nextTick(callback: (...args: unknown[]) => void, ...args: unknown[]) { ticks.push(() => callback(...args)); },
    cancelIoWaiters() { cancelIoWaitersCalls++; },
    // No async contexts in this harness: a callback runs where it is called.
    runInContext: (_context: unknown, fn: (...args: unknown[]) => unknown, receiver: unknown, args: unknown[]) => Reflect.apply(fn, receiver, args),
    emitExit() {},
    traceExit() {},
    require(name: string) {
      if (name === "events") return events;
      if (name === "process_signals") return runInContext(processSignalsSource, context)(internal);
      throw new Error(`unexpected polyfill ${name}`);
    },
    pumpSignals: undefined as undefined | (() => boolean),
    workerError: undefined as undefined | ((error: unknown) => void),
  };
  const events = runInContext(eventsSource, context)(internal);
  const process = runInContext(processSource, context)(internal);
  context.process = process;
  return {
    process, events, internal, changes, killCalls, probeCalls, dispositions, pending, context, writes,
    cancelIoWaitersCalls: () => cancelIoWaitersCalls,
    writeFails(error: Error) { writeError = error; },
    ticks() { while (ticks.length) ticks.shift()!(); },
    selected: () => selected,
    polls: () => polls,
    fatalChecks: () => fatalChecks,
    send(signal: number) {
      const mode = dispositions.get(signal) ?? 0;
      if (mode === 2) pending.add(signal);
      else if (mode === 0) selected = { status: 128 + signal, signal };
    },
    pump() { return internal.pumpSignals!(); },
  };
}

test("process.noDeprecation defaults to false", () => {
  expect(fixture().process.noDeprecation).toBe(false);
});

test("JS guests start with SIGPIPE ignored like Node and Bun", () => {
  const f = fixture();
  expect(f.dispositions.get(13)).toBe(1);
  expect(f.process.kill(f.process.pid, "SIGPIPE")).toBe(true);
  expect(f.selected()).toBeUndefined();
});

test("unrelated removeAllListeners preserves the initial SIGPIPE ignore", () => {
  const f = fixture();
  f.process.on("SIGINT", () => {});
  f.process.removeAllListeners();
  expect(f.dispositions.get(13)).toBe(1);
  f.send(13);
  expect(f.selected()).toBeUndefined();
});

test("generic Node controllers retain preview1 SIGPIPE default", () => {
  const controller = createNodeSignalController();
  expect(controlLoad(createSignalState(controller.buffers.signalState), 13)).toBe(0);
});

for (const [name, signal] of [["SIGINT", 2], ["SIGTERM", 15], ["SIGPIPE", 13]] as const) {
  for (const method of ["on", "addListener", "prependListener", "once", "prependOnceListener"] as const) {
    test(`process.${method} publishes ${name} before returning and delivers its name`, () => {
      const f = fixture();
      const calls: unknown[] = [];
      const handler = (value: unknown) => calls.push(value);
      expect(f.process[method](name, handler)).toBe(f.process);
      expect(f.dispositions.get(signal)).toBe(2);
      f.send(signal);
      expect(calls).toEqual([]);
      expect(f.pump()).toBe(true);
      expect(calls).toEqual([name]);
      expect(f.pump()).toBe(false);
      if (method === "once" || method === "prependOnceListener") expect(f.dispositions.get(signal)).toBe(0);
      expect(f.selected()).toBeUndefined();
    });
  }

  test(`last ${name} removal restores its runtime default synchronously`, () => {
    const f = fixture();
    const handler = () => {};
    f.process.on(name, handler);
    f.process.off(name, handler);
    expect(f.dispositions.get(signal)).toBe(0);
    f.send(signal);
    expect(f.selected()).toEqual({ status: 128 + signal, signal });
  });

  test(`pending ${name} removal applies its runtime default without losing unrelated state`, () => {
    const f = fixture();
    const handler = () => {};
    f.process.on(name, handler);
    f.send(signal);
    f.process.removeListener(name, handler);
    expect(f.selected()).toEqual({ status: 128 + signal, signal });
    expect(f.pending.size).toBe(0);
  });
}

for (const [name, signal] of [["SIGINT", 2], ["SIGTERM", 15]] as const) {
  test(`a supervisor's default ${name} stops a guest with no listeners at the next loop turn`, () => {
    const f = fixture();
    expect(f.pump()).toBe(false);
    f.send(signal);
    expect(f.pump).toThrow(GuestExit);
    expect(f.selected()).toEqual({ status: 128 + signal, signal });
    expect(f.polls()).toBe(0);
    expect(f.fatalChecks()).toBe(2);
  });
}

test("a guest-replaced Number does not hide a published handler from the loop", () => {
  const f = fixture();
  runInContext("globalThis.Number = () => 0;", f.context);
  const calls: unknown[] = [];
  f.process.on("SIGTERM", (name: unknown) => calls.push(name));
  expect(f.dispositions.get(15)).toBe(2);
  f.send(15);
  expect(f.pump()).toBe(true);
  expect(calls).toEqual(["SIGTERM"]);
  expect(f.selected()).toBeUndefined();
});

test("the loop dequeues signals only while one has a handler", () => {
  const f = fixture();
  expect(f.pump()).toBe(false);
  expect(f.process.kill(f.process.pid, "SIGPIPE")).toBe(true);
  expect(f.pump()).toBe(false);
  expect(f.polls()).toBe(0);
  expect(f.fatalChecks()).toBe(2);
  const calls: unknown[] = [];
  const first = (name: unknown) => calls.push(`first ${String(name)}`);
  const second = (name: unknown) => calls.push(`second ${String(name)}`);
  f.process.on("SIGUSR1", first);
  f.process.on("SIGUSR2", second);
  f.send(10);
  expect(f.pump()).toBe(true);
  f.process.off("SIGUSR1", first);
  f.send(12);
  expect(f.pump()).toBe(true);
  expect(calls).toEqual(["first SIGUSR1", "second SIGUSR2"]);
  const polled = f.polls();
  expect(polled).toBeGreaterThan(0);
  f.process.off("SIGUSR2", second);
  expect(f.pump()).toBe(false);
  expect(f.polls()).toBe(polled);
});

test("process listener publication precedes removeListener observers", () => {
  const f = fixture();
  const handler = () => {};
  f.process.on("SIGINT", handler);
  let observed: number | undefined;
  f.process.on("removeListener", (name: string) => {
    if (name === "SIGINT") observed = f.dispositions.get(2);
  });
  f.process.removeListener("SIGINT", handler);
  expect(observed).toBe(0);
});

test("prototype EventEmitter methods still publish process disposition", () => {
  const f = fixture();
  const handler = () => {};
  f.events.prototype.on.call(f.process, "SIGTERM", handler);
  expect(f.dispositions.get(15)).toBe(2);
  f.events.prototype.removeAllListeners.call(f.process);
  expect(f.dispositions.get(15)).toBe(0);
});

test("removeAllListeners preserves other signals then restores all defaults", () => {
  const f = fixture();
  f.process.on("SIGINT", () => {});
  f.process.on("SIGTERM", () => {});
  f.process.removeAllListeners("SIGINT");
  expect(f.dispositions.get(2)).toBe(0);
  expect(f.dispositions.get(15)).toBe(2);
  f.process.removeAllListeners();
  expect(f.dispositions.get(15)).toBe(0);
});

test("removing one of two handlers keeps the handled disposition", () => {
  const f = fixture();
  const first = () => {};
  f.process.on("SIGINT", first);
  f.process.on("SIGINT", () => {});
  f.process.removeListener("SIGINT", first);
  expect(f.dispositions.get(2)).toBe(2);
  expect(f.changes).toEqual([[2, 2]]);
});

test("once clears pending before restoring default and calling the handler", () => {
  const f = fixture();
  f.process.once("SIGINT", () => {
    expect(f.dispositions.get(2)).toBe(0);
    expect(f.pending.size).toBe(0);
    f.process.exit(0);
  });
  f.send(2);
  try { f.pump(); throw new Error("handler did not exit"); }
  catch (error) { expect(error).toBeInstanceOf(GuestExit); expect((error as GuestExit).code).toBe(0); }
  expect(f.selected()).toBeUndefined();
});

test("distinct handled INT and TERM dispatch independently", () => {
  const f = fixture();
  const seen: string[] = [];
  f.process.on("SIGINT", (name: string) => seen.push(name));
  f.process.on("SIGTERM", (name: string) => seen.push(name));
  f.send(2); f.send(15); f.send(2);
  f.pump();
  expect(seen).toEqual(["SIGINT", "SIGTERM"]);
});

test("a signal handler is not itself an event-loop keepalive", () => {
  const f = fixture();
  f.process.on("SIGINT", () => {});
  expect(f.pump()).toBe(false);
  expect(f.internal).not.toHaveProperty("pendingIo");
});

for (const [name, signal] of [["SIGINT", 2], ["SIGTERM", 15], ["SIGPIPE", 13]] as const) {
  test(`self ${name} respects the runtime default and a real handler keeps its own exit`, () => {
    const plain = fixture();
    if (signal === 13) {
      expect(plain.process.kill(plain.process.pid, name)).toBe(true);
      expect(plain.selected()).toBeUndefined();
    } else {
      expect(() => plain.process.kill(plain.process.pid, name)).toThrow(GuestExit);
      expect(plain.selected()).toEqual({ status: 128 + signal, signal });
    }
    const handled = fixture();
    handled.process.on(name, () => handled.process.exit(0));
    expect(handled.process.kill(handled.process.pid, name)).toBe(true);
    expect(handled.selected()).toBeUndefined();
    expect(() => handled.pump()).toThrow("guest exit 0");
    expect(handled.selected()).toBeUndefined();
  });
}

test("self signal zero probes and IGNORE does not queue", () => {
  const f = fixture();
  expect(f.process.kill(f.process.pid, 0)).toBe(true);
  expect(f.changes).toEqual([]);
  f.internal.native.hostSignal(15, 1);
  expect(f.process.kill(f.process.pid, 15)).toBe(true);
  expect(f.pump()).toBe(false);
  expect(f.selected()).toBeUndefined();
});

test("SIGKILL cannot acquire a handler and self KILL remains fatal", () => {
  const f = fixture();
  f.process.on("SIGKILL", () => { throw new Error("must not dispatch"); });
  expect(f.changes).toEqual([]);
  expect(() => f.process.kill(f.process.pid, "SIGKILL")).toThrow("guest exit 137");
  expect(f.selected()).toEqual({ status: 137, signal: 9 });
});

const bootstrapSource = readFileSync(new URL("../../crates/bunwasm-runtime/src/js/bootstrap.js", import.meta.url), "utf8");
function errorFixture() {
  const f = fixture();
  f.context.printed = [];
  f.context.forwarded = [];
  f.internal.workerError = (error: unknown) => f.context.forwarded.push(error);

  // Execute the actual bootstrap error-policy section against the actual process/EventEmitter.
  const start = bootstrapSource.indexOf("  internal.handleUncaught =");
  const end = bootstrapSource.indexOf("  internal.beforeExit = function", start);
  if (start < 0 || end < 0) throw new Error("bootstrap error section missing");
  f.context.internal = f.internal;
  runInContext(`(() => {
    const native = internal.native;
    const listenerCount = name => process.listenerCount(name);
    const emitExit = internal.emitExit;
    const printFatal = (error) => printed.push(error);
    ${bootstrapSource.slice(start, end)}
  })()`, f.context);
  return f as typeof f & { context: typeof f.context & { printed: unknown[]; forwarded: unknown[] }; internal: typeof f.internal & {
    handleUncaught(error: unknown): boolean;
    handleRejection(error: unknown, promise: unknown): boolean;
    emitBeforeExit(): boolean;
  }};
}

// The browser engine's native.exit throws to unwind, as GuestExit does here. A handler that
// calls process.exit() must exit with its code, not have the unwind treated as its error.
test("process.exit() inside an uncaughtException listener exits with its code", () => {
  const f = errorFixture();
  f.process.on("uncaughtException", () => f.process.exit(3));
  expect(handled(f, "handleUncaught", new Error("first"))).toBe("exit 3");
  expect(f.context.forwarded).toEqual([]);
  expect(f.context.printed).toEqual([]);
});

test("process.exit() inside a beforeExit listener does not reach uncaughtException", () => {
  const f = errorFixture();
  const caught: unknown[] = [];
  f.process.on("uncaughtException", (error: unknown) => caught.push(error));
  f.process.on("beforeExit", () => f.process.exit(4));
  expect(() => f.internal.emitBeforeExit()).toThrow("guest exit 4");
  expect(caught).toEqual([]);
  expect(f.context.forwarded).toEqual([]);
});

// An unclaimed uncaught error ends the guest itself, with the code the exit listeners leave.
function handled(f: ReturnType<typeof errorFixture>, method: "handleUncaught" | "handleRejection", error: unknown) {
  try {
    return method === "handleRejection" ? f.internal[method](error, undefined) : f.internal[method](error);
  } catch (exit) {
    if (exit instanceof GuestExit) return `exit ${exit.code}`;
    throw exit;
  }
}

test("worker error forwarding suppresses duplicate uncaught printing", () => {
  const f = errorFixture();
  const error = new Error("worker failure");
  expect(handled(f, "handleUncaught", error)).toBe("exit 1");
  expect(f.context.forwarded).toEqual([error]);
  expect(f.context.printed).toEqual([]);
});

test("worker error forwarding suppresses duplicate rejection printing", () => {
  const f = errorFixture();
  const error = new Error("worker rejection");
  expect(f.internal.handleRejection(error, Promise.resolve())).toBe(false);
  expect(f.context.forwarded).toEqual([error]);
  expect(f.context.printed).toEqual([]);
});

const epipe = () => Object.assign(new Error("broken pipe"), { code: "EPIPE", errno: -32, syscall: "write" });


function exitErrorFixture() {
  const f = fixture();
  f.context.printed = [];
  f.context.forwarded = [];
  f.internal.workerError = (error: unknown) => f.context.forwarded.push(error);
  const start = bootstrapSource.indexOf("  function emitExit(");
  const end = bootstrapSource.indexOf("  function listenerCount", start);
  if (start < 0 || end < 0) throw new Error("bootstrap exit section missing");
  f.context.internal = f.internal;
  runInContext(`(() => {
    const native = internal.native;
    const printError = error => printed.push(error);
    const dispatchUncaught = () => false;
    ${bootstrapSource.slice(start, end)}
  })()`, f.context);
  return f as typeof f & { context: typeof f.context & { printed: unknown[]; forwarded: unknown[] }; internal: typeof f.internal & { emitExit(code: number): void } };
}

test("worker exit-listener errors are forwarded without duplicate local printing", () => {
  const f = exitErrorFixture();
  const error = new Error("exit failure");
  f.process.on("exit", () => { throw error; });
  f.internal.emitExit(0);
  expect(f.cancelIoWaitersCalls()).toBe(2);
  expect(f.context.forwarded).toEqual([error]);
  expect(f.context.printed).toEqual([]);
});

for (const method of ["handleUncaught", "handleRejection"] as const) {
  test(`${method} escaping EPIPE reports the error under SIGPIPE's ignored Node default`, () => {
    const f = errorFixture();
    expect(handled(f, method, epipe())).toBe(method === "handleUncaught" ? "exit 1" : false);
    expect(f.selected()).toBeUndefined();
    expect(f.changes).toEqual([]);
    expect(f.process.exitCode).toBe(method === "handleUncaught" ? 1 : undefined);
  });
  test(`${method} does not synthesize SIGPIPE or consume unrelated pending signals`, () => {
    const f = errorFixture();
    const seen: string[] = [];
    f.process.on("SIGPIPE", () => seen.push("SIGPIPE"));
    f.process.on("SIGINT", () => seen.push("SIGINT"));
    f.send(2);
    expect(handled(f, method, epipe())).toBe(method === "handleUncaught" ? "exit 1" : false);
    expect(seen).toEqual([]);
    expect(f.pending.has(2)).toBe(true);
    expect(f.pending.has(13)).toBe(false);
    expect(f.selected()).toBeUndefined();
    expect(f.process.exitCode).toBe(method === "handleUncaught" ? 1 : undefined);
  });
  test(`${method} user error handlers can consume EPIPE`, () => {
    const f = errorFixture();
    const event = method === "handleUncaught" ? "uncaughtException" : "unhandledRejection";
    const errors: unknown[] = [];
    f.process.on(event, (error: unknown) => errors.push(error));
    const error = epipe();
    expect(handled(f, method, error)).toBe(true);
    expect(errors).toEqual([error]);
    expect(f.changes).toEqual([]);
    expect(f.selected()).toBeUndefined();
  });
}

test("stdio write callbacks can consume EPIPE without a SIGPIPE or error listener", () => {
  const f = errorFixture();
  const error = epipe();
  f.writeFails(error);
  const seen: unknown[] = [];
  expect(f.process.stdout.write("output", (err: unknown) => seen.push(err))).toBe(false);
  f.ticks();
  expect(seen).toEqual([error]);
  expect(f.writes).toEqual([["output", true]]);
  expect(f.changes).toEqual([]);
});

test("stdio callback, callback tick, and error listener retain their order and own exit", () => {
  const f = errorFixture();
  const error = epipe();
  f.writeFails(error);
  const order: string[] = [];
  f.process.stdout.on("error", (err: unknown) => {
    expect(err).toBe(error); order.push("error"); f.process.exit(42);
  });
  f.process.stdout.write("output", (err: unknown) => {
    expect(err).toBe(error); order.push("callback");
    f.internal.nextTick(() => order.push("callback tick"));
  });
  expect(() => f.ticks()).toThrow("guest exit 42");
  expect(order).toEqual(["callback", "callback tick", "error"]);
  expect(f.selected()).toBeUndefined();
});

test("unhandled stdio EPIPE reaches the ordinary uncaught-error policy after error delivery", () => {
  const f = errorFixture();
  f.writeFails(epipe());
  f.process.stdout.write("output");
  expect(f.selected()).toBeUndefined();
  let error: unknown;
  try { f.ticks(); } catch (err) { error = err; }
  expect((error as Error & { code: string }).code).toBe("EPIPE");
  expect(handled(f, "handleUncaught", error)).toBe("exit 1");
  expect(f.process.exitCode).toBe(1);
});

test("stdio error listeners do not turn Node's ignored SIGPIPE into a fatal signal", () => {
  const f = fixture();
  f.process.stdout.on("error", () => {});
  f.process.stderr.on("error", () => {});
  expect(f.changes).toEqual([]);
  f.send(13);
  expect(f.selected()).toBeUndefined();
  expect(f.process.kill(f.process.pid, "SIGPIPE")).toBe(true);
  expect(f.selected()).toBeUndefined();
});

test("process.kill(pid, 0) maps runtime_proc.probe_process results to Node return and errno errors", () => {
  const f = fixture((pid) => {
    if (pid === 51) return 0;
    if (pid === 7) return -63;
    return -71;
  });
  expect(f.process.kill(f.process.pid, 0)).toBe(true);
  expect(f.process.kill(51, 0)).toBe(true);
  expect(f.process.kill("51", 0)).toBe(true);
  expect(f.probeCalls).toEqual([51, 51]);
  expect(f.killCalls).toEqual([]);
  expect(f.changes).toEqual([]);

  let permError: (Error & { code?: string; errno?: number; syscall?: string }) | undefined;
  try { f.process.kill(7, 0); } catch (error) { permError = error as typeof permError; }
  expect(permError?.code).toBe("EPERM");
  expect(permError?.errno).toBe(-1);
  expect(permError?.syscall).toBe("kill");

  let srchError: (Error & { code?: string; errno?: number; syscall?: string }) | undefined;
  try { f.process.kill(99999, 0); } catch (error) { srchError = error as typeof srchError; }
  expect(srchError?.code).toBe("ESRCH");
  expect(srchError?.errno).toBe(-3);
  expect(srchError?.syscall).toBe("kill");

  let overflowError: (Error & { code?: string; errno?: number; syscall?: string }) | undefined;
  try { f.process.kill(0x100000000, 0); } catch (error) { overflowError = error as typeof overflowError; }
  expect(overflowError?.code).toBe("ESRCH");
  expect(overflowError?.errno).toBe(-3);

  let nonZeroError: (Error & { code?: string }) | undefined;
  try { f.process.kill(51, "SIGTERM"); } catch (error) { nonZeroError = error as typeof nonZeroError; }
  expect(nonZeroError?.code).toBe("ENOSYS");
});
