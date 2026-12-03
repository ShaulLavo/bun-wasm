// Relay guest matrix page: runs one guest workload in bun-wasm through bun-wasm's own relay wiring
// (startRun network.relay -> runtimeRelay -> @waffle-os/relay createRelayConnect) on one forced carrier.
import { createRuntime } from "waffle";
import { loadBunWasm, parseBunWasmAsset } from "../../../src/assets.ts";
import { startRun, type Run } from "../../src/runner.ts";

interface CaseConfig {
  readonly asset: unknown;
  readonly relayEndpoint: string;
  readonly token: string;
  readonly carrier: "websocket" | "webtransport";
  readonly script: string;
  readonly seeds: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly deadlineMs: number;
}

const OUTPUT_LIMIT = 64 * 1024;

async function fetchOk(path: string): Promise<Response> {
  const response = await fetch(path, { cache: "no-store" });
  if (!response.ok) throw new Error(`${path} returned ${response.status}`);
  return response;
}

function deadline<T>(work: Promise<T>, ms: number, onExpire: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { onExpire(); reject(new Error(`guest exceeded its ${ms} ms deadline`)); }, ms);
  });
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
}

async function runCase(carrier: string, workload: string) {
  const config = await (await fetchOk(`/config/${carrier}/${workload}`)).json() as CaseConfig;
  const module = await loadBunWasm({ asset: parseBunWasmAsset(config.asset) });
  const runtime = await createRuntime({ filesystem: { storage: "memory" }, workers: { fs: new URL("./fs-worker.js", location.href) } });
  const carriers: string[] = [];
  const decoder = { stdout: new TextDecoder(), stderr: new TextDecoder() };
  let stdout = "", stderr = "", run: Run | undefined;
  const started = performance.now();
  try {
    await runtime.filesystem.mkdirp("/home/user");
    for (const path of config.seeds) {
      const target = `/home/user/${path}`;
      await runtime.filesystem.mkdirp(target.slice(0, target.lastIndexOf("/")));
      await runtime.filesystem.writeFile(target, new Uint8Array(await (await fetchOk(`/seed/${path}`)).arrayBuffer()));
    }
    await runtime.filesystem.flush();
    run = startRun({
      runtime, module, engine: "browser", moduleScope: false, args: [`/home/user/${config.script}`],
      env: { PWD: "/home/user", HOME: "/home/user", PATH: "/bin:/usr/bin", ...config.env },
      network: {
        relay: {
          endpoint: config.relayEndpoint,
          getToken: () => config.token,
          carriers: [config.carrier],
          onCarrier: observed => { carriers.push(observed); },
        },
      },
    }, {
      stdout: data => { stdout += decoder.stdout.decode(data, { stream: true }); },
      stderr: data => { if (stderr.length < OUTPUT_LIMIT) stderr += decoder.stderr.decode(data, { stream: true }); },
    });
    const active = run;
    const result = await deadline(active.done, config.deadlineMs, () => active.kill(9));
    return { exitCode: result.code, error: result.error ?? null, carriers, stdout, stderr, ms: Math.round(performance.now() - started) };
  } catch (error) {
    return { exitCode: null, error: String(error), carriers, stdout, stderr, ms: Math.round(performance.now() - started) };
  } finally {
    await runtime.dispose();
  }
}

Reflect.set(globalThis, "relayMatrix", { runCase });
