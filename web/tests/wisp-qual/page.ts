// Qualification page: runs a guest script in bun-wasm with the page-owned Wisp connector.
import { createRuntime } from "waffle";
import { createWispConnector, type WispDiagnostic } from "../../../node_modules/waffle/browser/net/wisp.ts";
import { loadBunWasm, parseBunWasmAsset } from "../../../src/assets.ts";
import { startRun } from "../../src/runner.ts";

async function json(path: string): Promise<any> { const r = await fetch(path, { cache: "no-store" }); if (!r.ok) throw new Error(`${path} ${r.status}`); return r.json(); }
async function bytes(path: string): Promise<Uint8Array> { const r = await fetch(path, { cache: "no-store" }); if (!r.ok) throw new Error(`${path} ${r.status}`); return new Uint8Array(await r.arrayBuffer()); }

async function runCase(name: string) {
  const config = await json(`/config/${name}`);
  const module = await loadBunWasm({ asset: parseBunWasmAsset(config.asset) });
  const runtime = await createRuntime({ filesystem: { mode: "memory" }, workers: { fs: new URL("./fs-worker.js", location.href) } });
  const diagnostics: WispDiagnostic[] = [];
  const wisp = createWispConnector({ url: config.wispUrl, credentials: () => ({ username: "waffle", password: config.wispPassword }), onDiagnostic: (d) => diagnostics.push(d), limits: config.receiveBytes ? { receiveBytes: config.receiveBytes } : undefined });
  let stdout = "", stderr = "";
  try {
    await runtime.filesystem.mkdirp("/home/user");
    for (const path of config.seeds as string[]) {
      const target = `/home/user/${path}`;
      await runtime.filesystem.mkdirp(target.slice(0, target.lastIndexOf("/")));
      await runtime.filesystem.writeFile(target, await bytes(`/seed/${path}`));
    }
    await runtime.filesystem.flush();
    const t0 = performance.now();
    const run = startRun({ runtime, module, engine: "browser", moduleScope: false, args: [`/home/user/${config.script}`],
      env: { PWD: "/home/user", HOME: "/home/user", PATH: "/bin:/usr/bin", PGPASSWORD: config.pgPassword }, network: { fetch: undefined, connect: wisp.connect } },
      { stdout: (d) => { stdout += new TextDecoder().decode(d); }, stderr: (d) => { if (stderr.length < 20000) stderr += new TextDecoder().decode(d); } });
    const result = await Promise.race([run.done, new Promise<never>((_, reject) => setTimeout(() => { run.kill(9); reject(new Error("guest deadline")); }, config.deadlineMs))]);
    return { result, ms: Math.round(performance.now() - t0), stdout, stderr, diagnostics };
  } catch (error) {
    return { error: String(error), stdout, stderr, diagnostics };
  } finally {
    wisp.dispose();
    await runtime.dispose();
  }
}
Reflect.set(globalThis, "wispQual", { runCase });
