import { afterEach, expect, test } from "bun:test";
import { createRuntime, type FilesystemWatchEvent, type WatchResyncReason } from "waffle";
import { deferred, filesystem, filesystemFixture, models } from "./ui-model-helpers";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
});

const fsWorkerUrl = new URL(import.meta.resolve("waffle/workers/fs"));

async function withRuntime<T>(run: (runtime: ReturnType<typeof createRuntime>) => Promise<T>): Promise<T> {
  const runtime = createRuntime({
    filesystem: { mode: "memory" },
    workers: { fs: fsWorkerUrl },
  });
  try {
    return await run(runtime);
  } finally {
    await runtime.dispose();
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for watch condition");
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

test("runtime.filesystem.watch delivers scoped relative paths, serializes async callbacks, and joins dispose()", async () => {
  await withRuntime(async (runtime) => {
    await runtime.filesystem.mkdirp("/home/user/app/src");
    await runtime.filesystem.mkdirp("/home/user/other");
    const seen: string[] = [];
    const resyncs: WatchResyncReason[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const watch = runtime.filesystem.watch("/home/user/app", {
      recursive: true,
      onEvents: async (events: readonly FilesystemWatchEvent[]) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await new Promise<void>((resolve) => setTimeout(resolve, 15));
          for (const event of events) seen.push(event.name);
        } finally {
          inFlight--;
        }
      },
      onResync: (reason) => {
        resyncs.push(reason);
      },
    });
    await watch.ready;

    await runtime.filesystem.writeFile("/home/user/other/ignored.ts", "ignore");
    await runtime.filesystem.writeFile("/home/user/app/src/App.tsx", "export const a = 1;\n");
    await runtime.filesystem.writeFile("/home/user/app/src/New.ts", "export const b = 2;\n");

    await waitFor(() => seen.includes("src/App.tsx") && seen.includes("src/New.ts"));
    expect(seen.some((name) => name.includes("ignored"))).toBe(false);
    expect(maxInFlight).toBe(1);
    expect(resyncs).toEqual([]);

    await watch.dispose();
    const countAfterDispose = seen.length;
    await runtime.filesystem.writeFile("/home/user/app/src/After.ts", "after");
    await new Promise<void>((resolve) => setTimeout(resolve, 40));
    expect(seen.length).toBe(countAfterDispose);
  });
});

test("rebind({ reconcile: false }) suppresses synthetic resync and preserves live watch across reset with epoch fencing", async () => {
  await withRuntime(async (runtime) => {
    await runtime.filesystem.mkdirp("/home/user/app/src");
    const applied: Array<{ epoch: number; name: string }> = [];
    const resyncs: WatchResyncReason[] = [];
    let workspaceEpoch = 0;
    const gate = Promise.withResolvers<void>();
    let enteredPreReset = false;

    const watch = runtime.filesystem.watch("/home/user/app", {
      recursive: true,
      onEvents: async (events) => {
        const epoch = workspaceEpoch;
        if (events.some((event) => event.name === "src/before.ts")) {
          enteredPreReset = true;
          await gate.promise;
        }
        if (epoch !== workspaceEpoch) return;
        for (const event of events) applied.push({ epoch, name: event.name });
      },
      onResync: (reason) => {
        resyncs.push(reason);
      },
    });
    await watch.ready;

    await runtime.filesystem.writeFile("/home/user/app/src/before.ts", "old");
    await waitFor(() => enteredPreReset);

    // Simulate same-runtime workspace reset: advance epoch, suppress synthetic resync on rebind, release stale work.
    workspaceEpoch++;
    const rebind = watch.rebind({ reconcile: false });
    gate.resolve();
    await rebind;
    expect(resyncs).toEqual([]);
    expect(applied.some((item) => item.name === "src/before.ts")).toBe(false);

    await runtime.filesystem.writeFile("/home/user/app/src/after.ts", "new");
    await waitFor(() => applied.some((item) => item.name === "src/after.ts"));
    expect(applied.every((item) => item.epoch === workspaceEpoch)).toBe(true);

    // Explicit reconcile: true emits one "reconnected" resync.
    await watch.rebind({ reconcile: true });
    await waitFor(() => resyncs.includes("reconnected"));
    expect(resyncs).toEqual(["reconnected"]);

    await watch.dispose();
  });
});

test("aborting a watch epoch prevents a held consumer read from publishing across rebind or teardown", async () => {
  const fixture = filesystemFixture();
  fixture.files.set("/home/user/index.ts", "initial");
  fixture.directories.add("/home/user");

  const page = await models(fixture);
  cleanups.push(page.cleanup);

  let readGate: ReturnType<typeof deferred<void>> | null = null;
  let readStarted: ReturnType<typeof deferred<void>> | null = null;
  const baseFs = filesystem(fixture);
  const gatedFs = {
    ...baseFs,
    async readFile(path: string) {
      const gate = readGate;
      if (gate && path === "/home/user/index.ts") {
        readGate = null;
        readStarted?.resolve();
        await gate.promise;
      }
      return baseFs.readFile(path);
    },
  };

  let changes = 0;
  const editor = new page.PlaygroundEditor(gatedFs, {
    run: async () => {},
    report(err) { throw err; },
    changed() { changes++; },
  });
  await editor.open("/home/user/index.ts");
  expect(editor.view.state.doc.toString()).toBe("initial");

  // Hold a watch sync read across rebind: aborting the old controller fences the stale buffer/file publication.
  await withRuntime(async (runtime) => {
    await runtime.filesystem.mkdirp("/home/user");
    let controller = new AbortController();
    const callbacks = new Set<Promise<void>>();
    const watch = runtime.filesystem.watch("/home/user", {
      recursive: true,
      onEvents: (events) => {
        const signal = controller.signal;
        const paths = events.map((event) => event.name).filter(Boolean);
        if (!paths.length) return;
        const work = editor.syncPaths(paths, signal).finally(() => callbacks.delete(work));
        callbacks.add(work);
      },
      onResync: () => {},
    });
    await watch.ready;

    const rebindGate = deferred<void>();
    readGate = rebindGate;
    readStarted = deferred<void>();
    fixture.files.set("/home/user/index.ts", "stale-before-rebind");
    await runtime.filesystem.writeFile("/home/user/index.ts", "stale-before-rebind");
    await readStarted.promise;

    const changesBeforeRebind = changes;
    controller.abort();
    controller = new AbortController();
    const rebind = watch.rebind({ reconcile: false });
    rebindGate.resolve();
    await Promise.allSettled([rebind, ...callbacks]);
    expect(editor.view.state.doc.toString()).toBe("initial");
    expect(changes).toBe(changesBeforeRebind);

    // Hold another read across dispose: teardown aborts, joins the held callback, and blocks stale writes.
    const disposeGate = deferred<void>();
    readGate = disposeGate;
    readStarted = deferred<void>();
    fixture.files.set("/home/user/index.ts", "stale-before-dispose");
    await runtime.filesystem.writeFile("/home/user/index.ts", "stale-before-dispose");
    await readStarted.promise;

    let teardownFinished = false;
    controller.abort();
    const teardown = Promise.allSettled([watch.dispose(), ...callbacks]).then(() => {
      teardownFinished = true;
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    expect(teardownFinished).toBe(false);

    disposeGate.resolve();
    await teardown;
    expect(teardownFinished).toBe(true);
    expect(editor.view.state.doc.toString()).toBe("initial");
    expect(changes).toBe(changesBeforeRebind);
  });
});

test("Sandbox onWatchRebind aborts the previous epoch and waits for held watch callbacks before resolving", async () => {
  const fixture = filesystemFixture();
  const page = await models(fixture);
  cleanups.push(page.cleanup);

  const sandbox = new page.Sandbox("?mode=fast");
  const holdGate = deferred<void>();
  const callbackEntered = deferred<void>();
  let capturedSignal: AbortSignal | undefined;
  let capturedOnEvents: ((events: readonly FilesystemWatchEvent[]) => void | Promise<void>) | undefined;
  let rebindCalls = 0;

  const fakeWatch = {
    ready: Promise.resolve(),
    rebind: async () => { rebindCalls++; },
    dispose: async () => {},
  };
  const fakeWs = {
    fs: {
      ownershipLost: false,
      watch: (_path: string, options: { onEvents: (events: readonly FilesystemWatchEvent[]) => void | Promise<void> }) => {
        capturedOnEvents = options.onEvents;
        return fakeWatch;
      },
    },
    runtime: { disposed: false },
  };
  const fakeEditor = {
    syncPaths: async (_paths: readonly string[], _lease?: unknown, signal?: AbortSignal) => {
      capturedSignal = signal;
      callbackEntered.resolve();
      await holdGate.promise;
    },
  };

  type SandboxInternals = {
    workspace: unknown;
    editorInstance: unknown;
    watch: unknown;
    startWorkspaceWatcher(ws: unknown): unknown;
    initCoordinator(): {
      stop(): void;
      host: { onWatchRebind(opts?: { reconcile?: boolean }): Promise<void> };
    };
  };
  const internals = sandbox as unknown as SandboxInternals;
  internals.workspace = fakeWs;
  internals.editorInstance = fakeEditor;
  internals.watch = internals.startWorkspaceWatcher(fakeWs);

  const coordinator = internals.initCoordinator();
  cleanups.push(async () => { coordinator.stop(); });
  expect(capturedOnEvents).toBeDefined();
  const inFlight = capturedOnEvents?.([{ name: "src/main.ts", type: "change", id: 1n }]);
  await callbackEntered.promise;
  expect(capturedSignal?.aborted).toBe(false);

  let rebindFinished = false;
  const rebind = coordinator.host.onWatchRebind({ reconcile: false }).then(() => {
    rebindFinished = true;
  });
  await new Promise<void>((resolve) => setTimeout(resolve, 25));
  expect(rebindCalls).toBe(1);
  expect(capturedSignal?.aborted).toBe(true);
  expect(rebindFinished).toBe(false);

  holdGate.resolve();
  await Promise.all([inFlight, rebind]);
  expect(rebindFinished).toBe(true);

  // Both a rejected rebind promise and a synchronous throw must drain held callbacks before propagating.
  for (const syncThrow of [false, true]) {
    const rejectError = new Error(syncThrow ? "watch rebind threw synchronously" : "watch rebind failed");
    fakeWatch.rebind = () => {
      rebindCalls++;
      if (syncThrow) throw rejectError;
      return Promise.reject(rejectError);
    };
    const holdGate2 = deferred<void>();
    const callbackEntered2 = deferred<void>();
    fakeEditor.syncPaths = async (_paths: readonly string[], _lease?: unknown, signal?: AbortSignal) => {
      capturedSignal = signal;
      callbackEntered2.resolve();
      await holdGate2.promise;
    };
    const inFlight2 = capturedOnEvents?.([{ name: "src/other.ts", type: "change", id: syncThrow ? 3n : 2n }]);
    await callbackEntered2.promise;

    let rebindSettled = false;
    const failingRebind = coordinator.host.onWatchRebind({ reconcile: false }).then(
      () => { rebindSettled = true; return null; },
      (error: unknown) => { rebindSettled = true; return error; },
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    expect(rebindSettled).toBe(false);

    holdGate2.resolve();
    const [, caught] = await Promise.all([inFlight2, failingRebind]);
    expect(rebindSettled).toBe(true);
    expect(caught).toBe(rejectError);
  }
});
