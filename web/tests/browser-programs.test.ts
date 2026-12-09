import { expect, test } from "bun:test";
import { realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createRuntime, type Runtime } from "waffle";
import { basePrograms } from "@waffle-os/base";
import { DescriptorTable, type Stream } from "waffle/adapter/worker";
import { RIGHT_FD_WRITE, RIGHT_POLL_FD_READWRITE } from "../node_modules/waffle/core/rights";
import { createWorkerProcessTransport, type WorkerProcessMessage } from "waffle/adapter/host";
import { WorkerProcessClient } from "waffle/adapter/worker";
import { createRuntimeTerminalCodec } from "waffle/adapter/worker";
import { createWorkerPipeCodec } from "waffle/adapter/worker";
import { BrowserPrograms } from "../src/browser-programs";
import { assertExactHostInterface, packageHostInterface, waffleRuntimeName, waffleRuntimePin } from "../../scripts/waffle-release-inputs";
import { assertWafflePeer } from "../../tests/shell-product/waffle-stage";

const urls = {
  worker: new URL(import.meta.resolve("waffle/workers/preview1")),
  shellWorker: new URL("https://example.test/shell-worker.js"),
  shell: new URL("https://example.test/programs/shell-engine.wasm"),
};

async function packageRoot(entry: string): Promise<string> {
  let directory = dirname(entry);
  while (!(await Bun.file(join(directory, "package.json")).exists())) {
    const parent = dirname(directory);
    if (parent === directory) throw new Error(`Package metadata missing for ${entry}`);
    directory = parent;
  }
  return directory;
}

async function physicalRuntime(name: string, scope: string, runtimeName: string): Promise<string> {
  const root = await packageRoot(Bun.resolveSync(name, scope));
  return installedPackage(runtimeName, join(root, "package.json"));
}

function installedPackage(name: string, scope: string): Promise<string> {
  return realpath(Bun.resolveSync(`${name}/package.json`, scope));
}

async function consumerRoot(runtime: Runtime) {
  const service = await runtime.processes();
  const transport = createWorkerProcessTransport({ pid: runtime.identities.pid(), job: runtime.identities.job(), identity: runtime.identities.buffer });
  transport.data = { filesystem: runtime.filesystem.createIdentity() };
  const output: string[] = [];
  await service.adoptRuntimeRoot(transport, { memory: [], output: (_fd, bytes) => output.push(new TextDecoder().decode(bytes)) });
  const descriptors = new DescriptorTable();
  const write = (chunks: readonly Uint8Array[]) => {
    for (const bytes of chunks) output.push(new TextDecoder().decode(bytes));
    return chunks.reduce((total, bytes) => total + bytes.length, 0);
  };
  const terminal: Stream = { kind: "terminal", read: () => 0, write, tryWrite: write, readiness: () => ({ readable: true, writable: true, hangup: false }) };
  descriptors.openAt(1, terminal, RIGHT_FD_WRITE | RIGHT_POLL_FD_READWRITE, 0n);
  descriptors.inherit(2, descriptors.get(1)!);
  const notices: WorkerProcessMessage[] = [];
  const client = new WorkerProcessClient({
    transport, descriptors,
    codec: createRuntimeTerminalCodec({ descriptors, fallback: createWorkerPipeCodec() }),
    prepareSpawn: () => ({ data: { filesystem: runtime.filesystem.createIdentity() } }),
    postMessage: message => notices.push(message),
  });
  const supervisor = await service.ready();
  async function flush() {
    for (let message = notices.shift(); message; message = notices.shift()) await service.runtimeMessage(message, transport.pid);
  }
  return {
    descriptors, output,
    async access(path: string) {
      const id = supervisor.accessStart(transport.pid, path, "/");
      while (!supervisor.accessReady(transport.pid, id)) await Bun.sleep(1);
      return supervisor.accessTake(transport.pid, id);
    },
    async exec(executable: string, argv: string[], path: string) {
      const child = client.spawn(transport.pid, { executable, argv, env: { PATH: path }, cwd: "/", job: -1, fds: [{ parent: 1, child: 1 }, { parent: 2, child: 2 }] });
      await flush();
      await supervisor.start(child);
      const exit = await supervisor.waitForExit(transport.pid, child);
      client.wait(transport.pid, child);
      await flush();
      return exit;
    },
  };
}

async function disposePrograms(runtime: Runtime | undefined, programs: BrowserPrograms | undefined) {
  try { await runtime?.dispose(); }
  finally { await programs?.dispose(); }
}
function restoreHost(fetch: typeof globalThis.fetch, worker: typeof globalThis.Worker, workers: Set<Worker>) {
  const remaining = workers.size;
  for (const owned of workers) owned.terminate();
  globalThis.fetch = fetch;
  globalThis.Worker = worker;
  expect(remaining).toBe(0);
}

async function withPrograms(run: (runtime: Runtime, programs: BrowserPrograms, fetches: string[]) => Promise<void>) {
  const originalFetch = globalThis.fetch;
  const originalWorker = globalThis.Worker;
  const workers = new Set<Worker>();
  globalThis.Worker = new Proxy(originalWorker, { construct(target, args) {
    const worker: unknown = Reflect.construct(target, args);
    if (!(worker instanceof originalWorker)) throw new Error("Invalid native Worker");
    workers.add(worker);
    const terminate = worker.terminate.bind(worker);
    worker.terminate = () => { try { return terminate(); } finally { workers.delete(worker); } };
    return worker;
  } });
  const fetches: string[] = [];
  globalThis.fetch = new Proxy(originalFetch, { apply(target, receiver, args) {
    fetches.push(String(args[0]));
    return Reflect.apply(target, receiver, args);
  } });
  let runtime: Runtime | undefined;
  let programs: BrowserPrograms | undefined;
  try {
    runtime = createRuntime({ filesystem: { mode: "memory" }, workers: { fs: new URL(import.meta.resolve("waffle/workers/fs")) } });
    programs = new BrowserPrograms(runtime, urls);
    await run(runtime, programs, fetches);
  }
  finally {
    await disposePrograms(runtime, programs).finally(() => restoreHost(originalFetch, originalWorker, workers));
  }

}

test("one app install publishes PATH metadata without guest downloads; which and cat execute on its runtime", async () => {
  await withPrograms(async (runtime, programs, fetches) => {
    const first = programs.ready();
    expect(programs.ready()).toBe(first);
    const installed = await first;
    expect(installed.path).toBe("/usr/local/bin:/usr/bin:/bin");
    expect(basePrograms).toHaveLength(35);
    for (const program of basePrograms) expect((await runtime.filesystem.lookup(program.path))?.kind).toBe("file");
    expect(fetches).toEqual([]);
    const root = await consumerRoot(runtime);
    try {
      expect(await root.access("/usr/bin/cat")).toBe(0);
      expect(await root.access("/bin/cat")).toBe(0);
      expect(fetches).toEqual([]);
      expect(await root.exec("/usr/bin/which", ["which", "cat"], installed.path)).toMatchObject({ kind: "exited", code: 0 });
      expect(root.output.join("")).toContain("/usr/bin/cat");
      await runtime.filesystem.writeFile("/hello.txt", "Bun base programs\n");
      expect(await root.exec("/bin/cat", ["cat", "/hello.txt"], installed.path)).toMatchObject({ kind: "exited", code: 0 });
      expect(root.output.join("")).toContain("Bun base programs\n");
      expect(fetches.filter(url => url.endsWith("/cat.wasm"))).toHaveLength(1);
      await programs.dispose();
      expect(await runtime.filesystem.lookup("/usr/bin/cat")).toBeUndefined();
      expect(await runtime.filesystem.lookup("/bin/sh")).toBeUndefined();
      await expect(programs.ready()).rejects.toThrow("closed");
    } finally { root.descriptors.dispose(); }
  });
}, 20_000);

test("conflicting caller programs fail instead of pretending base is installed", async () => {
  await withPrograms(async (runtime, programs) => {
    await runtime.filesystem.mkdirp("/usr/bin");
    await runtime.filesystem.writeFile("/usr/bin/cat", "caller owned");
    const failed = await programs.ready().then(() => () => {}, error => () => { throw error; });
    expect(failed).toThrow("another entry already exists");
    expect(new TextDecoder().decode(await runtime.filesystem.readFile("/usr/bin/cat"))).toBe("caller owned");
    expect(await runtime.filesystem.lookup("/usr/bin/env")).toBeUndefined();
    expect(await runtime.filesystem.lookup("/bin/sh")).toBeUndefined();
  });
});


test("a failed installation is not remembered: the next ready installs again", async () => {
  await withPrograms(async (runtime, programs) => {
    await runtime.filesystem.mkdirp("/usr/bin");
    await runtime.filesystem.writeFile("/usr/bin/cat", "caller owned");
    const failed = await programs.ready().then(() => () => {}, error => () => { throw error; });
    expect(failed).toThrow("another entry already exists");
    await runtime.filesystem.remove("/usr/bin/cat");
    const installed = await programs.ready();
    expect(installed.path.split(":")).toContain("/usr/bin");
    expect(await runtime.filesystem.lookup("/usr/bin/cat")).toBeDefined();
  });
});

test("closing during installation removes its markers and refuses a late ready result", async () => {
  await withPrograms(async (runtime, programs) => {
    const pending = programs.ready();
    const stopped = programs.dispose();
    const failed = await pending.then(() => () => {}, error => () => { throw error; });
    expect(failed).toThrow("closed during installation");
    await stopped;
    expect(await runtime.filesystem.lookup("/usr/bin/cat")).toBeUndefined();
    expect(await runtime.filesystem.lookup("/bin/sh")).toBeUndefined();
  });
});

test("base families, Bash, Bun and relay resolve one physical Waffle package", async () => {
  const expected = waffleRuntimePin;
  // The web package's own alias, resolved from here: the runtime package cannot resolve its own alias, and
  // walking up from it only finds one when the Bun cache happens to sit inside the checkout.
  const physical = await installedPackage("waffle", import.meta.dir);
  // The web package's scoped dependency is the same copy. The root install may hold another copy of the release:
  // CI installs the root and web without a shared store. The web build sends every bare `waffle` and
  // `@waffle-os/runtime` import, including those from the root's src/, to the web app's copy
  // (scripts/browser-build.test.ts). A relative path into the root's node_modules is not redirected.
  expect(await installedPackage(waffleRuntimeName, import.meta.dir)).toBe(physical);
  const baseEntry = Bun.resolveSync("@waffle-os/base", import.meta.dir);
  const baseRoot = await packageRoot(baseEntry);
  await assertPackageRuntime("@waffle-os/base", import.meta.dir, physical, expected);
  for (const name of ["@waffle-os/coreutils", "@waffle-os/findutils", "@waffle-os/grep", "@waffle-os/ripgrep", "@waffle-os/sed"])
    await assertPackageRuntime(name, join(baseRoot, "package.json"), physical, expected);
  await assertPackageRuntime("bash-web", import.meta.dir, physical, expected);
  expect(await physicalRuntime("@waffle-os/relay", import.meta.dir, waffleRuntimeName)).toBe(physical);
});

async function assertPackageRuntime(name: string, scope: string, physical: string, expectedPeer: string) {
  const root = await packageRoot(Bun.resolveSync(name, scope));
  const metadata: unknown = await Bun.file(join(root, "package.json")).json();
  expect(await physicalRuntime(name, scope, waffleRuntimeName)).toBe(physical);
  const runtime = packageHostInterface(await Bun.file(physical).json(), physical);
  assertExactHostInterface(packageHostInterface(metadata, name), runtime, name);
  const peers = metadata && typeof metadata === "object" ? Reflect.get(metadata, "peerDependencies") : undefined;
  assertWafflePeer(peers && typeof peers === "object" ? Reflect.get(peers, waffleRuntimeName) : undefined, expectedPeer, name);
}


test("a shell registration conflict rolls back the app's base installation", async () => {
  await withPrograms(async (runtime, programs) => {
    await runtime.filesystem.mkdirp("/bin");
    await runtime.filesystem.writeFile("/bin/sh", "caller shell");
    const failed = await programs.ready().then(() => () => {}, error => () => { throw error; });
    expect(failed).toThrow();
    expect(new TextDecoder().decode(await runtime.filesystem.readFile("/bin/sh"))).toBe("caller shell");
    expect(await runtime.filesystem.lookup("/usr/bin/cat")).toBeUndefined();
    expect(await runtime.filesystem.lookup("/usr/bin/env")).toBeUndefined();
  });
});
