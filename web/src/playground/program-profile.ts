import type { GuestLauncher, Runtime } from "waffle";
import { isSharedGroupCore, type Engine } from "../../../src/engine-kind";
import { ENGINE_BIN } from "../../../src/executable-paths";
import { requireProfileEngine, type ProgramMemoryProfile } from "../program-profile";

export async function registerPlaygroundBun(options: {
  runtime: Runtime; engine: Engine; module: WebAssembly.Module; profile: ProgramMemoryProfile; launcher: GuestLauncher;
}): Promise<{ profile: ProgramMemoryProfile; bin: string; dispose(): void }> {
  const { runtime, engine, module } = options;
  requireProfileEngine(engine, options.profile);
  const profile = isSharedGroupCore(module) ? "shared-group" : "split";
  if (profile !== options.profile) throw new TypeError(`Requested ${options.profile} program profile, but the prepared ${engine} core is ${profile}`);
  const bin = ENGINE_BIN[engine];
  const removeAdapter = runtime.registerAdapter(`bun:${engine}`, options.launcher);
  const removals: Array<() => void> = [];
  const dispose = () => { for (const remove of removals) remove(); removeAdapter(); };
  try {
    await runtime.filesystem.mkdirp(bin);
    for (const name of ["bun", "node", "nodejs"]) {
      const path = `${bin}/${name}`;
      removals.push(runtime.registerProgram(path, { adapter: `bun:${engine}`, cooperative: true, module: () => module }));
      await runtime.filesystem.writeFile(path, "bun-wasm registered executable\n");
    }
    return { profile, bin, dispose };
  } catch (error) { dispose(); throw error; }
}
