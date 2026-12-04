import { fixtureReservations } from "../../tests/helpers/process-reservations.ts";
import { createRuntimeNetwork } from "waffle/adapter/net";
import { BrowserProcessBroker } from "waffle/adapter/host";
import { FilesystemError, type FilesystemIdentity, type SharedFilesystem } from "waffle/adapter/host";
import { createTestFilesystemIdentity } from "../../tests/helpers/filesystem-identity.ts";
import { ExecutableRegistry } from "waffle/adapter/host";
import { ProcessIdentityAllocator } from "waffle/adapter/host";
import { ProcessTable } from "waffle/adapter/host";
import { compileInterruptible } from "waffle/testing/interrupt";
import { getVfsDescriptor } from "waffle";
import { createProcessIdentity } from "waffle/adapter/host";
import type { GuestLauncher } from "waffle/programs";
import type { ProcessService, RuntimeFilesystem } from "waffle";
import type { RuntimeConsumer } from "waffle/adapter/host";
import type { ProcessRuntime } from "../../src/process-runtime.js";

/** Process-service fixture with injected filesystem and activation barriers.
 * Genuine reservations come lazily from a test-owned memory Runtime through its public host
 * hook. The last borrower disposes that owner; no persistent storage or browser cache is used.
 */
export function processRuntimeFixture(overrides: Partial<RuntimeFilesystem> | SharedFilesystem, options: {
  activate?: () => Promise<typeof import("../../node_modules/waffle/proc/index.ts")>;
  sharedMemory?: ProcessRuntime["sharedMemory"];
} = {}): ProcessRuntime {
  const markers = markerStore();
  const base: Partial<RuntimeFilesystem> = {
    vfs: getVfsDescriptor("memory"), state: { status: "ready" }, machineId: undefined,
    ready: async () => {}, createIdentity: () => createTestFilesystemIdentity(),
    revoke() {}, reap() {}, async quiesce() {}, ...markers,
  };
  const filesystem = new Proxy(base, {
    get(target, property) {
      if (property in overrides) {
        const value: unknown = Reflect.get(overrides, property);
        return typeof value === "function" ? value.bind(overrides) : value;
      }
      if (property in target) return Reflect.get(target, property);
      return () => { throw new Error(`Unexpected filesystem operation in process-only fixture: ${String(property)}`); };
    },
  }) as RuntimeFilesystem;
  let ownedReservations: ReturnType<typeof fixtureReservations> | undefined;
  const identities = new ProcessIdentityAllocator();
  const registry = new ExecutableRegistry(path => filesystem.resolvePath(path));
  const table = new ProcessTable(identities);
  const adapters = new Map<string, GuestLauncher>();
  let broker: BrowserProcessBroker | undefined;
  let activation: Promise<ProcessService> | undefined;
  let disposed = false;
  let disposal: Promise<void> | undefined;
  let networkOwner: ReturnType<typeof createRuntimeNetwork> | undefined;
  const networkClosed = new Error("Runtime is disposed");
  const assertNetworkLive = () => { if (disposed) throw networkClosed; };
  const consumers = new Set<RuntimeConsumer>();
  let service!: ProcessService;
  return {
    hostIdentity: null, filesystem, identities,
    sharedMemory: options.sharedMemory ?? {
      snapshot() { throw new Error("Shared memory snapshot unavailable in process-only fixture"); },
      check() { throw new Error("Shared memory admission unavailable in process-only fixture"); },
    },
    async network() {
      assertNetworkLive();
      const owner = await (networkOwner ??= createRuntimeNetwork(assertNetworkLive));
      assertNetworkLive();
      return owner.network;
    },
    get disposed() { return disposed; },
    retainConsumer(consumer) {
      if (disposed) throw new Error("Runtime is disposed");
      consumers.add(consumer);
      return () => { if (!disposed) consumers.delete(consumer); };
    },
    registerAdapter(name, launch) {
      if (adapters.has(name)) throw new Error(`Adapter already registered: ${name}`);
      adapters.set(name, launch);
      return () => { if (adapters.get(name) === launch) adapters.delete(name); };
    },
    registerHostAdapter(name, launch) {
      if (adapters.has(name)) throw new Error(`Adapter already registered: ${name}`);
      adapters.set(name, launch);
      return () => { if (adapters.get(name) === launch) adapters.delete(name); };
    },
    registerProgram(name, program) {
      if (registry.has(name)) throw new Error(`Program already registered: ${name}`);
      if (program.adapter !== undefined && !adapters.has(program.adapter)) throw new Error(`Unknown adapter: ${program.adapter}`);
      if (program.command) registry.register(name, { command: program.command });
      else if (program.script) registry.register(name, { adapter: program.adapter, script: program.script, onLoad: program.onLoad });
      else registry.register(name, { adapter: program.adapter, interruptible: program.source !== undefined, module: program.source !== undefined ? async () => {
        const source = typeof program.source === "function" ? await program.source() : program.source!;
        return compileInterruptible(source);
      } : program.cooperative === true ? program.module : async () => { throw new TypeError("Third-party programs require source bytes"); } });
      let registered = true;
      return () => {
        if (!registered) return;
        registered = false;
        registry.unregister(name);
      };
    },
    processes() {
      if (disposed) return Promise.reject(new Error("Runtime is disposed"));
      const owner = ownedReservations ??= fixtureReservations();
      return activation ??= owner.ready.then(reservations => {
        broker = new BrowserProcessBroker({ reservations, filesystem, identities, registry, table, hostIdentity: null, activate: options.activate,
          launch: context => {
            const launch = adapters.get(context.adapter);
            if (!launch) throw new Error(`Unknown adapter: ${context.adapter}`);
            return launch({ ...context, identity: createProcessIdentity(context, null) }, service);
          },
        });
        if (disposed) broker.suspend();
        service = broker;
        return service;
      });
    },
    dispose() {
      if (disposal) return disposal;
      const completion = Promise.withResolvers<void>();
      disposal = completion.promise;
      disposed = true;
      const retained = Array.from(consumers);
      const errors: unknown[] = [];
      for (const consumer of retained) {
        try { consumer.revoke(); } catch (error) { errors.push(error); }
        try { filesystem.revoke(consumer.filesystem); } catch (error) { errors.push(error); }
      }
      try { broker?.suspend(); } catch (error) { errors.push(error); }
      void Promise.resolve().then(async () => {
        try { if (activation) await activation; } catch (error) { errors.push(error); }
        try { if (networkOwner) await networkOwner; } catch (error) { if (error !== networkClosed) errors.push(error); }
        // This process-only fixture owns the same pre-admission fence, not a no-op lease.
        // A rejected fence prevents physical cleanup, as it does in the real page owner.
        const fences = await Promise.allSettled(retained.map(consumer => Promise.resolve().then(() => filesystem.quiesce(consumer.filesystem))));
        const failures = fences.filter(result => result.status === "rejected").map(result => result.reason);
        if (!failures.length) {
          const stops = await Promise.allSettled(retained.map(consumer => Promise.resolve().then(() => consumer.stop())));
          for (const result of stops) if (result.status === "rejected") errors.push(result.reason);
          consumers.clear();
          try { await networkOwner?.then(owner => owner.dispose(), () => {}); }
          catch (error) { errors.push(error); }
        }
        try {
          if (failures.length) await broker?.quiesce();
          else await broker?.dispose();
        } catch (error) { errors.push(error); }
        try { await ownedReservations?.dispose(); } catch (error) { errors.push(error); }
        const failuresAndErrors = errors.concat(failures);
        if (failuresAndErrors.length === 1) throw failuresAndErrors[0];
        if (failuresAndErrors.length) throw new AggregateError(failuresAndErrors, "Process fixture disposal failed");
      }).then(completion.resolve, completion.reject);
      return disposal;
    },
  };
}

/** A filesystem connection for `identity` whose doorbell is `port`. */
export function fixtureFilesystemConnection(identity: FilesystemIdentity, port: MessagePort) {
  return { ...identity, port };
}

/** The page filesystem calls the Bun installer makes, over in-memory marker files. */
function markerStore(): Pick<RuntimeFilesystem, "lookup" | "resolvePath" | "readFile" | "writeFile" | "mkdirp" | "remove"> {
  const files = new Map<string, Uint8Array>();
  const directories = new Set<string>(["/"]);
  const kind = (path: string) => {
    if (files.has(path)) return "file" as const;
    if (directories.has(path)) return "dir" as const;
    return undefined;
  };
  const parents = (path: string) => {
    for (let index = path.indexOf("/", 1); index > 0; index = path.indexOf("/", index + 1)) directories.add(path.slice(0, index));
  };
  return {
    async lookup(path) {
      const found = kind(path);
      if (found === "dir") return { kind: found, ino: 0, mtime: 0, ctime: 0, children: new Map() };
      return found && { kind: found, ino: 0, mtime: 0, ctime: 0 };
    },
    async resolvePath(path) { const found = kind(path); return found && { path, kind: found }; },
    async readFile(path) { return files.get(path); },
    async writeFile(path, content, mode) {
      const exclusive = mode === "exclusive" || typeof mode === "object" && (mode.mode === "exclusive" || mode.exclusive === true);
      if (exclusive && kind(path)) throw new FilesystemError(20, `File exists: ${path}`);
      parents(path);
      files.set(path, typeof content === "string" ? new TextEncoder().encode(content) : new Uint8Array(content));
    },
    async mkdirp(path) { parents(`${path}/`); },
    async remove(path, condition) {
      const bytes = files.get(path);
      if (!bytes) return false;
      if (condition && (bytes.length !== condition.ifContent.length || bytes.some((byte, index) => byte !== condition.ifContent[index]))) return false;
      return files.delete(path);
    },
  };
}
