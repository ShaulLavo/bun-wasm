import { quickjsPair } from "./quickjs-plan-fixture.ts";
import { prepareProgram } from "../../src/assets.ts";
import { processRuntimeFixture } from "../../web/tests/process-runtime-fixture";
import { networkPathScopeFixture, socketDirectoryFixture } from "../../web/tests/socket-runtime-fixture";
import { outcomeWord } from "waffle/adapter/host";
import { afterEach, expect, spyOn, test } from "bun:test";
import type { Runtime, ProcessService } from "waffle";
import type { GuestLauncher, ProgramDefinition } from "waffle/programs";
import type { ProcessRuntime } from "../../src/process-runtime.js";
import { FilesystemClient } from "waffle/adapter/host";
import { MemoryBackend } from "waffle/adapter/host";
import { FilesystemService } from "waffle/adapter/host";
import { createFilesystemConnection, FilesystemError } from "waffle/adapter/host";
import { installBunAdapters as installReal, BunWasmExecutableConflictError } from "../../src/bun-adapter.js";
import type { BunAdapterOptions } from "../../src/index.js";
import { runtimeSharedObjectRoute } from "../../web/src/shared-objects/runtime.js";
import { packageService } from "../../src/package-continuation-installation.js";
import { PACKAGE_ADAPTER, PACKAGE_CONTINUATION } from "../../src/package-continuation-binding.js";
const workerUrl = "https://example.test/worker.js";
const notificationWorkerUrl = "https://example.test/notification-worker.js";
type FixtureOptions = Omit<BunAdapterOptions, "workerUrl" | "notificationWorkerUrl"> & { workerUrl?: string | URL; notificationWorkerUrl?: string | URL };
const installBunAdapters = (runtime: ProcessRuntime, options: FixtureOptions = {}) => installReal(runtime, { workerUrl, notificationWorkerUrl, ...options });


const module = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
function fixture() {
  const adapters = new Map<string, GuestLauncher>();
  const hostAdapters = new Set<string>();
  const programs = new Map<string, ProgramDefinition>();
  const files = new Map<string, Uint8Array>();
  const directories = new Set(["/"]);
  const removed: string[] = [];
  function register<T>(kind: string, entries: Map<string, T>, name: string, value: T) {
    if (entries.has(name)) throw new Error(`Already registered: ${name}`);
    entries.set(name, value);
    return () => { if (entries.get(name) === value) { entries.delete(name); removed.push(`${kind}:${name}`); } };
  }
  const networkOwner = processRuntimeFixture({});
  const runtime = {
    network: () => networkOwner.network(),
    registerAdapter: (name: string, value: GuestLauncher) => register("adapter", adapters, name, value),
    registerHostAdapter: (name: string, value: GuestLauncher) => {
      const unregister = register("adapter", adapters, name, value);
      hostAdapters.add(name);
      return () => { unregister(); hostAdapters.delete(name); };
    },
    registerProgram: (name: string, value: ProgramDefinition) => register("program", programs, name, value),
    filesystem: {
      directoryHandle: socketDirectoryFixture,
      lookup: async (path: string) => files.has(path) ? { kind: "file" } : directories.has(path) ? { kind: "dir" } : undefined,
      readFile: async (path: string) => files.get(path),
      writeFile: async (path: string, bytes: Uint8Array, mode?: { exclusive?: boolean }) => {
        if (mode?.exclusive && (files.has(path) || directories.has(path))) throw new FilesystemError(20);
        files.set(path, new Uint8Array(bytes));
      },
      mkdirp: async (path: string) => { directories.add(path); },
      remove: async (path: string) => files.delete(path),
      drain: async () => {},
      resolvePath: async () => ({ path: "/", kind: "dir" }),
      fork: () => {
        const backend = new MemoryBackend();
        backend.execute = (operation, args, bytes) => {
          const path = args[0] as string;
          switch (operation) {
            case "writeFile": return runtime.filesystem.writeFile(path, bytes!, { exclusive: args[2] === true });
            case "mkdirp": return runtime.filesystem.mkdirp(path);
            case "lookup": return runtime.filesystem.lookup(path);
            case "readFile": return runtime.filesystem.readFile(path);
            case "remove": return runtime.filesystem.remove(path);
            default: throw new Error(`Unexpected fixture operation: ${operation}`);
          }
        };
        const service = new FilesystemService(backend);
        const connection = createFilesystemConnection();
        cleanups.push(() => { service.dispose(); connection.server.port.close(); connection.client.port.close(); });
        service.connect(connection.server);
        return connection.client;
      },
    },
  } as unknown as Runtime;
  return { runtime, adapters, hostAdapters, programs, files, directories, removed };
}

test("install provisions /bin/bun and owns registrations without reserving a Runtime root", async () => {
  const f = fixture();
  const install = await installBunAdapters(f.runtime);
  expect(Array.from(f.adapters.keys())).toEqual([PACKAGE_ADAPTER, "bun:quickjs", "bun:jsc", "bun:browser"]);
  expect(Array.from(f.hostAdapters)).toEqual([PACKAGE_ADAPTER]);
  expect(Array.from(f.programs.keys())).toEqual([PACKAGE_CONTINUATION, "/bin/bun", "/bin/node", "/bin/nodejs"]);
  expect(f.programs.get("/bin/bun")?.adapter).toBe("bun:browser");
  expect(f.directories.has("/bin")).toBe(true);
  expect(f.files.has("/bin/bun")).toBe(true);
  expect(f.files.has("/bin/nodejs")).toBe(true);
  expect(f.programs.get("/bin/nodejs")?.adapter).toBe("bun:browser");
  install.dispose();
  expect(Array.from(f.adapters.keys())).toEqual([PACKAGE_ADAPTER]);
  expect(f.programs.size).toBe(0);
  expect(f.files.has("/bin/bun")).toBe(true);
});

test("concurrent and duplicate installs reject; disposal unregisters once and permits reinstall", async () => {
  const f = fixture();
  const pending = installBunAdapters(f.runtime);
  await expect(installBunAdapters(f.runtime)).rejects.toThrow("already installed");
  const first = await pending;
  await expect(installBunAdapters(f.runtime)).rejects.toThrow("already installed");
  first.dispose(); first.dispose();
  expect(f.removed.length).toBe(7);
  const second = await installBunAdapters(f.runtime);
  first.dispose();
  expect(f.adapters.size).toBe(4);
  second.dispose();
});

test("failed registration rolls back only this installation", async () => {
  const f = fixture();
  const existing = { adapter: "another", module, cooperative: true } as const;
  f.programs.set("/bin/bun", existing);
  await expect(installBunAdapters(f.runtime)).rejects.toThrow("Already registered: /bin/bun");
  expect(f.adapters.size).toBe(0);
  expect(f.hostAdapters.size).toBe(0);
  expect(f.programs.get("/bin/bun")).toBe(existing);
  expect(f.files.size).toBe(0);
  f.programs.delete("/bin/bun");
  (await installBunAdapters(f.runtime)).dispose();
});

test("a private marker failure rolls back the service and earlier created files", async () => {
  const f = fixture();
  const write = f.runtime.filesystem.writeFile;
  f.runtime.filesystem.writeFile = async (path, bytes, mode) => {
    if (path === PACKAGE_CONTINUATION) throw new FilesystemError(29);
    return write(path, bytes, mode);
  };
  await expect(installBunAdapters(f.runtime)).rejects.toMatchObject({ errno: 29 });
  expect(f.adapters.size).toBe(0);
  expect(f.programs.size).toBe(0);
  expect(f.files.size).toBe(0);
  f.runtime.filesystem.writeFile = write;
  (await installBunAdapters(f.runtime)).dispose();
  expect(Array.from(f.adapters.keys())).toEqual([PACKAGE_ADAPTER]);
});

test("installation requires the notification helper worker", async () => {
  const f = fixture();
  await expect(installBunAdapters(f.runtime, { notificationWorkerUrl: "" })).rejects.toThrow("notificationWorkerUrl is required");
  expect(f.adapters.size).toBe(0);
});

test("every engine forwards to the production process worker", async () => {
  const f = fixture();
  const install = await installBunAdapters(f.runtime, { module });
  const launches: Parameters<ProcessService["launchWorker"]>[1][] = [];
  const releases: number[] = [];
  const acquire = f.runtime.filesystem.directoryHandle.bind(f.runtime.filesystem);
  const directory = spyOn(f.runtime.filesystem, "directoryHandle").mockImplementation(async path => {
    const lease = await acquire(path);
    const index = releases.length;
    releases.push(0);
    return { handle: lease.handle, release() { releases[index] = (releases[index] ?? 0) + 1; lease.release(); } };
  });
  const service = {
    networkPathScope: networkPathScopeFixture,
    launchWorker(_context: unknown, options: Parameters<ProcessService["launchWorker"]>[1]) { launches.push(options); return { terminate() {} }; },
  };
  try {
    const context = { outcome: outcomeWord(), registerRevocation: () => () => {}, module, request: { executable: "/bin/bun", argv: ["bun", "-e", "0"], env: { PATH: "/bin" }, cwd: "/" } };
    for (const [name, launch] of f.adapters) {
      if (name === PACKAGE_ADAPTER) continue;
      await launch(context as never, service as never);
      expect(launches.at(-1)).toMatchObject({ worker: workerUrl, notificationWorker: notificationWorkerUrl, request: { engine: name.slice(4), module, args: ["bun", "-e", "0"], env: { BUNWASM_EXEC_PATH: "/bin/bun", PATH: "/bin" } } });
      expect(directory).toHaveBeenLastCalledWith("/");
      expect(releases.at(-1)).toBe(0);
      launches.at(-1)?.cleanup?.();
      launches.at(-1)?.cleanup?.();
      expect(releases.at(-1)).toBe(1);
    }
    const load = f.programs.get("/bin/bun")!.module as () => Promise<WebAssembly.Module>;
    expect(await load()).toBe(module);
    expect(directory).toHaveBeenCalledTimes(f.adapters.size - 1);
  } finally {
    for (const launched of launches) launched.cleanup?.();
    directory.mockRestore();
    install.dispose();
  }
});

test("caller can choose canonical aliases or keep program registration separately owned", async () => {
  const f = fixture();
  const install = await installBunAdapters(f.runtime, { executables: ["/opt/bun/browser"], engine: "browser" });
  expect(f.programs.get("/opt/bun/browser")?.adapter).toBe("bun:browser");
  expect(f.files.has("/opt/bun/browser")).toBe(true);
  expect(f.programs.has("/bin/bun")).toBe(false);
  install.dispose();
  (await installBunAdapters(f.runtime, { executables: [] })).dispose();
});

test("provided guest module loads without fetching", async () => {
  const f = fixture();
  const install = await installBunAdapters(f.runtime, { module, fetch: async () => { throw new Error("unexpected download"); } });
  try { expect(await (f.programs.get("/bin/bun")!.module as () => Promise<WebAssembly.Module>)()).toBe(module); }
  finally { install.dispose(); }
});

function programLoader(f: ReturnType<typeof fixture>, path: string) {
  const entry = f.programs.get(path);
  if (typeof entry?.module !== "function") throw new Error(`Missing lazy program ${path}`);
  return entry.module;
}

test("paired executable aliases share one page preparation and loading promise", async () => {
  const f = fixture();
  const pair = quickjsPair();
  const describe = (url: string, bytes: Uint8Array) => ({ url, bytes: bytes.length, sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex") });
  const asset = { kind: "quickjs", core: describe("https://alias.test/core", pair.core), side: describe("https://alias.test/side", pair.side) } as const;
  const requests: string[] = [];
  const installed = await installBunAdapters(f.runtime, { engine: "quickjs", asset, fetch: async url => {
    requests.push(url);
    return new Response(url === asset.core.url ? pair.core : pair.side);
  } });
  try {
    const bun = programLoader(f, "/opt/bun/quickjs/bin/bun");
    const node = programLoader(f, "/opt/bun/quickjs/bin/node");
    expect(node).toBe(bun);
    const first = bun();
    expect(node()).toBe(first);
    const module = await first;
    expect(await programLoader(f, "/opt/bun/quickjs/bin/nodejs")()).toBe(module);
    expect(requests).toEqual([asset.core.url, asset.side.url]);
  } finally { installed.dispose(); }
});

test("aliases retry one rejected load together instead of retaining its rejection", async () => {
  const f = fixture();
  const bytes = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
  const core = { url: "https://alias.test/single", bytes: bytes.length, sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex") };
  let requests = 0;
  const installed = await installBunAdapters(f.runtime, { asset: { kind: "single", core }, fetch: async () => {
    if (++requests === 1) throw new Error("first load failed");
    return new Response(bytes);
  } });
  try {
    const bun = programLoader(f, "/bin/bun"), node = programLoader(f, "/bin/node");
    const failed = bun();
    expect(node()).toBe(failed);
    await expect(failed).rejects.toThrow("first load failed");
    const retry = node();
    expect(bun()).toBe(retry);
    expect(await retry).toBeInstanceOf(WebAssembly.Module);
    expect(requests).toBe(2);
  } finally { installed.dispose(); }
});

test("different files and directories produce a typed conflict without overwriting caller data", async () => {
  for (const directory of [false, true]) {
    const f = fixture();
    const original = new Uint8Array([1, 2, 3]);
    if (directory) f.directories.add("/bin/bun");
    else f.files.set("/bin/bun", original);
    await expect(installBunAdapters(f.runtime)).rejects.toBeInstanceOf(BunWasmExecutableConflictError);
    await expect(installBunAdapters(f.runtime)).rejects.toMatchObject({ code: "BUN_WASM_EXECUTABLE_CONFLICT", path: "/bin/bun" });
    expect(f.files.get("/bin/bun")).toBe(directory ? undefined : original);
    expect(f.adapters.size).toBe(0);
    expect(f.programs.size).toBe(0);
  }
});

test("invalid executable names and explicit engines are validated before registrations", async () => {
  const f = fixture();
  for (const name of ["bun", "/", "/bin/../bun", "/bin//bun", "/bin/bun\0"]) {
    await expect(installBunAdapters(f.runtime, { executables: [name] })).rejects.toThrow("absolute and canonical");
  }
  await expect(installBunAdapters(f.runtime, { engine: "quickjs" })).rejects.toThrow("matching guest");
  const install = await installBunAdapters(f.runtime, { engine: "quickjs", module });
  expect(f.programs.get("/opt/bun/quickjs/bin/bun")?.adapter).toBe("bun:quickjs");
  install.dispose();
});

for (const failure of [new FilesystemError(29), Object.assign(new Error("not a filesystem conflict"), { errno: 20 })]) {
  test(`exclusive marker creation preserves unrelated ${failure.message} errors`, async () => {
    const f = fixture();
    f.runtime.filesystem.writeFile = async (_path, _bytes, mode) => {
      expect(mode).toEqual({ exclusive: true });
      throw failure;
    };
    // The service preserves typed errno and normalizes arbitrary backend errors to EIO.
    expect(await installBunAdapters(f.runtime).catch(error => error)).toMatchObject({ errno: 29 });
    expect(f.adapters.size).toBe(0);
    expect(f.programs.size).toBe(0);
    expect(f.files.size).toBe(0);
  });
}

test("resolving an exclusive marker race never consumes a shared drain error", async () => {
  const f = fixture();
  const failure = new FilesystemError(29);
  const winner = new TextEncoder().encode("bun-wasm registered executable\n");
  f.runtime.filesystem.writeFile = async path => {
    f.files.set(path, winner);
    throw new FilesystemError(20);
  };
  f.runtime.filesystem.drain = async () => { throw failure; };
  const install = await installBunAdapters(f.runtime);
  try {
    expect(f.files.get("/bin/bun")).toBe(winner);
    await expect(f.runtime.filesystem.drain()).rejects.toBe(failure);
  } finally { install.dispose(); }
  expect(Array.from(f.adapters.keys())).toEqual([PACKAGE_ADAPTER]);
  expect(f.programs.size).toBe(0);
});

for (const conflict of [false, true]) {
  test(`installer disposes its borrowed filesystem client after ${conflict ? "failure" : "success"}`, async () => {
    const f = fixture();
    if (conflict) f.files.set("/bin/bun", new Uint8Array([1]));
    const dispose = spyOn(FilesystemClient.prototype, "dispose");
    try {
      if (conflict) await expect(installBunAdapters(f.runtime)).rejects.toBeInstanceOf(BunWasmExecutableConflictError);
      else (await installBunAdapters(f.runtime)).dispose();
      expect(dispose).toHaveBeenCalledTimes(1);
    } finally { dispose.mockRestore(); }
  });
}

for (const engine of ["quickjs", "jsc", "browser", "spidermonkey"] as const) test(`default ${engine} nodejs registration uses its selected module`, async () => {
  const f = fixture();
  const selected = engine === "browser" ? module : await prepareProgram({ kind: engine, ...quickjsPair(engine) });
  const installed = await installBunAdapters(f.runtime, { engine, module: selected });
  try {
    const bin = engine === "browser" ? "/bin" : `/opt/bun/${engine}/bin`;
    const program = f.programs.get(`${bin}/nodejs`);
    expect(program?.adapter).toBe(`bun:${engine}`);
    expect(f.files.has(`${bin}/nodejs`)).toBe(true);
    if (typeof program?.module !== "function") throw new Error("Expected lazy module registration");
    expect(await program.module()).toBe(selected);
  } finally { installed.dispose(); }
});

for (const engine of ["hermes", "unknown"]) test(`removed or unknown ${engine} engine is rejected before registration`, async () => {
  const f = fixture();
  // Runtime input deliberately bypasses TypeScript without claiming a supported Engine.
  const options = { module, workerUrl: "worker.js", notificationWorkerUrl: "notify.js", engine: "browser" as const };
  Reflect.set(options, "engine", engine);
  await expect(installBunAdapters(f.runtime, options)).rejects.toThrow(`Unknown Bun engine: ${engine}`);
  expect(f.adapters.size).toBe(0);
  expect(f.programs.size).toBe(0);
});

test("installing the adapters alone installs no shared-object service", async () => {
  const f = fixture();
  const install = await installBunAdapters(f.runtime);
  try { expect(runtimeSharedObjectRoute(f.runtime as unknown as Runtime)).toBeUndefined(); }
  finally { install.dispose(); }
});


test("SpiderMonkey installation requires explicit matching guest bytes and registers its adapter only on opt-in", async () => {
  const f = fixture();
  await expect(installBunAdapters(f.runtime, { engine: "spidermonkey" })).rejects.toThrow("matching guest");
  expect(f.adapters.size).toBe(0);
  const selected = await prepareProgram({ kind: "spidermonkey", ...quickjsPair("spidermonkey") });
  const installed = await installBunAdapters(f.runtime, { engine: "spidermonkey", module: selected });
  try {
    expect(Array.from(f.adapters.keys())).toEqual([PACKAGE_ADAPTER, "bun:quickjs", "bun:jsc", "bun:browser", "bun:spidermonkey"]);
    expect(f.files.has("/bin/bun")).toBe(false);
    const program = f.programs.get("/opt/bun/spidermonkey/bin/bun");
    if (typeof program?.module !== "function") throw new Error("Expected lazy SpiderMonkey registration");
    expect(await program.module()).toBe(selected);
  } finally { installed.dispose(); }
  const wrong = await installBunAdapters(f.runtime, { engine: "spidermonkey", module });
  try {
    const program = f.programs.get("/opt/bun/spidermonkey/bin/bun");
    if (typeof program?.module !== "function") throw new Error("Expected lazy SpiderMonkey registration");
    await expect(program.module()).rejects.toThrow("Selected spidermonkey core declares single");
  } finally { wrong.dispose(); }
});

test("continuation target leases survive another consumer's disposal and failed installation", async () => {
  const f = fixture();
  const page = packageService(f.runtime);
  page.commit();
  const target = f.programs.get(PACKAGE_CONTINUATION);
  const installed = await installBunAdapters(f.runtime);
  installed.dispose();
  expect(f.programs.get(PACKAGE_CONTINUATION)).toBe(target);
  f.programs.set("/bin/bun", { adapter: "another", module, cooperative: true });
  await expect(installBunAdapters(f.runtime)).rejects.toThrow("Already registered");
  expect(f.programs.get(PACKAGE_CONTINUATION)).toBe(target);
  page.dispose(); page.dispose();
  expect(f.programs.has(PACKAGE_CONTINUATION)).toBe(false);
  expect(f.adapters.has(PACKAGE_ADAPTER)).toBe(true);
});

test("an uncommitted consumer's rollback cannot remove another pending target lease", () => {
  const f = fixture();
  const first = packageService(f.runtime);
  const second = packageService(f.runtime);
  first.rollback();
  expect(f.programs.has(PACKAGE_CONTINUATION)).toBe(true);
  expect(f.adapters.has(PACKAGE_ADAPTER)).toBe(true);
  second.rollback();
  expect(f.programs.size).toBe(0);
  expect(f.adapters.size).toBe(0);
});

test("repeated rollback cannot forget a newer registration owner", () => {
  const f = fixture();
  const failed = packageService(f.runtime);
  failed.rollback();
  const next = packageService(f.runtime);
  failed.rollback();
  const another = packageService(f.runtime);
  next.rollback();
  expect(f.programs.has(PACKAGE_CONTINUATION)).toBe(true);
  another.rollback();
  expect(f.programs.size).toBe(0);
  expect(f.adapters.size).toBe(0);
});

test("package-manager commands require verified asset.pm or explicit pmAsset/pmUrl/loadPm opt-in", async () => {
  const { BUN_WASM_ASSET } = await import("../../src/assets.ts");
  expect(BUN_WASM_ASSET).not.toBeNull();
  const wasmBytes = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
  const sha256 = new Bun.CryptoHasher("sha256").update(wasmBytes).digest("hex");
  const defaultExpectedPmUrl = BUN_WASM_ASSET!.pm?.url;
  const cases: Array<{ label: string; options: FixtureOptions; expectedPmUrl: string | undefined }> = [
    {
      label: "hash-pinned asset without pm descriptor never loads unverified sibling bun-pm.wasm",
      options: { asset: { kind: "single" as const, core: { url: "https://embed.test/assets/guest.wasm", bytes: wasmBytes.length, sha256 } } },
      expectedPmUrl: undefined,
    },
    {
      label: "hash-pinned asset with wasmUrl mirror still never loads unverified sibling bun-pm.wasm",
      options: {
        asset: { kind: "single" as const, core: { url: "https://embed.test/assets/guest.wasm", bytes: wasmBytes.length, sha256 } },
        wasmUrl: "https://embed.test/assets/bun-browser.wasm.gz?v=1",
      },
      expectedPmUrl: undefined,
    },
    {
      label: "wasmUrl mirroring default BUN_WASM_ASSET preserves pre-split/post-split PM behavior",
      options: { wasmUrl: "https://mirror.test/bun.wasm.gz" },
      expectedPmUrl: defaultExpectedPmUrl,
    },
    {
      label: "explicit pmUrl override without asset.pm opts into URL loading",
      options: {
        asset: { kind: "single" as const, core: { url: "https://embed.test/assets/guest.wasm", bytes: wasmBytes.length, sha256 } },
        pmUrl: "https://cdn.test/custom-pm.wasm",
      },
      expectedPmUrl: "https://cdn.test/custom-pm.wasm",
    },
    {
      label: "explicit pmAsset descriptor loads and verifies PM guest",
      options: {
        asset: { kind: "single" as const, core: { url: "https://embed.test/assets/guest.wasm", bytes: wasmBytes.length, sha256 } },
        pmAsset: { url: "https://cdn.test/verified-pm.wasm", bytes: wasmBytes.length, sha256 },
      },
      expectedPmUrl: "https://cdn.test/verified-pm.wasm",
    },
    {
      label: "verified asset.pm descriptor",
      options: {
        asset: {
          kind: "single" as const,
          core: { url: "https://embed.test/core-hash/bun.wasm.gz", bytes: wasmBytes.length, sha256 },
          pm: { url: "https://embed.test/pm-hash/bun-pm.wasm.gz", bytes: wasmBytes.length, sha256 },
        },
      },
      expectedPmUrl: "https://embed.test/pm-hash/bun-pm.wasm.gz",
    },
    {
      label: "verified asset.pm wins over wasmUrl core override",
      options: {
        asset: {
          kind: "single" as const,
          core: { url: "https://embed.test/core-hash/bun.wasm.gz", bytes: wasmBytes.length, sha256 },
          pm: { url: "https://verified.test/bun-pm.wasm", bytes: wasmBytes.length, sha256 },
        },
        wasmUrl: "https://mirror.test/guest.wasm",
      },
      expectedPmUrl: "https://verified.test/bun-pm.wasm",
    },
    {
      label: "explicit pmUrl mirrors verified asset.pm while keeping hash verification",
      options: {
        asset: {
          kind: "single" as const,
          core: { url: "https://embed.test/core-hash/bun.wasm.gz", bytes: wasmBytes.length, sha256 },
          pm: { url: "https://verified.test/bun-pm.wasm", bytes: wasmBytes.length, sha256 },
        },
        pmUrl: "https://mirror.test/bun-pm.wasm",
      },
      expectedPmUrl: "https://mirror.test/bun-pm.wasm",
    },
    {
      label: "default BUN_WASM_ASSET without overrides",
      options: {},
      expectedPmUrl: defaultExpectedPmUrl,
    },
    {
      label: "explicit BUN_WASM_ASSET without pm",
      options: { asset: BUN_WASM_ASSET! },
      expectedPmUrl: defaultExpectedPmUrl,
    },
  ];
  for (const item of cases) {
    const f = fixture();
    const fetched: string[] = [];
    const launches: Parameters<ProcessService["launchWorker"]>[1][] = [];
    const installed = await installBunAdapters(f.runtime, {
      ...item.options,
      fetch: async url => {
        fetched.push(url);
        return new Response(wasmBytes);
      },
    });
    const service = {
      networkPathScope: networkPathScopeFixture,
      launchWorker(_context: unknown, options: Parameters<ProcessService["launchWorker"]>[1]) {
        launches.push(options);
        return { terminate() {} };
      },
    };
    try {
      const launch = f.adapters.get("bun:browser")!;
      const context = {
        outcome: outcomeWord(),
        registerRevocation: () => () => {},
        module,
        request: { executable: "/bin/bun", argv: ["bun", "install"], env: { PATH: "/bin" }, cwd: "/" },
      };
      await launch(context as never, service as never);
      expect(fetched, item.label).toEqual(item.expectedPmUrl ? [item.expectedPmUrl] : []);
      expect(launches.at(-1)?.request.module, item.label).toBeInstanceOf(WebAssembly.Module);
      if (item.expectedPmUrl) expect(launches.at(-1)?.request.module, item.label).not.toBe(module);
      else expect(launches.at(-1)?.request.module, item.label).toBe(module);
    } finally {
      for (const launched of launches) launched.cleanup?.();
      installed.dispose();
    }
  }
});
