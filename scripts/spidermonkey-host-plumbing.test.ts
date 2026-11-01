import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { spawnSync } from "node:child_process";
import { markStarted } from "waffle/proc/outcome";
import { workerProcessState, type WorkerProcessMessage } from "waffle/proc/worker-client";
import { prepareProgram, programLinkPlan } from "../src/assets.ts";
import { parseProgramFiles, programKind, programProfile } from "../src/engine-kind.ts";
import { quickjsPair } from "../tests/package/quickjs-plan-fixture.ts";
import { linkNodeProgram, loadNodeProgram } from "../web/scripts/node-linked.ts";
import { NodeProcessBroker } from "../web/scripts/node-spawn.ts";
import { createNodeProcess } from "../web/scripts/node-process.ts";
import { isEngine, loadWasm, WasmMissing } from "../web/src/engine-loader.ts";

const kind = "spidermonkey";

async function withPair(run: (path: string) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "bun-wasm-spidermonkey-host-"));
  try {
    const pair = quickjsPair(kind);
    writeFileSync(join(root, programProfile(kind).core), pair.core);
    writeFileSync(join(root, programProfile(kind).side), pair.side);
    await run(root);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

async function initializedValue(source: NonNullable<ReturnType<typeof programLinkPlan>>) {
  const linked = await linkNodeProgram(source, { runtime_proc: { signal: () => 0 } });
  try {
    const value = linked.entry.exports.value;
    if (typeof value !== "function") throw new Error("Fixture value export missing");
    expect(value()).toBe(0);
    linked.initialize();
    return value();
  } finally { linked.dispose(); }
}

test("SpiderMonkey package preparation links and initializes the actual tiny pair", async () => {
  const files = parseProgramFiles({ kind, ...quickjsPair(kind) }, value => {
    if (!(value instanceof Uint8Array)) throw new TypeError("Fixture bytes required");
    return value;
  });
  const module = await prepareProgram(files);
  expect(programKind(module)).toBe(kind);
  const source = programLinkPlan(module);
  if (!source) throw new Error("Paired program lost its link plan");
  expect(source.libraries.map(library => library.id)).toEqual([kind]);
  expect(await initializedValue(source)).toBe(42);
});

test("Node's SpiderMonkey loader finds the named companion and executes its initialization", async () => {
  await withPair(async root => {
    const program = await loadNodeProgram(join(root, programProfile(kind).core), kind);
    expect(programKind(program.module)).toBe(kind);
    if (!program.linkPlan) throw new Error("Node loader lost the paired link plan");
    expect(await initializedValue(program.linkPlan)).toBe(42);
  });
});

test("SpiderMonkey refuses another core, a missing side, and a mismatched side", async () => {
  await withPair(async root => {
    const path = join(root, programProfile(kind).core);
    await expect(loadNodeProgram(path, "quickjs")).rejects.toThrow("Selected quickjs core declares spidermonkey");
    rmSync(join(root, programProfile(kind).side));
    await expect(loadNodeProgram(path, kind)).rejects.toThrow("spidermonkey-engine.wasm");
    writeFileSync(join(root, programProfile(kind).side), quickjsPair("jsc").side);
    await expect(loadNodeProgram(path, kind)).rejects.toThrow("Invalid spidermonkey companion");
  });
});

test("Node engine-qualified child paths select SpiderMonkey without replacing /bin/bun", async () => {
  const browser = new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0));
  const module = await prepareProgram({ kind, ...quickjsPair(kind) });
  const broker = new NodeProcessBroker({ module: browser, engines: { spidermonkey: module }, launch() { throw new Error("unexpected launch"); } });
  try {
    expect((await broker.registry.resolve("/bin/bun")).module).toBe(browser);
    for (const command of ["bun", "node", "nodejs"]) {
      expect((await broker.registry.resolve(`/opt/bun/spidermonkey/bin/${command}`)).module).toBe(module);
    }
    await expect(broker.registry.resolve("/opt/bun/jsc/bin/bun")).rejects.toMatchObject({ code: "ENOENT" });
  } finally { await broker.dispose(); }
});

async function withBrowserPair(run: (requests: string[]) => Promise<void>, side = true) {
  const pair = quickjsPair(kind);
  const original = new Map<string, PropertyDescriptor | undefined>();
  const requests: string[] = [];
  const files = new Map([["/bun-spidermonkey.wasm", pair.core]]);
  if (side) files.set("/spidermonkey-engine.wasm", pair.side);
  const builds = Object.fromEntries(Array.from(files, ([path, bytes]) => [path.slice(1), new Bun.CryptoHasher("sha256").update(bytes).digest("hex")]));
  // Include the expected identity even when the server lacks the companion.
  builds["spidermonkey-engine.wasm"] ??= new Bun.CryptoHasher("sha256").update(pair.side).digest("hex");
  const fetchFile = Object.assign(async (input: Parameters<typeof fetch>[0]) => {
    const path = new URL(String(input)).pathname;
    requests.push(path);
    const bytes = files.get(path);
    return bytes ? new Response(bytes, { headers: { "content-type": "application/wasm" } }) : new Response(null, { status: 404 });
  }, { preconnect: fetch.preconnect });
  const globals = { location: new URL("https://spidermonkey.test/"), __bunwasmBuilds: builds, fetch: fetchFile, caches: undefined };
  for (const [key, value] of Object.entries(globals)) {
    original.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  try { await run(requests); }
  finally {
    for (const [key, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

test("browser selection admits only the engine kind, not the interpreter tier label", () => {
  expect(isEngine(kind)).toBe(true);
  expect(isEngine("spidermonkey-pbl")).toBe(false);
  expect(isEngine("spidermonkey-interp")).toBe(false);
  for (const engine of ["quickjs", "jsc", "browser"]) expect(isEngine(engine)).toBe(true);
});

test("browser loader verifies both SpiderMonkey files and preserves the executable pair", async () => {
  await withBrowserPair(async requests => {
    const loaded = await loadWasm("https://spidermonkey.test/bun-spidermonkey.wasm", () => {});
    expect(programKind(loaded.module)).toBe(kind);
    expect(loaded.build).not.toBeNull();
    const pair = quickjsPair(kind);
    expect(loaded.size).toBe(pair.core.length + pair.side.length);
    const source = programLinkPlan(loaded.module);
    if (!source) throw new Error("Browser loader lost the paired link plan");
    expect(await initializedValue(source)).toBe(42);
    expect(requests).toEqual(["/bun-spidermonkey.wasm.gz", "/bun-spidermonkey.wasm", "/spidermonkey-engine.wasm.gz", "/spidermonkey-engine.wasm"]);
  });
});

test("browser loader reports a missing SpiderMonkey companion rather than falling back", async () => {
  await withBrowserPair(async () => {
    const error = await loadWasm("https://spidermonkey.test/bun-spidermonkey.wasm", () => {}).catch(error => error);
    expect(error).toBeInstanceOf(WasmMissing);
    expect(String(error)).toContain("spidermonkey-engine.wasm: HTTP 404");
  }, false);
});


test("Node concurrent SpiderMonkey children keep separate tiers on one paired module", async () => {
  const files = { kind, ...quickjsPair(kind) } as const;
  const module = await prepareProgram(files);
  const observed: unknown[] = [], errors: unknown[] = [];
  const messages: WorkerProcessMessage[] = [];
  const ambient = process.env.BUN_WASM_SPIDERMONKEY_TIER;
  const broker = new NodeProcessBroker({ module, engines: { spidermonkey: module },
    onError: error => errors.push(error),
    launch(context, transport) {
      expect(context.module).toBe(module);
      markStarted(workerProcessState(transport).signals.outcome);
      const worker = new Worker(new URL("../web/tests/fixtures/spidermonkey-tier-worker.ts", import.meta.url), {
        workerData: { module: context.module, files, env: context.request.env },
      });
      worker.on("message", message => observed.push(message));
      return worker;
    },
  });
  const host = createNodeProcess({ transport: broker.root,
    postMessage: message => messages.push(structuredClone(message)),
    finish(): never { throw new Error("unexpected root exit"); },
  });
  try {
    const children = ["interp", "pbl"].map(tier => host.client.spawn(host.client.pid, {
      executable: "/bin/bun", argv: ["bun"], cwd: "/", job: 0, fds: [],
      env: { BUN_WASM_SPIDERMONKEY_TIER: tier },
    }));
    await Promise.all(messages.splice(0).map(message => broker.broker.handle(message, host.client.pid)));
    const results = await Promise.all(children.map(pid => broker.supervisor.waitForExit(host.client.pid, pid)));
    expect(results.map(result => result.status)).toEqual([0, 0]);
    expect(observed).toHaveLength(2);
    expect(observed).toContainEqual({ tier: "interp", kind, value: 42 });
    expect(observed).toContainEqual({ tier: "pbl", kind, value: 42 });
    expect(errors).toEqual([]);
    expect(process.env.BUN_WASM_SPIDERMONKEY_TIER).toBe(ambient);
  } finally { host.dispose(); await broker.dispose(); }
});


test("Node CLI executes a tiny paired core and validates every explicit engine path", async () => {
  await withPair(async root => {
    const core = join(root, programProfile(kind).core);
    const args = ["--disable-warning=ExperimentalWarning", new URL("../web/scripts/node-host.ts", import.meta.url).pathname, "--wasm", core];
    const options = { encoding: "utf8", timeout: 10_000, env: { ...process.env, BUN_WASM_SCRATCH_ROOT: root } } as const;
    const baseline = spawnSync("node", args, options);
    expect(baseline.error).toBeUndefined();
    expect(baseline.status, baseline.stderr).toBe(0);
    const missing = join(root, "missing-spidermonkey.wasm");
    const explicit = spawnSync("node", args.concat(["--engine", `spidermonkey=${missing}`]), options);
    expect(explicit.error).toBeUndefined();
    expect(explicit.status).not.toBe(0);
    expect(explicit.stderr).toContain("missing-spidermonkey.wasm");
  });
});
