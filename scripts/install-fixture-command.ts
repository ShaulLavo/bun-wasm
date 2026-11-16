import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");

// Includes native module loading/compilation as well as the guest's install.
export const installFixtureHangMs = 120_000;
export function installFixtureTestTimeout(commands: number): number {
  return commands * (installFixtureHangMs + 10_000) + 10_000;
}

export type InstallFixtureTarget = { engine: "quickjs" | "jsc" | "browser"; wasm: string };

export function installFixtureTargets(environment: NodeJS.ProcessEnv = process.env, directory = root): InstallFixtureTarget[] {
  const engines: InstallFixtureTarget["engine"][] = ["quickjs", "jsc", "browser"];
  const selected = environment.INSTALL_ENGINE;
  const subset = environment.INSTALL_ENGINES;
  if (subset !== undefined && (selected !== undefined || environment.BUN_WASM !== undefined)) throw new Error("INSTALL_ENGINES cannot be combined with INSTALL_ENGINE or BUN_WASM");
  const requested = subset?.split(",");
  if (requested && (requested.some(value => !engines.some(engine => engine === value)) || new Set(requested).size !== requested.length)) throw new Error(`Invalid INSTALL_ENGINES: ${subset}`);
  if (selected && !engines.some(engine => engine === selected)) throw new Error(`Unknown install engine: ${selected}`);
  return engines.filter(engine => requested ? requested.includes(engine) : !selected || engine === selected).map(engine => ({
    engine,
    wasm: selected && environment.BUN_WASM ? resolve(environment.BUN_WASM) : join(directory, "dist", engine === "quickjs" ? "bun.wasm" : `bun-${engine}.wasm`),
  }));
}

export async function installFixture(directory: string, base: string, args: string[] = [], expected = 0, archives = false, environment: string[] = [], target?: InstallFixtureTarget, hangMs = installFixtureHangMs) {
  const { stopConsumerGroup, withConsumerGroups } = await import("./consumer-process-groups");
  const { enableSubreaper } = await import("./linux-subreaper.mts");
  await enableSubreaper();
  const engine = target?.engine ?? process.env.INSTALL_ENGINE ?? "quickjs";
  const wasm = target?.wasm ?? resolve(process.env.BUN_WASM ?? join(root, "dist", engine === "quickjs" ? "bun.wasm" : `bun-${engine}.wasm`));
  const guest = ["--wasm", wasm, "--dir", `${directory}::/`, "--env", "PWD=/", "--env", "HOME=/", "--env", `NPM_CONFIG_REGISTRY=${base}`, "--env", "BUN_INSTALL_CACHE_DIR=/cache"].concat(environment.flatMap(value => ["--env", value]), ["--", "install"], archives ? [] : ["--lockfile-only"], args);
  const launcher = process.env.BUN_WASM_LAUNCHER ?? join(process.env.CARGO_TARGET_DIR ?? join(root, "target"), "release/bun-wasm");
  const child = spawn(engine === "browser" ? "node" : launcher, engine === "browser" ? ["--no-warnings", join(root, "web/scripts/node-host.mjs"), "--net"].concat(guest) : guest, { cwd: directory, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const start = performance.now();
  let output = "";
  let timedOut = false;
  let spawnError: Error | undefined;
  child.stdout.on("data", bytes => { output += bytes; });
  child.stderr.on("data", bytes => { output += bytes; });
  const closed = new Promise<void>(accept => child.once("close", () => accept()));
  const exited = new Promise<void>(accept => {
    child.once("error", error => { spawnError = error; accept(); });
    child.once("exit", () => accept());
  });
  let cleanupError: unknown;
  await withConsumerGroups([child], async () => {
    let drain: Promise<void> | undefined;
    const stop = () => {
      drain ??= stopConsumerGroup(child, 250);
      void drain.catch(() => {});
      return drain;
    };
    const timeout = setTimeout(() => { timedOut = true; void stop(); }, hangMs);
    try { await exited; }
    finally {
      clearTimeout(timeout);
      await stop();
      await closed;
    }
  }).catch(error => { cleanupError = error; });
  const diagnostic = `installer engine=${engine} wasm=${wasm} phase=${engine === "browser" ? "browser-host-or-guest" : "native-load-compile-or-guest"} args=${JSON.stringify(args)} status=${child.exitCode} signal=${child.signalCode} deadline=${timedOut} elapsedMs=${(performance.now() - start).toFixed(1)}\n${spawnError?.message ?? ""}\n${output}${cleanupError ? `\nteardown: ${String(cleanupError)}` : ""}`;
  assert.equal(timedOut, false, diagnostic);
  assert.equal(spawnError, undefined, diagnostic);
  assert.equal(child.signalCode, null, diagnostic);
  assert.equal(child.exitCode, expected, diagnostic);
  assert.equal(cleanupError, undefined, diagnostic);
  return output;
}
