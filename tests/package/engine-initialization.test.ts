import { expect, test } from "bun:test";
import { Wasi } from "waffle/adapter/worker";
import { noFilesystem } from "../../web/scripts/no-filesystem.ts";
import { adoptLinkPlan, instantiateLinkPlan, prepareLinkPlan, type LinkHost } from "waffle/adapter/host";
import { BUN_MEMORY_GROUP_POLICY } from "../../src/engine-kind.ts";
import { engineLinkPlan } from "../../src/quickjs-program.ts";
import { initializationPair } from "./engine-initialization-fixture.ts";

function host(trace: number[], shared: boolean): LinkHost {
  const env = { trace: (value: number) => trace.push(value) };
  const runtime_proc = { signal: () => 0 };
  const wasi = new Wasi({ args: [], env: {}, fs: noFilesystem, preopens: {}, stdout() {}, stderr() {}, sleep() {}, namespaces: { env, runtime_proc } });
  if (!shared) return { wasi, checkActive() {} };
  return { wasi, checkActive() {}, coreImports: { runtime_proc, env: {
    ...env, memory: new WebAssembly.Memory({ initial: 1, maximum: BUN_MEMORY_GROUP_POLICY.maximumPages, shared: true }),
    __indirect_function_table: new WebAssembly.Table({ element: "anyfunc", initial: 1 }),
    __stack_pointer: new WebAssembly.Global({ value: "i32", mutable: true }, 65536),
    __memory_base: new WebAssembly.Global({ value: "i32", mutable: false }, 16),
    __table_base: new WebAssembly.Global({ value: "i32", mutable: false }, 0),
  }, "GOT.mem": {
    __stack_low: new WebAssembly.Global({ value: "i32", mutable: true }, 0),
    __stack_high: new WebAssembly.Global({ value: "i32", mutable: true }, 65536),
  } } };
}

for (const kind of ["quickjs", "jsc", "spidermonkey"] as const) {
  test(`${kind} split links passive side data before relocation, constructors and registration`, async () => {
    const trace: number[] = [];
    const { plan } = await engineLinkPlan(initializationPair(kind), prepareLinkPlan);
    const group = instantiateLinkPlan(plan, host(trace, false));
    try {
      expect(new DataView(group.memory.buffer).getUint32(16, true)).toBe(42);
      expect(trace).toEqual([]);
      expect(group.libraries).toEqual([]);
      group.initialize();
      expect(trace).toEqual([3, 4, 5, 6, 7, 8]);
      expect(new DataView(group.memory.buffer).getUint32(group.libraries[0]!.memoryBase, true)).toBe(23);
      group.initialize();
      expect(trace).toEqual([3, 4, 5, 6, 7, 8]);
    } finally { group.dispose(); }
  });
}

for (const kind of ["quickjs", "jsc", "spidermonkey"] as const) test(`shared ${kind} core memory and relocation finish before escape, then constructors precede side linking`, async () => {
  const trace: number[] = [];
  const { plan } = await engineLinkPlan(initializationPair(kind, true), prepareLinkPlan);
  const group = instantiateLinkPlan(adoptLinkPlan(structuredClone(plan.shared)), host(trace, true));
  try {
    expect(new DataView(group.memory.buffer).getUint32(16, true)).toBe(43);
    expect(trace).toEqual([1, 2]);
    expect(group.libraries).toEqual([]);
    group.initialize();
    expect(trace).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(new DataView(group.memory.buffer).getUint32(group.libraries[0]!.memoryBase, true)).toBe(23);
    group.initialize();
    expect(trace).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  } finally { group.dispose(); }
});

test("passive memory cannot be skipped or scheduled after relocation", async () => {
  const { source } = await engineLinkPlan(initializationPair("quickjs", true), prepareLinkPlan);
  await expect(prepareLinkPlan({ ...source, core: { ...source.core, initializeMemory: [] } })).rejects.toThrow("passive data requires declared memory stages");
  await expect(prepareLinkPlan({ ...source, core: { ...source.core, initializeMemory: source.core.initializeMemory.toReversed() } })).rejects.toThrow("relocation cannot precede passive memory initialization");
  const side = source.libraries[0]!;
  await expect(prepareLinkPlan({ ...source, libraries: [{ ...side, initializeMemory: [] }] })).rejects.toThrow("passive data requires declared memory stages");
});

test("SpiderMonkey still refuses mixed split and shared-group halves", async () => {
  const split = initializationPair("spidermonkey");
  const shared = initializationPair("spidermonkey", true);
  await expect(engineLinkPlan({ ...shared, side: split.side }, prepareLinkPlan)).rejects.toThrow("different program profiles");
  await expect(engineLinkPlan({ ...split, side: shared.side }, prepareLinkPlan)).rejects.toThrow("different program profiles");
});
