import type { ProcessRuntime } from "./process-runtime.js";
import { FilesystemClient } from "waffle/fs/client";
import { BunWasmExecutableConflictError, createExecutable, matchesMarker, rollbackExecutables } from "./executable-marker.js";
export { BunWasmExecutableConflictError } from "./executable-marker.js";
import { BUN_WASM_ASSET, loadBunPmWasm, loadBunWasm, type BunWasmFile, type LoadBunWasmOptions } from "./assets.js";

import type { BunNetworkOptions } from "../web/src/net/helper.js";
import { bunLauncher } from "../web/src/bun-launcher.js";
import { isPairedEngine, pairedEngines, programKind, type Engine } from "./engine-kind.js";
import { ENGINE_BIN } from "./executable-paths.js";
import { packageService } from "./package-continuation-installation.js";
import { PACKAGE_CONTINUATION } from "./package-continuation-binding.js";
export type { Engine } from "./engine-kind.js";

export interface BunAdapterOptions extends LoadBunWasmOptions {
  readonly network?: BunNetworkOptions;
  /** Bundler-produced module worker URL running bun-wasm/worker. */
  readonly workerUrl: string | URL;
  /** Bundler-produced module worker URL running bun-wasm/notification-worker (fs.watch wakes). */
  readonly notificationWorkerUrl: string | URL;
  /** Engine for the registered executable; defaults to browser. */
  readonly engine?: Engine;
  /** Absolute canonical executable paths; defaults to bun, node and nodejs in the selected engine bin directory. */
  readonly executables?: readonly string[];
  /** Loads bun-tools.wasm for `bun lint`, `bun fmt` and `bun check`, on their first use. Without it they exit 1. */
  readonly loadTools?: () => Promise<WebAssembly.Module>;
  /** Loads bun-pm.wasm for package-manager commands (`install`, `add`, `remove`, `update`, `pm`, etc.), on their first use. */
  readonly loadPm?: () => Promise<WebAssembly.Module>;
  /** Verified descriptor for `bun-pm.wasm` when not supplying `loadPm`. */
  readonly pmAsset?: BunWasmFile;
  /** Direct URL override for `bun-pm.wasm` when not supplying `loadPm`. */
  readonly pmUrl?: string | URL;
}

function siblingPmUrl(coreUrl: string | URL): string {
  const raw = coreUrl.toString();
  const pmFile = raw.split(/[?#]/, 1)[0]!.endsWith(".gz") ? "bun-pm.wasm.gz" : "bun-pm.wasm";
  const base = typeof globalThis.location?.href === "string" ? globalThis.location.href : undefined;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) return new URL(pmFile, raw).href;
  if (base) return new URL(pmFile, new URL(raw, base)).href;
  const slash = raw.lastIndexOf("/");
  return slash >= 0 ? `${raw.slice(0, slash + 1)}${pmFile}` : pmFile;
}

function isContentAddressedCoreUrl(coreUrl: string): boolean {
  try {
    return /^\/[a-f0-9]{64}\/[^/]+\.wasm(?:\.gz)?$/i.test(new URL(coreUrl).pathname);
  } catch {
    return false;
  }
}

function pmLoader(options: BunAdapterOptions): (() => Promise<WebAssembly.Module>) | undefined {
  if (options.loadPm) return onceLoader(options.loadPm);
  if (options.pmAsset || options.pmUrl) {
    return onceLoader(() => loadBunPmWasm({ pmAsset: options.pmAsset, pmUrl: options.pmUrl, fetch: options.fetch }));
  }
  if (options.wasmUrl) {
    const derivedUrl = siblingPmUrl(options.wasmUrl);
    return onceLoader(() => loadBunPmWasm({ pmUrl: derivedUrl, fetch: options.fetch }));
  }
  if (options.asset) {
    if (options.asset.pm) {
      const pmAsset = options.asset.pm;
      return onceLoader(() => loadBunPmWasm({ pmAsset, fetch: options.fetch }));
    }
    const derivedUrl = siblingPmUrl(options.asset.core.url);
    return onceLoader(() => loadBunPmWasm({ pmUrl: derivedUrl, fetch: options.fetch }));
  }
  if (options.module || !BUN_WASM_ASSET) return undefined;
  if (BUN_WASM_ASSET.pm) {
    const pmAsset = BUN_WASM_ASSET.pm;
    return onceLoader(() => loadBunPmWasm({ pmAsset, fetch: options.fetch }));
  }
  // Pre-split published descriptors live at `/<core-sha256>/bun.wasm.gz` without a sibling
  // `bun-pm.wasm.gz` and already include the installer inside the core guest.
  if (isContentAddressedCoreUrl(BUN_WASM_ASSET.core.url)) return undefined;
  const derivedUrl = siblingPmUrl(BUN_WASM_ASSET.core.url);
  return onceLoader(() => loadBunPmWasm({ pmUrl: derivedUrl, fetch: options.fetch }));
}

export interface BunAdapterInstallation {
  /** Unregister this install. Existing processes and filesystem markers keep going. */
  dispose(): void;
}

const installations = new WeakMap<ProcessRuntime, BunAdapterInstallation>();
const installing = new WeakSet<ProcessRuntime>();
function onceLoader(load: () => Promise<WebAssembly.Module>): () => Promise<WebAssembly.Module> {
  let loading: Promise<WebAssembly.Module> | undefined;
  return () => loading ??= load().catch(error => { loading = undefined; throw error; });
}

function moduleLoader(options: BunAdapterOptions, engine: Engine): () => Promise<WebAssembly.Module> {
  return onceLoader(() => selectedModule(options, engine));
}

async function selectedModule(options: BunAdapterOptions, engine: Engine): Promise<WebAssembly.Module> {
  const module = await loadBunWasm(options);
  const expected = engine === "browser" ? "single" : engine;
  const declared = programKind(module);
  if (declared !== expected) throw new TypeError(`Selected ${engine} core declares ${declared}`);
  return module;
}

/** Register Bun on a caller-owned Runtime, provisioning executable files without reserving a root. */
export async function installBunAdapters(runtime: ProcessRuntime, options: BunAdapterOptions): Promise<BunAdapterInstallation> {
  if (installations.has(runtime) || installing.has(runtime)) throw new Error("bun-wasm adapters are already installed on this Runtime");
  if (!options?.workerUrl?.toString()) throw new TypeError("workerUrl is required");
  if (!options.notificationWorkerUrl?.toString()) throw new TypeError("notificationWorkerUrl is required");
  const engine = options.engine ?? "browser";
  if (engine !== "browser" && !isPairedEngine(engine)) throw new TypeError(`Unknown Bun engine: ${engine}`);
  if (engine !== "browser" && !options.module && !options.asset) {
    throw new TypeError(`${engine} requires its matching guest module or asset descriptor`);
  }
  const names = Array.from(options.executables ?? [`${ENGINE_BIN[engine]}/bun`, `${ENGINE_BIN[engine]}/node`, `${ENGINE_BIN[engine]}/nodejs`]);
  for (const name of names) {
    if (!name.startsWith("/") || name === "/" || name.includes("\0")
      || name.slice(1).split("/").some(part => !part || part === "." || part === "..")) {
      throw new TypeError(`Bun executable path must be absolute and canonical: ${name}`);
    }
  }
  const unregisters: Array<() => void> = [];
  const markers = names.concat([PACKAGE_CONTINUATION]);
  const created: string[] = [];
  let filesystem: FilesystemClient | undefined;
  let packages: ReturnType<typeof packageService> | undefined;
  installing.add(runtime);
  try {
    // The page-side ordering primitive waits for previously queued writes without
    // consuming their explicit-drain-owned failure. The fork has no page write queue:
    // every installer operation observes only its own completion, including EEXIST.
    await runtime.filesystem.resolvePath("/");
    filesystem = new FilesystemClient(runtime.filesystem.fork());
    packages = packageService(runtime);
    const defaults: readonly Engine[] = pairedEngines;
    const adapters = defaults.concat(["browser"], engine === "spidermonkey" ? [engine] : []);
    const loadTools = options.loadTools && onceLoader(options.loadTools);
    const loadPm = pmLoader(options);
    for (const name of adapters) unregisters.push(runtime.registerAdapter(`bun:${name}`, bunLauncher(name, { workerUrl: options.workerUrl.toString(), notificationWorkerUrl: options.notificationWorkerUrl.toString(), loadTools, loadPm, runtime, network: options.network })));
    const loadModule = moduleLoader(options, engine);
    for (const name of names) unregisters.push(runtime.registerProgram(name, {
      adapter: `bun:${engine}`, cooperative: true, module: loadModule,
    }));
    // Check every path before creating any files, so a conflict cannot leave a partial install.
    for (const name of markers) {
      const entry = await filesystem.asyncCall("lookup", [name]);
      if (entry && (entry.kind !== "file" || !matchesMarker(await filesystem.asyncCall("readFile", [name])))) {
        throw new BunWasmExecutableConflictError(name);
      }
    }
    for (const name of markers) {
      await filesystem.asyncCall("mkdirp", [name.slice(0, name.lastIndexOf("/")) || "/"]);
      if (await createExecutable(filesystem, name)) created.push(name);
    }
  } catch (error) {
    for (const unregister of unregisters.reverse()) unregister();
    packages?.rollback();
    if (filesystem) await rollbackExecutables(filesystem, created);
    throw error;
  } finally {
    try { filesystem?.dispose(); }
    finally { installing.delete(runtime); }
  }
  let active = true;
  const installation: BunAdapterInstallation = {
    dispose() {
      if (!active) return;
      active = false;
      for (const unregister of unregisters.splice(0).reverse()) unregister();
      packages?.dispose();
      if (installations.get(runtime) === installation) installations.delete(runtime);
    },
  };
  packages?.commit();
  installations.set(runtime, installation);
  return installation;
}

