import { expect, test } from "bun:test";
import { createRuntime } from "waffle";
import { type ProgramDefinition } from "waffle/programs";
import { type RuntimeProcessContext } from "waffle/adapter/host";
import type { HostLauncher } from "waffle/adapter/host";
import { DescriptorTable, type Stream } from "waffle/adapter/worker";
import { createProgramShell } from "./fixtures/program-shell.js";
import { createRuntimeTerminalCodec } from "waffle/adapter/worker";
import { createWorkerPipeCodec } from "waffle/adapter/worker";
import { installBunAdapters } from "../../src/bun-adapter.js";
import { PACKAGE_ADAPTER, PACKAGE_CONTINUATION } from "../../src/package-continuation-binding.js";
import { guest } from "../../scripts/fixtures/shared-objects/executor-guest.js";
import { registerPlaygroundBun } from "../../web/src/playground/program-profile.js";
import { SubprocessBroker } from "../../web/src/subprocess-broker.js";
import type { Request } from "./fixtures/package-handoff-worker.js";

const module = guest(0, [
  { namespace: "bun_package_scripts", name: "handoff" },
].concat(["path_open", "fd_close", "fd_renumber", "fd_fdstat_set_rights", "fd_read"].map(name => ({ namespace: "wasi_snapshot_preview1", name })),
  ["dup", "signal", "exec"].map(name => ({ namespace: "runtime_proc", name }))));
const empty = guest(0);
const workerUrl = new URL("./fixtures/package-handoff-worker.ts", import.meta.url).href;
const notificationWorkerUrl = new URL("../../src/notification-worker-entry.ts", import.meta.url).href;

interface Successor {
  context: RuntimeProcessContext;
  aliases: boolean;
  offset: number;
  root: { fd: number; rights: bigint } | undefined;
}
interface Fixture {
  runtime: ReturnType<typeof createRuntime>;
  shell: Awaited<ReturnType<typeof createProgramShell>>;
  successors: Successor[];
  children: RuntimeProcessContext[];
  observations: unknown[];
  reports: unknown[];
  startupFailure: Error;
  admitting: Promise<void>;
  release(): void;
  uninstall(): void;
  reinstall(): Promise<void>;
  start(): ReturnType<Awaited<ReturnType<typeof createProgramShell>>["spawn"]>;
}

function successor(context: RuntimeProcessContext): Successor {
  const high = context.descriptors.get(1_000_003);
  const fds = context.request.fds;
  const alias = fds.find(fd => fd.child !== 1_000_003 && context.descriptors.get(fd.child)?.description === high?.description);
  const root = fds.find(fd => context.descriptors.get(fd.child)?.preopen === "/");
  return { context, aliases: !!alias, offset: high?.resource.kind === "file" ? high.resource.offset : -1,
    root: root ? { fd: root.child, rights: context.descriptors.get(root.child)!.rightsBase } : undefined };
}

type Registration = "package" | "playground" | "broker";
type Installation = { dispose(): void };

async function using(mode: string, run: (f: Fixture) => Promise<void>, held = false, registration: Registration = "package") {
  const runtime = createRuntime({ filesystem: { storage: "memory" }, workers: { fs: new URL(import.meta.resolve("waffle/workers/fs")) } });
  const tables: DescriptorTable[] = [];
  const remove: Array<() => void> = [];
  const installations: Installation[] = [];
  const gate = Promise.withResolvers<void>();
  try {
    const f = await setup({ runtime, tables, remove, mode, held, gate, installations, registration });
    await run(f);
  } finally {
    gate.resolve();
    for (const installed of installations.reverse()) installed.dispose();
    await cleanup(runtime, remove, tables);
  }
}

async function cleanup(runtime: ReturnType<typeof createRuntime>, remove: Array<() => void>, tables: DescriptorTable[]) {
  try { await runtime.dispose(); }
  finally { for (const unregister of remove.reverse()) unregister(); for (const table of tables) table.dispose(); }
}

const successful = ["live", "resizable", "reserved-root", "failed-move"];
for (const mode of successful.concat(["moved-reduced", "closed", "closed-reused", "overwritten", "closed-root-alias"])) {
  test(`executor transfers live descriptions and original root: ${mode}`, async () => using(mode, async f => {
    const child = await f.start();
    const status = await child.exit;
    if (!f.successors.length) throw new Error(JSON.stringify({ status, observations: f.observations, output: f.shell.output }));
    expect(status?.kind).toBe("exited");
    expect(status?.code).toBe(successful.includes(mode) ? 0 : 1);
    expect(f.successors).toHaveLength(1);
    const successor = f.successors[0]!;
    expect(successor.context.generation).toBe(2);
    expect(successor.context.request.fds.some(fd => fd.child === 1_000_003)).toBe(true);
    expect(successor.aliases).toBe(true);
    expect(successor.offset).toBe(2);
    if (mode === "moved-reduced") expect(successor.root).toEqual({ fd: 7, rights: 0n });
    if (["closed", "closed-reused", "overwritten", "closed-root-alias"].includes(mode)) expect(successor.root).toBeUndefined();
    if (successful.includes(mode)) expect(successor.root?.rights).toBeGreaterThan(0n);
    if (mode === "reserved-root") expect(successor.root?.fd).toBe(4);
    expect(f.observations.some(value => !!value && typeof value === "object" && "type" in value && value.type === "handoff-returned")).toBe(false);
    expect(f.children).toHaveLength(successful.includes(mode) ? 1 : 0);
  }), 30_000);
}

test("admission captures private dependencies across uninstall and reinstall", async () => using("live", async f => {
  const starting = f.start();
  await Promise.race([f.admitting, starting.then(child => child.exit).then(exit => { throw new Error(JSON.stringify({ exit, observations: f.observations, output: f.shell.output })); })]);
  f.uninstall();
  f.release();
  const child = await starting;
  expect((await child.exit).code).toBe(0);
  await f.reinstall();
  expect((await (await f.start()).exit).code).toBe(0);
  expect(f.successors).toHaveLength(2);
}, true), 30_000);

for (const mode of ["reexec-gap", "reexec-compact", "late-census"]) {
  test(`handoff preserves restored root and takes a fresh census: ${mode}`, async () => using(mode, async f => {
    const status = await (await f.start()).exit;
    expect(f.successors).toHaveLength(1);
    const next = f.successors[0]!;
    expect(next.context.generation).toBe(mode.startsWith("reexec") ? 3 : 2);
    expect(next.root?.fd).toBe(mode === "reexec-gap" ? 7 : mode === "late-census" ? 11 : 3);
    expect(next.root?.rights).toBeGreaterThan(0n);
    expect(status).toMatchObject({ kind: "exited", code: 0 });
    expect(f.children).toHaveLength(1);
    expect(next.context.request.fds.some(fd => fd.child === 1_000_003)).toBe(true);
    if (mode === "reexec-gap") expect(f.observations).toContainEqual({ type: "original-root-before-commit", generation: 2, fd: 7, preopen: "/" });
    if (mode === "late-census") {
      expect(next.context.request.fds.some(fd => fd.child === 1_000_005)).toBe(true);
      expect(next.context.request.fds.some(fd => fd.child === 4)).toBe(false);
    }
  }), 30_000);
}

test("caught signals return precommit without a successor or shell", async () => using("caught", async f => {
  expect((await (await f.start()).exit).code).toBe(42);
  expect(f.successors).toHaveLength(0);
  expect(f.children).toHaveLength(0);
}), 30_000);

test("missing private registration fails without returning to the caller loop", async () => using("live", async f => {
  f.uninstall();
  expect((await (await f.start()).exit).code).toBe(1);
  expect(f.successors).toHaveLength(0);
  expect(f.children).toHaveLength(0);
  expect(f.shell.output.join("")).toContain("Package continuation installation failed");
  expect(f.observations.some(value => !!value && typeof value === "object" && "type" in value && value.type === "handoff-returned")).toBe(false);
}), 30_000);

test("committed startup failure never returns to the old caller", async () => using("startup-failure", async f => {
  expect((await (await f.start()).exit).code).toBe(126);
  expect(f.successors).toHaveLength(1);
  expect(f.children).toHaveLength(0);
  expect(f.reports).toEqual([f.startupFailure]);
  expect(f.observations.some(value => !!value && typeof value === "object" && "type" in value && value.type === "handoff-returned")).toBe(false);
}), 30_000);

test("file stderr declines the handoff so the guest runs the script itself", async () => using("file-stderr", async f => {
  expect((await (await f.start()).exit).code).toBe(42);
  expect(f.successors).toHaveLength(0);
  expect(f.children).toHaveLength(0);
  expect(f.observations).toContainEqual(expect.objectContaining({ type: "handoff-observation", required: -58 }));
}), 30_000);

for (const mode of ["root", "preview1", "cancelled"]) {
  test(`private binding checks ${mode} before invalid pointers`, async () => using(mode, async f => {
    const result = await (await f.start()).exit;
    expect(result.kind).toBe(mode === "cancelled" ? "signaled" : "exited");
    expect(result.code).toBe(mode === "cancelled" ? 9 : 42);
    expect(f.successors).toHaveLength(0);
    expect(f.children).toHaveLength(0);
    expect(f.observations.filter(value => !!value && typeof value === "object" && "type" in value && value.type === "precommit")).toHaveLength(mode === "cancelled" ? 0 : 1);
  }), 30_000);
}

async function setup({ runtime, tables, remove, mode, held, gate, installations, registration }: {
  runtime: ReturnType<typeof createRuntime>;
  tables: DescriptorTable[];
  remove: Array<() => void>;
  mode: string;
  held: boolean;
  gate: ReturnType<typeof Promise.withResolvers<void>>;
  installations: Installation[];
  registration: Registration;
}) {
  let installed: Installation;

  const admitting = Promise.withResolvers<void>();
  const successors: Successor[] = [];
  const children: RuntimeProcessContext[] = [];
  const observations: unknown[] = [];
  const reports: unknown[] = [];
  const startupFailure = new Error("owned startup failure");
  const owner = { ...runtime,
    registerHostAdapter(name: string, launch: HostLauncher) {
      return runtime.registerHostAdapter(name, observingLauncher(name, launch, { successors, reports, startupFailure, mode }));
    },
    registerProgram(name: string, definition: ProgramDefinition) {
      if (name !== PACKAGE_CONTINUATION || !held || !("module" in definition) || !definition.module) return runtime.registerProgram(name, definition);
      const module = definition.module;
      return runtime.registerProgram(name, { ...definition, module: async () => {
        admitting.resolve();
        await gate.promise;
        return typeof module === "function" ? module() : module;
      } });
    },
  };
  installed = await registerConsumer(owner, registration);
  installations.push(installed);
  remove.push(runtime.registerAdapter("caller", (context, service) => service.launchWorker<Request>(context, {
    worker: workerUrl, request: { module: context.module, engine: "quickjs", slots: "off", net: null, trace: false, mode, args: context.request.argv, env: context.request.env },
    onMessage(message) { observations.push(message); },
  })));
  remove.push(runtime.registerProgram("/caller", { module, adapter: "caller", cooperative: true }));
  remove.push(runtime.registerAdapter("shell", context => {
    children.push(context);
    const phase = context.request.env.npm_lifecycle_event;
    if (!phase) throw new Error("Missing lifecycle phase");
    const command = mode === "lifecycle" && phase !== "build" ? phase : "prepared 'already quoted'";
    const original = mode === "lifecycle" && phase !== "build" ? phase : "original $UNCHANGED";
    expect(context.request.argv).toEqual(["/bin/bash", "-c", command]);
    expect(context.request.env).toEqual({ PATH: "/bin", ACTUAL: "after resolve", EMPTY: "", npm_execpath: "/actual/bun", npm_lifecycle_event: mode === "lifecycle" ? phase : "build", npm_lifecycle_script: original });
    expect(context.descriptors.inheritable()).toEqual([0, 1, 2]);
    const continuing = successors.at(-1);
    const high = continuing?.context.descriptors.get(1_000_003);
    if (continuing && high?.resource.kind === "file") continuing.offset = high.resource.offset;
    if (context.started()) context.exit(0);
    return { terminate() {} };
  }));
  remove.push(runtime.registerProgram("/bin/bash", { module: empty, adapter: "shell", cooperative: true }));
  await runtime.filesystem.writeFile("/caller", "caller");
  await runtime.filesystem.writeFile("/bin/bash", "shell");
  await runtime.filesystem.writeFile("/later", "abcdefgh");
  const shell = await createProgramShell(runtime, tables);
  const input: Stream = { kind: "terminal", read: () => 0, tryRead: () => 0, write: () => 0, readiness: () => ({ readable: true, writable: true, hangup: false }) };
  tables[0]?.openAt(0, input, 2n | (1n << 27n), 0n);
  createRuntimeTerminalCodec({ descriptors: tables[0], fallback: createWorkerPipeCodec() });
  return { runtime, shell, successors, children, observations, reports, startupFailure, admitting: admitting.promise, release: gate.resolve,
    uninstall() { installed?.dispose(); },
    async reinstall() { installed = await registerConsumer(owner, registration); installations.push(installed); },
    async start() { return shell.spawn("/caller", ["caller"], { PATH: "/before" }, [0, 1, 2].map(fd => ({ parent: fd, child: fd })).concat(mode === "reserved-root" ? [{ parent: 0, child: 3 }] : [])); },
  };
}

function observingLauncher(name: string, launch: HostLauncher, observation: Pick<Fixture, "successors" | "reports" | "startupFailure"> & { mode: string }): HostLauncher {
  return (context, service) => {
    if (name === PACKAGE_ADAPTER) observation.successors.push(successor(context));
    const selected = name === PACKAGE_ADAPTER ? { ...context,
      startFailed(error: unknown) { observation.reports.push(error); context.startFailed(error); },
      fail(error: unknown) { observation.reports.push(error); context.fail(error); },
    } : context;
    const selectedService = observation.mode === "startup-failure" && name === PACKAGE_ADAPTER
      ? { ...service, async ready() { throw observation.startupFailure; } } : service;
    return launch(selected, selectedService);
  };
}

async function registerConsumer(runtime: ReturnType<typeof createRuntime>, registration: Registration): Promise<Installation> {
  if (registration === "package") return installBunAdapters(runtime, { module: empty, workerUrl, notificationWorkerUrl });
  if (registration === "playground") return registerPlaygroundBun({ runtime, engine: "browser", module: empty, profile: "split",
    launcher: () => () => { throw new Error("Caller uses the executor fixture"); },
    async loadModule() { throw new Error("Caller uses the executor fixture"); },
  });
  const broker = new SubprocessBroker(workerUrl, runtime);
  try { await broker.ready(); return broker; }
  catch (error) { broker.dispose(); throw error; }
}

for (const registration of ["playground", "broker"] as const) {
  test(`actual ${registration} registration admits the executor's pre/main/post handoff`, async () => using("lifecycle", async f => {
    expect(await f.shell.access(PACKAGE_CONTINUATION)).toBe(0);
    expect((await (await f.start()).exit).code).toBe(0);
    expect(f.successors).toHaveLength(1);
    expect(f.successors[0]?.context.generation).toBe(2);
    expect(f.children.map(child => child.request.env.npm_lifecycle_event)).toEqual(["prebuild", "build", "postbuild"]);
    expect(f.observations.some(value => !!value && typeof value === "object" && "type" in value && value.type === "handoff-returned")).toBe(false);
  }, false, registration), 30_000);
}

for (const registration of ["playground", "broker"] as const) {
  test(`${registration} marker conflict rolls back registrations and permits a fresh install`, async () => {
    const runtime = createRuntime({ filesystem: { storage: "memory" }, workers: { fs: new URL(import.meta.resolve("waffle/workers/fs")) } });
    try {
      await runtime.filesystem.mkdirp("/.bun-wasm");
      await runtime.filesystem.writeFile(PACKAGE_CONTINUATION, "foreign marker");
      const failure = await registerConsumer(runtime, registration).then(() => undefined, error => error);
      if (!(failure instanceof Error)) throw new Error("Expected a marker conflict");
      expect(failure.message).toContain("different filesystem entry");
      expect(await runtime.filesystem.readFile(PACKAGE_CONTINUATION)).toEqual(new TextEncoder().encode("foreign marker"));
      const remove = runtime.registerAdapter(PACKAGE_ADAPTER, () => { throw new Error("unused rollback probe"); });
      remove();
      await runtime.filesystem.remove(PACKAGE_CONTINUATION);
      const installed = await registerConsumer(runtime, registration);
      installed.dispose();
    } finally { await runtime.dispose(); }
  }, 30_000);
}
