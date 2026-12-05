import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");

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

/** The guest mounts and home: the project at the guest root, or at `/project` beside `temp`
 * mounted as `/tmp`, so the guest's temporary directory is outside the project. */
function guestLayout(directory: string, temp?: string): string[] {
  if (temp === undefined) return ["--dir", `${directory}::/`, "--env", "PWD=/", "--env", "HOME=/", "--env", "BUN_INSTALL_CACHE_DIR=/cache"];
  return ["--dir", `${directory}::/project`, "--dir", `${temp}::/tmp`, "--env", "PWD=/project", "--env", "HOME=/project", "--env", "BUN_INSTALL_CACHE_DIR=/project/cache"];
}

/** The program and arguments that run `bun install` in `directory` for `target`. */
export function installFixtureCommand(directory: string, base: string, args: string[] = [], archives = false, environment: string[] = [], target?: InstallFixtureTarget, temp?: string): [string, string[]] {
  const engine = target?.engine ?? process.env.INSTALL_ENGINE ?? "quickjs";
  const wasm = target?.wasm ?? resolve(process.env.BUN_WASM ?? join(root, "dist", engine === "quickjs" ? "bun.wasm" : `bun-${engine}.wasm`));
  const guest = ["--wasm", wasm].concat(guestLayout(directory, temp), ["--env", `NPM_CONFIG_REGISTRY=${base}`], environment.flatMap(value => ["--env", value]), ["--", "install"], archives ? [] : ["--lockfile-only"], args);
  const launcher = process.env.BUN_WASM_LAUNCHER ?? join(process.env.CARGO_TARGET_DIR ?? join(root, "target"), "release/bun-wasm");
  return engine === "browser" ? ["node", ["--no-warnings", join(root, "web/scripts/node-host.mjs"), "--net"].concat(guest)] : [launcher, guest];
}

export async function installFixture(directory: string, base: string, args: string[] = [], expected = 0, archives = false, environment: string[] = [], target?: InstallFixtureTarget, temp?: string) {
  const engine = target?.engine ?? process.env.INSTALL_ENGINE ?? "quickjs";
  const [program, argv] = installFixtureCommand(directory, base, args, archives, environment, target, temp);
  const child = spawn(program, argv, { cwd: directory, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", bytes => { output += bytes; });
  child.stderr.on("data", bytes => { output += bytes; });
  let timerFired = false;
  const started = performance.now();
  // Hang cap only. A cold JSC guest compile after a host change can take about 30 s on CI runners.
  const timeout = setTimeout(() => { timerFired = true; child.kill("SIGKILL"); }, 100000);
  try {
    const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((accept, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => accept({ code, signal }));
    });
    const diagnostic = `engine=${engine} code=${result.code} expected=${expected} signal=${result.signal} timerFired=${timerFired} elapsedMs=${Math.round(performance.now() - started)}\n${output}`;
    assert.equal(result.code, expected, diagnostic);
    return output;
  } finally {
    clearTimeout(timeout);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
}

export interface RunFixtureGuestOptions {
  readonly mountAt?: string;
  readonly env?: Record<string, string>;
  readonly expected?: number;
  readonly cacheDir?: string;
  readonly extraDirs?: readonly string[];
}

export interface FixtureGuestOutput {
  /** stdout and stderr interleaved in arrival order. */
  readonly output: string;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs an arbitrary `bun` invocation with the shell and env utilities mounted for `target`. */
export async function runInstallFixtureGuest(
  target: InstallFixtureTarget,
  directory: string,
  args: string[],
  options: RunFixtureGuestOptions = {},
): Promise<string> {
  return (await runInstallFixtureGuestStreams(target, directory, args, options)).output;
}

/** `runInstallFixtureGuest`, keeping stdout and stderr apart as well as interleaved. */
export async function runInstallFixtureGuestStreams(
  target: InstallFixtureTarget,
  directory: string,
  args: string[],
  options: RunFixtureGuestOptions = {},
): Promise<FixtureGuestOutput> {
  const mountAt = options.mountAt ?? "/";
  const expected = options.expected ?? 0;
  const launcher = process.env.BUN_WASM_LAUNCHER ?? join(process.env.CARGO_TARGET_DIR ?? join(root, "target"), "release/bun-wasm");
  const envFlags = Object.entries(options.env ?? {}).flatMap(([k, v]) => ["--env", `${k}=${v}`]);
  const dirFlags = (options.extraDirs ?? []).flatMap(spec => ["--dir", spec]);
  const cacheFlags = options.cacheDir ? ["--env", `BUN_INSTALL_CACHE_DIR=${options.cacheDir}`] : [];
  const guest = [
    "--wasm", target.wasm,
    "--dir", `${directory}::${mountAt}`,
  ].concat(dirFlags, [
    "--env", `PWD=${mountAt}`,
    "--env", `HOME=${mountAt}`,
    "--env", "PATH=/bin:/usr/bin",
  ], cacheFlags, envFlags, ["--"], args);
  const shellFlags = ["--shell", resolve(root, "dist/bash-web-shell.wasm"), "--env-utility", resolve(root, "dist/bash-web-env.wasm")];
  const program = target.engine === "browser" ? "node" : launcher;
  const argv = target.engine === "browser"
    ? ["--no-warnings", join(root, "web/scripts/node-host.mjs"), "--net"].concat(shellFlags, guest)
    : shellFlags.concat(guest);
  const child = spawn(program, argv, { cwd: directory, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", bytes => { output += bytes; stdout += bytes; });
  child.stderr.on("data", bytes => { output += bytes; stderr += bytes; });
  const timer = setTimeout(() => child.kill("SIGKILL"), 90_000);
  try {
    const code = await new Promise<number | null>((resolveExit, reject) => {
      child.once("error", reject);
      child.once("close", resolveExit);
    });
    assert.equal(code, expected, `${target.engine} bun ${args.join(" ")}\n${output}`);
    return { output, stdout, stderr };
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
}
