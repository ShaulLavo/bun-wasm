import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createContext, runInContext } from "node:vm";
import { processControls } from "./fixtures/process-controls";

// Tests here start real processes or browsers. The limit only catches a hang.
setDefaultTimeout(120_000);

const root = resolve(import.meta.dir, "..");
const scratch = mkdtempSync(join(tmpdir(), "bun-wasm-process-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const sourcePath = join(root, "crates/bunwasm-runtime/src/js/process.ts");
const output = join(scratch, "process.js");
const strip = Bun.spawnSync(["node", join(root, "scripts/transpile-runtime.ts"), sourcePath, output]);
assert.equal(strip.exitCode, 0, strip.stderr.toString());
const emitted = readFileSync(output, "utf8");

test("the process source runs in strict mode", () => {
  expect(emitted).toContain('"use strict";');
});

test("erasure preserves executable token positions, including exit operator bridges", () => {
  const typed = readFileSync(sourcePath, "utf8");
  const before = typed.split("\n");
  const after = emitted.split("\n");
  expect(after).toHaveLength(before.length);
  for (const [line, text] of after.entries()) {
    for (let column = 0; column < text.length; column++) {
      if (!/\s/.test(text[column]!)) expect(before[line]![column]).toBe(text[column]);
    }
  }
});

async function controls(source: string) {
  const context = createContext({ TextEncoder, TextDecoder, Uint8Array, Error, TypeError });
  const eventsSource = new Bun.Transpiler({ loader: "ts" }).transformSync(`globalThis.__eventsFactory = ${readFileSync(join(root, "crates/bunwasm-runtime/src/js/events.ts"), "utf8")}`);
  const events = runInContext(eventsSource, context);
  const factory = runInContext(source, context);
  return JSON.parse(JSON.stringify(await processControls(events, factory, assert)));
}

test("process setup schedules no lifecycle work and loads only its own modules", () => {
  const emitterCalls: string[][] = [];
  function EventEmitter(this: object) { emitterCalls.push(Reflect.ownKeys(this).map(String)); }
  const internal = {
    primordials: { Boolean },
    native: {
      platformInfo: { version: "test", revision: "test", arch: "wasm32" },
      env: () => ({}), argv: () => ["bun", "fixture.ts"], execArgv: () => [], processIdentity: () => [49, 7], execPath: () => "/bin/bun",
      hostSignal(number: number, mode: number) { assert.deepEqual([number, mode], [13, 1]); return 0; },
    },
    nextTick() { throw new Error("setup must not schedule lifecycle work"); },
    require(name: string) {
      if (name === "events") return EventEmitter;
      if (name === "process_signals") return () => () => false;
      throw new Error("setup must not load " + name);
    },
  };
  const factory: unknown = runInContext(emitted, createContext({ Error, TypeError }));
  assert.ok(typeof factory === "function");
  const guest: unknown = Reflect.apply(factory, undefined, [internal]);
  assert.ok(guest !== null && typeof guest === "object");
  expect(emitterCalls).toEqual([[]]);
  expect(typeof Reflect.get(guest, "execve")).toBe("function");
});

test("process lifecycle, stdio, environment, exit and signal controls hold", async () => {
  const result = await controls(emitted);
  expect(result.controls.length).toBeGreaterThan(0);
  expect(result.shapes.stdout).toContain("clearLine");
});

test("stdout fixture pins the complete emitter capture-state key list", async () => {
  const stdout = (await controls(emitted)).shapes.stdout;
  assert.ok(stdout);
  const expected = readFileSync(join(root, "tests/fixtures/runtime-ts-process/expected.txt"), "utf8")
    .split("\n").find(line => line.startsWith("stdout keys "));
  expect(expected).toBe(`stdout keys ${stdout.join(",")}`);
});

const mutations: readonly [string, string, string][] = [
  ["callback snapshots lose reentrant appends", "for (const callback of callbacks)", "for (const callback of callbacks.slice())"],
  ["callback throws must prevent reset", "for (const callback of callbacks) callback(error);", "try { for (const callback of callbacks) callback(error); } finally { failure = null; stream.writable = true; }"],
  ["callbacks must not acquire a receiver", "callback(error);", "callback.call(stream, error);"],
  ["inherited environment writes stay on the receiver", "if (receiver !== env) return", "if (receiver === undefined) return"],
];
for (const [name, before, after] of mutations) {
  test(`controls reject a semantic mutation: ${name}`, async () => {
    assert.ok(emitted.includes(before));
    await assert.rejects(() => controls(emitted.replace(before, after)));
  });
}

function contract(source: string) {
  const probe = join(scratch, "probe.ts");
  const config = join(scratch, "tsconfig.json");
  writeFileSync(probe, source);
  writeFileSync(config, JSON.stringify({ extends: join(root, "crates/bunwasm-runtime/tsconfig.json"), include: [], files: [
    join(root, "crates/bunwasm-runtime/src/js/runtime.d.ts"), join(root, "crates/bunwasm-runtime/src/js/worker_protocol.d.ts"), probe,
  ] }));
  return Bun.spawnSync([join(root, "web/node_modules/.bin/tsc"), "-p", config]);
}
test("accepts raw environment/hooks and the real process native shapes", () => {
  const result = contract(`declare const n: BunWasm.Native; declare const i: BunWasm.Internal;
const raw: unknown = n.env()[Symbol()]; i.workerEnvChange?.("accessor", raw);
const main: boolean = i.require("worker_threads").isMainThread;
n.writeStdout("x", true); n.writeStderr(new Uint8Array()); n.chdir("/");
const rss: number | null = n.memoryUsage().rss; const bytes: Uint8Array = n.readStdin();
const identity: [number, number] = n.processIdentity();
i.require("process_signals")(i.require("events").prototype, new Map());`);
  expect(result.stdout.toString()).toBe("");
  expect(result.exitCode).toBe(0);
});
for (const call of ['const x: string = i.require("worker_threads").isMainThread', "n.writeStdout(1)", "n.chdir(false)", "n.isatty('fd')", "const s: string = n.env().RAW", "const x: string = n.memoryUsage().rss", "i.nextTick(7)", "i.workerEnvChange(7, 'x')"]) {
  test(`rejects false process contract: ${call}`, () => {
    const result = contract(`declare const n: BunWasm.Native; declare const i: BunWasm.Internal; ${call};`);
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout.toString()).toMatch(/error TS(?:2322|2345|2769)/);
  });
}


test("the factory retains the existing warning method for the unsupported execve path", () => {
  const result = contract(`declare const i: BunWasm.Internal;
const factory = ${readFileSync(sourcePath, "utf8")};
const guest = factory(i);
guest.emitWarning(new Error("source-only"));
guest.emitWarning("source-only", { type: Symbol("raw"), code: {} });
guest.emitWarning("source-only", "ExperimentalWarning", Symbol("raw"));`);
  expect(result.stdout.toString()).toBe("");
  expect(result.exitCode).toBe(0);
});

test("the factory keeps stored exitCode unknown rather than claiming a number", () => {
  const result = contract(`declare const i: BunWasm.Internal;
const factory = ${readFileSync(sourcePath, "utf8")};
const guest = factory(i);
const code: number = guest.exitCode;
guest.exitCode = Symbol("raw");`);
  expect(result.exitCode).not.toBe(0);
  expect(result.stdout.toString()).toContain("Type 'unknown' is not assignable to type 'number'");
});

for (const engine of ["bun", "node"]) {
  test(`${engine} pipe controls pin native differences without changing the guest fixture`, () => {
    const result = Bun.spawnSync([engine, new URL("./fixtures/process-native-controls.ts", import.meta.url).pathname], {
      stdin: Bun.file(join(root, "tests/fixtures/runtime-ts-process/stdin")), timeout: 15_000,
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe(`PASS native pipe process controls ${engine}\n`);
  });
}

// A guest engine reports no rss of its own; its linear memory is its resident memory.
for (const [usage, rss] of [[{ rss: null, wasmCapacity: 131072 }, 131072], [{ rss: 2048, wasmCapacity: 131072 }, 2048]] as const) test(`derived process memory uses ${usage.rss === null ? "the linear memory" : "a known RSS"}`, () => {
  const internal = {
    primordials: { Boolean },
    native: {
      platformInfo: { version: "test", revision: "test", arch: "wasm32" },
      env: () => ({}), argv: () => ["bun"], execArgv: () => [], processIdentity: () => [49, 7], execPath: () => "/bin/bun",
      hostSignal() { return 0; }, memoryUsage: () => usage,
    },
    require(name: string) {
      if (name === "events") return function EventEmitter() {};
      if (name === "process_signals") return () => () => false;
      throw new Error(name);
    },
  };
  const factory: unknown = runInContext(emitted, createContext({ Error, TypeError }));
  assert.equal(typeof factory, "function");
  if (typeof factory !== "function") throw new Error("missing process factory");
  const process: unknown = factory(internal);
  assert(process !== null && typeof process === "object");
  const resources: unknown = Reflect.get(process, "resourceUsage")();
  assert(resources !== null && typeof resources === "object");
  expect(Reflect.get(resources, "maxRSS")).toBe(rss / 1024);
  expect(Reflect.get(process, "availableMemory")()).toBe(4294967296 - rss);
  expect(Reflect.get(process, "memoryUsage").rss()).toBe(rss);
});
