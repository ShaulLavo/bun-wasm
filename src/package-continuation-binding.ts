import type { Descriptor, DescriptorTable } from "waffle/adapter/worker";
import type { WorkerBindingsContext, WorkerExecutionContext, WorkerSetupContext } from "waffle/adapter/worker";
import { controlLoad } from "waffle/adapter/host";
import { SignalDisposition } from "waffle/adapter/host";
import { parsePackagePlan, type PackagePlan } from "./package-continuation-plan.js";

export const PACKAGE_CONTINUATION = "/.bun-wasm/package-continuation";
export const PACKAGE_ADAPTER = "bun:package-continuation";

function originalRoot(table: DescriptorTable, inherited: ReadonlySet<number>): { fd: number; binding: Descriptor } | undefined {
  const binding = table.rootPreopen();
  if (!binding) return;
  for (const fd of inherited) {
    if (table.get(fd) === binding) return { fd, binding };
  }
  for (let fd = 3; table.get(fd) || inherited.has(fd); fd++) {
    if (table.get(fd) === binding) return { fd, binding };
  }
}

/** Captured after inherited bindings. An alias never becomes the original preopen. */
class PackageDescriptors {
  private root: { fd: number; binding: Descriptor } | undefined;

  constructor(private readonly table: DescriptorTable, reserved: ReadonlySet<number>) {
    this.root = originalRoot(table, reserved);
    const close = table.close.bind(table);
    table.close = fd => {
      const result = close(fd);
      if (result && this.root?.fd === fd) this.root = undefined;
      return result;
    };
    const renumber = table.renumber.bind(table);
    table.renumber = (from, to) => {
      const result = renumber(from, to);
      if (result && this.root?.fd === from) this.root.fd = to;
      return result;
    };
  }

  /** The continuation writes stdio from the page and forwards it to children; it has no page-side file I/O. */
  fileStdio(): boolean {
    return [0, 1, 2].some(fd => {
      const kind = this.table.get(fd)?.resource.kind;
      return kind === "file" || kind === "directory";
    });
  }

  snapshot(): Array<{ parent: number; child: number }> {
    const fds = this.table.inheritable();
    const root = this.root;
    if (root && this.table.get(root.fd) === root.binding && root.binding.resource.kind === "directory" && root.binding.preopen === "/") fds.push(root.fd);
    fds.sort((left, right) => left - right);
    return fds.map(fd => ({ parent: fd, child: fd }));
  }
}

/** Private executor binding. Positive results request scratch bytes; success never returns. */
export function packageBinding(request: { readonly adapter?: string }, hostCallFd: number) {
  let setup: WorkerSetupContext | undefined;
  let bound: WorkerBindingsContext | undefined;
  let execution: WorkerExecutionContext | undefined;
  let memory: WebAssembly.Memory | undefined;
  let descriptors: PackageDescriptors | undefined;
  let execUnwind: { error: unknown } | undefined;
  const decode = new TextDecoder("utf-8", { fatal: true });
  const encode = new TextEncoder();

  function unsupported(): boolean {
    const state = setup?.runtimeState;
    if (!state || state.parentPid <= 0 || request.adapter === "preview1") return true;
    if (descriptors?.fileStdio()) return true;
    return caughtSignals(state.signals.signalState);
  }

  function handoff(ptr: number, length: number, out: number, capacity: number): number {
    if (!setup) throw new Error("Package binding has no executor context");
    setup.checkActive();
    if (unsupported()) return -58;
    if (!execution?.process || !descriptors || bound?.wasi !== execution.wasi) throw new Error("Package binding was not installed");
    if (!memory) return -58;
    const bytes = new Uint8Array(memory.buffer);
    const input = range(bytes, ptr, length);
    const output = range(bytes, out, capacity);
    if (!input || !output) return -21;
    let plan: PackagePlan;
    // WebIDL TextDecoder rejects the Browser guest's resizable Wasm buffer.
    try { plan = parsePackagePlan(JSON.parse(decode.decode(Uint8Array.from(input)))); }
    catch { return -28; }
    const argv = [PACKAGE_CONTINUATION, JSON.stringify(plan)];
    // No guest callbacks or asynchronous work between census and ordinary exec's transfer.
    const fds = descriptors.snapshot();
    const payload = encode.encode(JSON.stringify({ executable: PACKAGE_CONTINUATION, argv, env: plan.env, cwd: plan.cwd, fds }));
    if (payload.length > capacity) return payload.length;
    output.set(payload);
    setup.checkActive();
    let result: number;
    try { result = execution.process.imports.exec!(out, payload.length); }
    catch (error) { execUnwind = { error }; throw error; }
    if (result !== -58 && result !== -52) throw new Error(`Package continuation installation failed: WASI errno ${-result}`);
    return result;
  }

  return {
    // Waffle owns the exec throw's meaning. Its public ABI returns ordinary errno failures.
    isExecUnwind: (error: unknown) => execUnwind !== undefined && execUnwind.error === error,
    namespaces(context: WorkerSetupContext) {
      setup = context;
      return { bun_package_scripts: { handoff } };
    },
    imports(context: WorkerBindingsContext) {
      bound = context;
      const reserved = new Set(context.request.runtimeProcess?.bindings.map(binding => binding.fd));
      reserved.add(hostCallFd);
      descriptors = new PackageDescriptors(context.wasi.descriptors, reserved);
    },
    instantiated(context: WorkerExecutionContext, linkedMemory?: WebAssembly.Memory) {
      context.checkActive();
      if (bound?.wasi !== context.wasi) throw new Error("Package binding WASI identity mismatch");
      const exported = context.instance.exports.memory;
      if (linkedMemory && exported !== undefined && exported !== linkedMemory) throw new Error("Package binding memory identity mismatch");
      memory = linkedMemory ?? (exported instanceof WebAssembly.Memory ? exported : undefined);
      execution = context;
    },
    dispose() {
      setup = undefined;
      bound = undefined;
      execution = undefined;
      memory = undefined;
      descriptors = undefined;
      execUnwind = undefined;
    },
  };
}

function caughtSignals(state: Parameters<typeof controlLoad>[0]): boolean {
  for (let signal = 1; signal <= 64; signal++) {
    if ((controlLoad(state, signal) & 3) === SignalDisposition.HANDLE) return true;
  }
  return false;
}

function range(bytes: Uint8Array, pointer: number, length: number): Uint8Array | undefined {
  const start = pointer >>> 0, size = length >>> 0;
  if (start > bytes.length || size > bytes.length - start) return undefined;
  return bytes.subarray(start, start + size);
}
