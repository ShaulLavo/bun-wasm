// Runs a wasm32-wasip1 binary under the browser shim, from the command line, to compare against wasmtime.
//   bun scripts/run.ts <file.wasm> [args…]
// The guest sees the same seeded in-memory filesystem as the playground (cwd /home/user).
// WASI_TRACE=1 logs every syscall to stderr. NET=0 leaves out the networking slots (fetch, Bun.serve);
// SLOTS=imports installs them as calls through the WASI import (the playground's ?slots=imports).
// Guest servers are served on real 127.0.0.1 ports by the helper worker (scripts/net-helper.ts).
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { HOME, examples } from "../src/examples";
import { MemFS } from "../src/fs";
import { NetHost } from "../src/net/host";
import { createRing } from "../src/net/ring";
import { HOST_CALL_FD, installHostSlots, installHostSlotsViaImport } from "../src/net/trampoline";
import { Wasi } from "waffle/core";
import { ProcessABI, ProcessSignalExit } from "waffle/proc/abi";
import { ExecutableRegistry } from "waffle/proc/registry";
import { ProcessSupervisor } from "waffle/proc/supervisor";
import { instantiateLinkPlan, prepareLinkPlan } from "waffle/link";
import { engineLinkPlan } from "../../src/quickjs-program.ts";
import { startEngineHost } from "../src/engine-host.js";

const [wasmPath, ...args] = process.argv.slice(2);
if (!wasmPath) {
  console.error("usage: bun scripts/run.ts <file.wasm> [args…]");
  process.exit(2);
}
const fs = new MemFS();
fs.mkdirp("/tmp");
for (const [name, source] of Object.entries(examples)) fs.writeFile(`${HOME}/${name}`, source);

function seedGuestTree(source: string, target: string): void {
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const sourcePath = `${source}/${entry.name}`;
    const targetPath = `${target}/${entry.name}`;
    if (entry.isDirectory()) {
      fs.mkdirp(targetPath);
      seedGuestTree(sourcePath, targetPath);
      continue;
    }
    if (!entry.isFile() || lstatSync(sourcePath).isSymbolicLink()) continue;
    fs.writeFile(targetPath, readFileSync(sourcePath));
  }
}

const guestNodeModules = process.env.BUNWASM_P1_GUEST_NODE_MODULES;
if (guestNodeModules) {
  fs.mkdirp(`${HOME}/node_modules`);
  seedGuestTree(guestNodeModules, `${HOME}/node_modules`);
}

function testEnv(): Record<string, string> {
  return Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[0].startsWith("TEST_") && e[1] !== undefined));
}

type RelayInit = { endpoint: string; token: string; origin: string };
function relayInit(): RelayInit | undefined {
  const endpoint = process.env.BUNWASM_P1_RELAY_ENDPOINT;
  const token = process.env.BUNWASM_P1_RELAY_TOKEN;
  if (endpoint === undefined && token === undefined) return undefined;
  if (!endpoint || !token) throw new Error("P1 relay endpoint and token must be supplied together");
  return { endpoint, token, origin: process.env.BUNWASM_P1_RELAY_ORIGIN ?? "http://localhost:3000" };
}

function guestEnv(): Record<string, string> {
  const password = process.env.BUNWASM_P1_PG_PASSWORD;
  return password === undefined ? testEnv() : { ...testEnv(), PGPASSWORD: password };
}

async function disposeWorker(worker: Worker): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type !== "disposed") return;
      cleanup();
      resolve();
    };
    const onError = (event: ErrorEvent) => {
      cleanup();
      reject(new Error(event.message || "network helper worker failed during disposal"));
    };
    const cleanup = () => {
      worker.removeEventListener("message", onMessage);
      worker.removeEventListener("error", onError);
    };
    worker.addEventListener("message", onMessage);
    worker.addEventListener("error", onError);
    worker.postMessage({ type: "dispose" });
  });
}

const cell = new Int32Array(new SharedArrayBuffer(4));
const coreBytes = readFileSync(wasmPath);
const module = new WebAssembly.Module(coreBytes);
const processImports: Record<string, (...args: number[]) => number> = {};
const wasi = new Wasi({
  hostCallFd: HOST_CALL_FD,
  namespaces: { runtime_proc: processImports },
  args: ["bun", ...args],
  // TEST_* variables pass through (TEST_SERVER for the network fixtures).
  env: { HOME, PWD: HOME, USER: "user", TERM: "xterm-256color", TMPDIR: "/tmp", ...guestEnv() },
  fs,
  preopens: { "/": "/" },
  stdout: (data) => process.stdout.write(data),
  stderr: (data) => process.stderr.write(data),
  sleep: (ms) => void Atomics.wait(cell, 0, 0, ms),
  trace: process.env.WASI_TRACE ? (line) => process.stderr.write(`[wasi] ${line}\n`) : undefined,
});
const supervisor = new ProcessSupervisor({
  registry: new ExecutableRegistry(),
  launch() { throw new Error("The CLI shim has no registered child executables"); },
});
const pid = supervisor.createRoot({ descriptors: wasi.descriptors });
const root = supervisor.get(pid)!;
let instance: WebAssembly.Instance;
let linkedGroup: ReturnType<typeof instantiateLinkPlan> | undefined;
let helper: Worker | undefined;
let host: NetHost | undefined;
const abi = new ProcessABI({
  memory: () => instance.exports.memory as WebAssembly.Memory,
  descriptors: wasi.descriptors, fs, pid, service: supervisor,
  signals: root,
});
Object.assign(processImports, abi.imports);
if (process.env.BUNWASM_P1_TRACE_PROC) {
  for (const [name, fn] of Object.entries(processImports)) {
    processImports[name] = (...values) => {
      process.stderr.write(`[proc] ${name}\n`);
      return fn(...values);
    };
  }
}
const enginePath = process.env.BUNWASM_P1_ENGINE_WASM;
if (enginePath) {
  const planSource = await engineLinkPlan({ kind: "quickjs", core: coreBytes, side: readFileSync(enginePath) });
  const plan = await prepareLinkPlan(planSource);
  linkedGroup = instantiateLinkPlan(plan, {
    wasi,
    coreImports: wasi.imports(module),
    checkActive() {},
    bindMemory(memory) { wasi.bindMemory(memory); },
  });
  linkedGroup.initialize();
  instance = linkedGroup.entry;
} else {
  instance = new WebAssembly.Instance(module, wasi.imports(module));
}
if (process.env.NET !== "0") {
  // The helper needs its own thread: this one blocks inside bun.wasm until it exits.
  const ring = createRing();
  helper = new Worker(new URL("./net-helper.ts", import.meta.url).href);
  helper.postMessage({ type: "init", ring, relay: relayInit() });
  host = new NetHost(ring, (req, transfer = []) => helper!.postMessage(req, transfer));
  host.attach(instance.exports.memory as WebAssembly.Memory);
  if (process.env.SLOTS === "imports") wasi.hostCall = installHostSlotsViaImport(instance, host.slots());
  else installHostSlots(instance, host.slots());
}
let code: number;
try {
  const ready = instance.exports.bunwasm_ready;
  const runEngineHost = async () => startEngineHost({
    instance,
    moduleUrls: "data",
    fetch: globalThis.fetch.bind(globalThis),
    net: host?.engineNet(),
    onExit: exit => { code = exit; },
  });
  if (enginePath && typeof ready !== "function") {
    code = await runEngineHost();
  } else {
    code = wasi.start(instance);
    const readyValue = typeof ready === "function" ? ready() : -1;
    if (process.env.BUNWASM_P1_TRACE_PROC) process.stderr.write(`[engine] start=${code} ready=${readyValue} net=${host ? "yes" : "no"}\n`);
    if (code === 0 && readyValue === 1) code = await runEngineHost();
  }
}
catch (error) {
  if (!(error instanceof ProcessSignalExit)) throw error;
  code = error.status;
} finally {
  try {
    linkedGroup?.dispose();
    supervisor.dispose();
  } finally {
    try {
      host?.dispose();
    } finally {
      if (helper) {
        try {
          await disposeWorker(helper);
        } finally {
          await helper.terminate();
        }
      }
    }
  }
}
process.exit(code);
