// Test bootstrap only: run the unmodified production worker with observed imports.
import type { RunRequest } from "../src/bun-executor";
import type { RuntimeWorkerRequest } from "waffle/adapter/worker";
import type { EngineInterruptionOptions } from "./engine-interruption-probe";
import { installAtomicsObservers, observedAtomics } from "./engine-interruption-atomics";

export function observesInstance(module: WebAssembly.Module, request: Pick<RunRequest, "module" | "linkPlan">, linkedCore: WebAssembly.Module | undefined): boolean {
  if (!request.linkPlan) return module === request.module;
  if (!linkedCore || module !== linkedCore) return false;
  const exports = WebAssembly.Module.exports(module);
  return ["bun_core_bind_engine", "bun_core_alloc", "_start"].every(name => exports.some(entry => entry.name === name && entry.kind === "function"))
    && WebAssembly.Module.imports(module).some(entry => entry.module === "runtime_proc" && entry.name === "signal" && entry.kind === "function");
}

installAtomicsObservers();
const context = self as unknown as DedicatedWorkerGlobalScope;
const postToPage = context.postMessage.bind(context);
context.onmessage = async (event: MessageEvent<RuntimeWorkerRequest & Partial<RunRequest> & { engineInterruption: EngineInterruptionOptions }>) => {
  // Importing even the probe/transport loads Waffle's intrinsic-capture module.
  const { observeEngineImports, observePreview1Dequeue, observeEventLoopWait, observedEngineStart, probeCell } = await import("./engine-interruption-probe");
  const { engineInterruptionTransport } = await import("./engine-interruption-transport");
  const { adoptLinkPlan } = await import("waffle/adapter/host");
  const { observeProcessPoll } = await import("./engine-interruption-sleep");
  const options = event.data.engineInterruption;
  const probe = new Int32Array(options.evidence);
  const transport = engineInterruptionTransport(event.data);
  const preview1 = event.data.engine === undefined || event.data.adapter === "preview1";
  const linkedCore = event.data.linkPlan ? adoptLinkPlan(event.data.linkPlan).entryModule : undefined;
  const NativeInstance = WebAssembly.Instance;
  const Instance = new Proxy(NativeInstance, {
    construct(Target, args: ConstructorParameters<typeof WebAssembly.Instance>) {
      if (!observesInstance(args[0], event.data, linkedCore)) return new Target(...args);
      const imports = args[1];
      if (!imports) throw new Error("interruption probe requires the production imports");
      let instance: WebAssembly.Instance;
      if (preview1) observePreview1Dequeue(imports, probe, transport.signalState);
      if (!preview1) {
        observeEngineImports(imports, probe, () => instance.exports.memory as WebAssembly.Memory, transport.signalState, options.observeCheckpoints);
        if (options.observeCheckpoints) observeProcessPoll(imports, probe);
      }
      instance = new Target(...args);
      const exports = { ...instance.exports, _start: observedEngineStart(instance.exports, probe, options.hooks) };
      // Wasm exports are non-configurable; a proxy of the exports object itself cannot
      // replace _start. Proxy the instance and return an ordinary exports snapshot.
      return new Proxy(instance, { get(target, name) { return name === "exports" ? exports : Reflect.get(target, name, target); } });
    },
  });
  WebAssembly.Instance = Instance;
  const restoreWait = options.observeCheckpoints
    ? observeEventLoopWait(probe, transport.waitWord, observedAtomics, options.idleWaitTimeoutMs) : () => {};
  try {
    if (event.data.engine === undefined) await import("waffle/workers/preview1");
    // The Bun bootstrap behind the worker entry, which this harness's own message already replaced.
    else (await import("../src/worker-main")).start(context, [], () => {});
    const run = context.onmessage;
    if (!run) throw new Error("production worker did not install its entry point");
    await run.call(context, event);
    // Unlike a logical process exit, this cannot happen while _start is still spinning.
    Atomics.store(probe, probeCell.runReturned, 1);
    postToPage({ type: "engine-interruption-run-returned" });
  } finally { restoreWait(); WebAssembly.Instance = NativeInstance; }
};
