import { expect, setDefaultTimeout, test } from "bun:test";
import { createRelayConnect } from "@waffle-os/relay";
import { createRuntime as scopedRuntime } from "@waffle-os/runtime";
import { createRuntime as aliasedRuntime } from "waffle";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { browserBuildConfig, resolveRuntimePackage } from "./browser-build";
import { stageReleasePackages, verifyStagedResolutions } from "./ci-stage-release-packages";
import release from "./waffle-release-inputs.json";
import { waffleRuntimeName } from "./waffle-release-inputs";

// Tests here start real processes or browsers. The limit only catches a hang.
setDefaultTimeout(120_000);

interface OwnedCommand {
  exited: Promise<number>;
  kill(signal?: NodeJS.Signals): void;
}

const commands = new Set<OwnedCommand>();
const scratches = new Set<string>();
const commandTimeoutSeconds = 120;
const commandTimeout = commandTimeoutSeconds * 1000;
const timeoutWrapper = join(import.meta.dir, "run-with-timeout.mts");
function track<T extends OwnedCommand>(child: T): T {
  commands.add(child);
  void child.exited.finally(() => commands.delete(child));
  return child;
}

async function run(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = {}): Promise<string> {
  const child = track(Bun.spawn(["node", timeoutWrapper, String(commandTimeoutSeconds), command].concat(args), {
    cwd,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
    timeout: commandTimeout + 10_000,
    killSignal: "SIGKILL",
  }));
  try {
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (code !== 0) throw new Error(`${command} exited with code ${code}:\n${stderr}`);
    return stdout;
  } finally {
    child.kill();
  }
}

let cleanupPromise: Promise<void> | undefined;
function cleanup(): Promise<void> {
  return cleanupPromise ??= (async () => {
    for (const child of commands) child.kill("SIGTERM");
    await Promise.all(Array.from(commands, child => child.exited));
    for (const scratch of scratches) rmSync(scratch, { recursive: true, force: true });
  })();
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(signal, () => { void cleanup().finally(() => process.exit(1)); });

test("the root install shares a runtime between the relay and the legacy peer", () => {
  expect(scopedRuntime).toBe(aliasedRuntime);
  expect(typeof createRelayConnect).toBe("function");
});

test("a clean consumer installs prepared Waffle Node exports without lifecycle scripts", async () => {
  const root = resolve(import.meta.dir, "..");
  const source = join(root, "web");
  const scratch = mkdtempSync(join(process.env.TMPDIR ?? (existsSync("/work/tmp") ? "/work/tmp" : tmpdir()), "bun-wasm-waffle-install-"));
  scratches.add(scratch);
  const cache = join(scratch, "empty-cache");
  const global = join(scratch, "global");
  const config = join(scratch, "config");
  const consumer = join(scratch, "consumer");
  try {
    mkdirSync(cache, { recursive: true });
    mkdirSync(global, { recursive: true });
    mkdirSync(config, { recursive: true });
    mkdirSync(consumer, { recursive: true });
    for (const file of ["package.json", "bun.lock", "bunfig.toml"]) writeFileSync(join(consumer, file), readFileSync(join(source, file)));
    if (process.env.CI_RELEASE_CACHE) {
      const locations = await stageReleasePackages(source, consumer);
      verifyStagedResolutions(readFileSync(join(source, "bun.lock"), "utf8"), readFileSync(join(consumer, "bun.lock"), "utf8"), locations);
    }
    expect(readdirSync(cache)).toEqual([]);
    expect(existsSync(join(consumer, "node_modules"))).toBe(false);
    await run("bun", ["install", "--frozen-lockfile", "--ignore-scripts"], consumer, {
      BUN_INSTALL_CACHE_DIR: cache,
      BUN_INSTALL_GLOBAL_DIR: global,
      BUN_CONFIG_DIR: config,
    });
    const metadata = JSON.parse(readFileSync(join(consumer, "node_modules/waffle/package.json"), "utf8")) as {
      name: string;
      version: string;
      waffleHostInterface: number;
      exports: Record<string, { node?: string }>;
    };
    expect(metadata.name).toBe(waffleRuntimeName);
    expect(metadata.version).toBe(release.version);
    expect(metadata.waffleHostInterface).toBe(release.hostInterface);
    const publishedFiles = { ...release.files, "package.json": release.packageManifestSha256 };
    for (const [path, sha256] of Object.entries(publishedFiles)) {
      const bytes = readFileSync(join(consumer, "node_modules/waffle", path));
      expect(new Bun.CryptoHasher("sha256").update(bytes).digest("hex")).toBe(sha256);
    }
    const nodeEntries = Object.entries(metadata.exports).filter(([, target]) => target.node !== undefined);
    for (const [, target] of nodeEntries) expect(existsSync(join(consumer, "node_modules/waffle", target.node!))).toBe(true);
    const specifiers = nodeEntries.map(([key]) => key === "." ? metadata.name : `${metadata.name}${key.slice(1)}`);
    const browserOnlySpecifiers = Object.entries(metadata.exports)
      .filter(([, target]) => target.node === undefined)
      .map(([key]) => `${metadata.name}${key.slice(1)}`);
    expect(browserOnlySpecifiers.length).toBeGreaterThan(0);
    const script = `
      import assert from "node:assert/strict";
      import { realpathSync } from "node:fs";
      import { createRequire } from "node:module";
      const require = createRequire(import.meta.url);
      const runtime = realpathSync("node_modules/waffle/package.json");
      assert.equal(realpathSync("node_modules/@waffle-os/runtime/package.json"), runtime);
      const alias = await import("waffle");
      const scoped = await import("@waffle-os/runtime");
      assert.equal(alias.createRuntime, scoped.createRuntime);
      const relay = createRequire(require.resolve("@waffle-os/relay"));
      const shell = createRequire(require.resolve("bash-web"));
      assert.equal(relay.resolve("@waffle-os/runtime"), shell.resolve("@waffle-os/runtime"));
      assert.equal(typeof (await import("@waffle-os/relay")).createRelayConnect, "function");
      for (const specifier of ${JSON.stringify(specifiers)}) await import(specifier);
      for (const specifier of ${JSON.stringify(browserOnlySpecifiers)}) {
        await assert.rejects(import(specifier), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
      }
      const { Wasi } = await import("waffle/adapter/node");
      const text = value => [value.length].concat(Array.from(new TextEncoder().encode(value)));
      const section = (id, bytes) => [id, bytes.length].concat(bytes);
      const module = new WebAssembly.Module(Uint8Array.from(
        [0, 97, 115, 109, 1, 0, 0, 0].concat(
          section(1, [1, 0x60, 0, 1, 0x7f]),
          section(2, [1].concat(text("runtime_fs"), text("watch_ready"), [0, 0])),
          section(7, [1].concat(text("ready"), [0, 0])),
        ),
      ));
      assert.throws(() => new WebAssembly.Instance(module, { runtime_fs: {} }), WebAssembly.LinkError);
      const wasi = new Wasi({ args: [], env: {}, fs: {}, preopens: {}, stdout() {}, stderr() {}, sleep() {} });
      const instance = new WebAssembly.Instance(module, wasi.imports(module));
      assert.equal(instance.exports.ready(), 0);
    `;
    await expect(run("node", ["--input-type=module", "--eval", script], consumer)).resolves.toBeString();
    expect(existsSync(join(root, "runtime"))).toBe(false);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    scratches.delete(scratch);
  }
}, 270_000);

test("browser builds resolve Waffle through the installed consumer package", async () => {
  const root = resolve(import.meta.dir, "..");
  const scratch = mkdtempSync(join(process.env.TMPDIR ?? (existsSync("/work/tmp") ? "/work/tmp" : tmpdir()), "bun-wasm-waffle-build-"));
  scratches.add(scratch);
  try {
    const entry = join(root, "web/src/main.ts");
    const installed = resolveRuntimePackage(entry);
    expect(installed.metadata.name).toBe(waffleRuntimeName);
    expect(installed.source("@waffle-os/runtime/adapter/worker")).toBe(installed.source("waffle/adapter/worker"));
    expect(installed.relativeInput(installed.source("waffle/adapter/worker"))).toBe("adapter/worker.ts");
    const { outdir: _outdir, ...config } = browserBuildConfig([entry], join(scratch, "dist"), { runtimeWorker: true });
    const result = await Bun.build(config);
    if (!result.success) throw new Error(result.logs.map(String).join("\n"));
    const inputs = Object.keys(result.metafile!.inputs);
    expect(inputs.some(input => installed.relativeInput(input)?.startsWith("core/"))).toBe(true);
    // No copy of the retired in-repo runtime/ tree; installed packages (bash-web's src/runtime/) are fine.
    expect(inputs.some(input => !input.includes("node_modules/") && input.split("/").includes("runtime"))).toBe(false);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    scratches.delete(scratch);
  }
});
