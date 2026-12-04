import { expect, test } from "bun:test";
import { createRuntime, Errno, VfsErrnoError, type Runtime, type RuntimeOptions } from "waffle";
import type { ExecutableRegistry } from "waffle/adapter/host";
import { ProcessSupervisor } from "waffle/adapter/node";
import { installBunAdapters as installReal, type BunAdapterOptions, BunWasmExecutableConflictError } from "../../src/bun-adapter.js";
const workerUrl = "https://example.test/worker.js";
const notificationWorkerUrl = "https://example.test/notification-worker.js";
const installBunAdapters = (runtime: Runtime, options: Partial<BunAdapterOptions> = {}) => installReal(runtime, { workerUrl, notificationWorkerUrl, ...options });

type Filesystem = Runtime["filesystem"];
type Interceptor = (filesystem: Filesystem, path: string, content: Uint8Array | string, mode: unknown) => Promise<void>;

// Keep Runtime, the filesystem kernel worker, executable admission and process supervisor real.
// A memory root creates no persistent store.
async function withRuntime(run: (runtime: Runtime, registry: () => ExecutableRegistry) => Promise<void>, intercept?: Interceptor) {
  let registry!: ExecutableRegistry;
  const runtime = createRuntime({
    filesystem: { storage: "memory" }, workers: { fs: new URL(import.meta.resolve("waffle/workers/fs")) },
    processHost: options => {
      registry = options.registry;
      return {
        ready: async () => ({}), suspend() {}, async quiesce() {}, async dispose() {},
      } as Awaited<ReturnType<NonNullable<RuntimeOptions["processHost"]>>>;
    },
  });
  try { await run(intercept ? intercepted(runtime, intercept) : runtime, () => registry); }
  finally { await runtime.dispose(); }
}

/** The runtime with `intercept` running before every page `writeFile` the installer makes. */
function intercepted(runtime: Runtime, intercept: Interceptor): Runtime {
  const real = runtime.filesystem;
  const writeFile: Filesystem["writeFile"] = async (path, content, mode) => {
    await intercept(real, path, content, mode);
    return real.writeFile(path, content, mode);
  };
  const filesystem = Object.create(real, { writeFile: { value: writeFile } });
  return Object.create(runtime, { filesystem: { value: filesystem } });
}

test("fresh Runtime installs canonical files and executes through the generic launcher", async () => {
  await withRuntime(async (runtime, getRegistry) => {
    const module = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
    const installation = await installBunAdapters(runtime, { module });
    let supervisor: ProcessSupervisor | undefined;
    try {
      expect(await runtime.filesystem.readFile("/bin/bun")).toBeInstanceOf(Uint8Array);
      await runtime.processes();
      const registry = getRegistry();
      expect(await registry.resolve("/bin/bun")).toMatchObject({ module, adapter: "bun:browser" });
      let launched = 0;
      supervisor = new ProcessSupervisor({ registry, launch(context) {
        launched++;
        expect(context.module).toBe(module);
        expect(context.request.executable).toBe("/bin/bun");
        return { terminate() {} };
      } });
      const root = supervisor.createRoot();
      const pid = supervisor.spawn(root, { executable: "/bin/bun", argv: ["bun"], env: {}, cwd: "/", fds: [], job: 0 });
      await supervisor.start(pid);
      expect(launched).toBe(1);
      supervisor.exit(pid, 23);
      expect(supervisor.wait(root, pid)).toEqual({ kind: "exited", code: 23, status: 23 });
      installation.dispose();
      expect(await runtime.filesystem.readFile("/bin/bun")).toBeInstanceOf(Uint8Array);
      (await installBunAdapters(runtime, { module })).dispose();
    } finally { supervisor?.dispose(); installation.dispose(); }
  });
});

const blockParent: Interceptor = async (filesystem, path) => {
  if (path === "/blocked/bun") await filesystem.writeFile("/blocked", "caller-owned parent file");
};

test("real Runtime rolls back markers after a later filesystem mutation fails", async () => {
  await withRuntime(async runtime => {
    const error = await installBunAdapters(runtime, { executables: ["/bin/bun", "/blocked/bun"] }).catch(error => error);
    // The kernel's ENOTDIR shares errno 20 with WASI's EEXIST; it must surface as itself.
    expect(error).toBeInstanceOf(VfsErrnoError);
    expect(error).toMatchObject({ errno: Errno.ENOTDIR, message: "Not a directory: /blocked" });
    expect(await runtime.filesystem.readFile("/bin/bun")).toBeUndefined();
    expect(new TextDecoder().decode(await runtime.filesystem.readFile("/blocked"))).toBe("caller-owned parent file");
    (await installBunAdapters(runtime)).dispose();
  }, blockParent);
});

test("real Runtime installation never replaces a different existing executable file", async () => {
  await withRuntime(async runtime => {
    await runtime.filesystem.mkdirp("/bin");
    await runtime.filesystem.writeFile("/bin/bun", "caller-owned command");
    const error = await installBunAdapters(runtime).catch(error => error);
    expect(error).toBeInstanceOf(BunWasmExecutableConflictError);
    expect(new TextDecoder().decode(await runtime.filesystem.readFile("/bin/bun"))).toBe("caller-owned command");
  });
});

/** Another writer creates `/bin/bun` between the installer's check and its exclusive create. */
function race(winner: "file" | "directory" | "marker") {
  let raced = false;
  const intercept: Interceptor = async (filesystem, path, content, mode) => {
    if (raced || path !== "/bin/bun" || mode !== "exclusive") return;
    raced = true;
    if (winner === "directory") await filesystem.mkdirp("/bin/bun");
    else await filesystem.writeFile("/bin/bun", winner === "marker" ? content : "concurrent caller-owned command");
  };
  return { intercept, raced: () => raced };
}

function both(...interceptors: Interceptor[]): Interceptor {
  return async (...args) => { for (const intercept of interceptors) await intercept(...args); };
}

for (const winner of ["file", "directory"] as const) {
  test(`real Runtime exclusive installation preserves a concurrent ${winner} winner and rolls back only its own files`, async () => {
    const racing = race(winner);
    await withRuntime(async runtime => {
      const error = await installBunAdapters(runtime, { executables: ["/owned/bun", "/bin/bun"] }).catch(error => error);
      expect(error).toBeInstanceOf(BunWasmExecutableConflictError);
      expect(error).toMatchObject({ code: "BUN_WASM_EXECUTABLE_CONFLICT", path: "/bin/bun" });
      expect(racing.raced()).toBe(true);
      expect(await runtime.filesystem.lookup("/owned/bun")).toBeUndefined();
      expect((await runtime.filesystem.lookup("/bin/bun"))?.kind).toBe(winner === "directory" ? "dir" : "file");
      expect(winner === "file" ? new TextDecoder().decode(await runtime.filesystem.readFile("/bin/bun")) : undefined)
        .toBe(winner === "file" ? "concurrent caller-owned command" : undefined);
      await runtime.filesystem.remove("/bin/bun");
      (await installBunAdapters(runtime)).dispose();
    }, racing.intercept);
  });
}

test("real Runtime shares a concurrent identical marker", async () => {
  const racing = race("marker");
  await withRuntime(async runtime => {
    const installation = await installBunAdapters(runtime);
    try {
      expect(racing.raced()).toBe(true);
      expect(new TextDecoder().decode(await runtime.filesystem.readFile("/bin/bun"))).toBe("bun-wasm registered executable\n");
      expect(await runtime.filesystem.readFile("/bin/node")).toBeInstanceOf(Uint8Array);
    } finally { installation.dispose(); }
  }, racing.intercept);
});

test("real Runtime rollback preserves a concurrent identical marker when a later path fails", async () => {
  const racing = race("marker");
  await withRuntime(async runtime => {
    const error = await installBunAdapters(runtime, { executables: ["/owned/bun", "/bin/bun", "/blocked/bun"] }).catch(error => error);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(BunWasmExecutableConflictError);
    expect(racing.raced()).toBe(true);
    expect(await runtime.filesystem.lookup("/owned/bun")).toBeUndefined();
    expect(new TextDecoder().decode(await runtime.filesystem.readFile("/bin/bun"))).toBe("bun-wasm registered executable\n");
    expect(new TextDecoder().decode(await runtime.filesystem.readFile("/blocked"))).toBe("caller-owned parent file");
  }, both(racing.intercept, blockParent));
});

test("real Runtime installer observes an unawaited page write issued before it", async () => {
  await withRuntime(async runtime => {
    const parent = runtime.filesystem.mkdirp("/bin");
    const pending = runtime.filesystem.writeFile("/bin/bun", "caller-owned queued command");
    await expect(installBunAdapters(runtime)).rejects.toBeInstanceOf(BunWasmExecutableConflictError);
    await Promise.all([parent, pending]);
    expect(new TextDecoder().decode(await runtime.filesystem.readFile("/bin/bun"))).toBe("caller-owned queued command");
    await runtime.filesystem.remove("/bin/bun");
    (await installBunAdapters(runtime)).dispose();
  });
});
