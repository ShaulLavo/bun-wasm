// Runs a wasm32-wasip1 binary under the browser shim, from the command line, to compare against wasmtime.
//   bun scripts/run.ts <file.wasm> [args…]
// The guest sees the same seeded in-memory filesystem as the playground (cwd /home/user).
// WASI_TRACE=1 logs every syscall to stderr. NET=0 leaves out the networking slots (fetch, Bun.serve);
// SLOTS=imports installs them as calls through the WASI import (the playground's ?slots=imports).
// Guest servers are served on real 127.0.0.1 ports by the helper worker (scripts/net-helper.ts).
import { HOME, examples } from "../src/examples";
import { NetHost } from "../src/net/host";
import { createRing } from "../src/net/ring";
import { HOST_CALL_FD, installHostSlots, installHostSlotsViaImport } from "../src/net/trampoline";
import { Wasi, type Stream } from "waffle/adapter/worker";
import { ProcessABI, ProcessSignalExit } from "waffle/adapter/worker";
import { ExecutableRegistry, FilesystemClient, SharedFilesystem } from "waffle/adapter/host";
import { ProcessSupervisor } from "waffle/adapter/node";
import { adoptLinkPlan, instantiateLinkPlan, type LinkedGroup } from "waffle/adapter/host";
import { loadNodeProgram } from "./node-linked";

const [wasmPath, ...args] = process.argv.slice(2);
if (!wasmPath) {
  console.error("usage: bun scripts/run.ts <file.wasm> [args…]");
  process.exit(2);
}
// Waffle's kernel worker owns the tree; this thread blocks on its lane like a guest worker.
const kernel = new SharedFilesystem({ storage: "memory", worker: new URL(import.meta.resolve("waffle/workers/fs")) });
await kernel.mkdirp("/tmp");
for (const [name, source] of Object.entries(examples)) await kernel.writeFile(`${HOME}/${name}`, source);
const fs = new FilesystemClient(kernel.fork());

// Output redirected to a file or pipe reaches the guest as a pipe, not a terminal, so its isatty
// and colour decisions match the host stream. A terminal keeps Waffle's default terminal stream.
function hostOutput(stream: NodeJS.WriteStream): Stream | undefined {
  if (stream.isTTY) return undefined;
  const write = (chunks: readonly Uint8Array[]) => {
    let total = 0;
    for (const chunk of chunks) {
      if (chunk.length > 0) stream.write(chunk.slice());
      total += chunk.length;
    }
    return total;
  };
  return { kind: "pipe", read: () => 0, write, tryWrite: write, readiness: () => ({ readable: false, writable: true, hangup: false }) };
}

function testEnv(): Record<string, string> {
  return Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[0].startsWith("TEST_") && e[1] !== undefined));
}

const cell = new Int32Array(new SharedArrayBuffer(4));
const program = await loadNodeProgram(wasmPath);
const processImports: Record<string, (...args: number[]) => number> = {};
const wasi = new Wasi({
  hostCallFd: HOST_CALL_FD,
  namespaces: { runtime_proc: processImports, bun_package_scripts: { handoff: () => { abi.imports.signal!(0, 4); return -58; } } },
  args: ["bun", ...args],
  // TEST_* variables pass through (TEST_SERVER for the network fixtures).
  env: { HOME, PWD: HOME, USER: "user", TERM: "xterm-256color", TMPDIR: "/tmp", ...testEnv() },
  fs,
  preopens: { "/": "/" },
  stdout: (data) => process.stdout.write(data),
  stderr: (data) => process.stderr.write(data),
  stdio: { 1: hostOutput(process.stdout), 2: hostOutput(process.stderr) },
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
function memory(): WebAssembly.Memory {
  const value = instance.exports.memory;
  if (!(value instanceof WebAssembly.Memory)) throw new TypeError("CLI program must export memory");
  return value;
}
const abi = new ProcessABI({
  memory,
  descriptors: wasi.descriptors, fs, pid, processIdentity: root.processIdentity, service: supervisor,
  signals: root,
});
Object.assign(processImports, abi.imports);
let linked: LinkedGroup | undefined;
let helper: Worker | undefined;
let code: number;
try {
  if (program.linkPlan) {
    linked = instantiateLinkPlan(adoptLinkPlan(program.linkPlan), {
      wasi, coreImports: wasi.imports(program.module), checkActive() {},
    });
    instance = linked.entry;
  } else instance = new WebAssembly.Instance(program.module, wasi.imports(program.module));
  if (process.env.NET !== "0") {
    // The helper needs its own thread: this one blocks inside bun.wasm until it exits.
    const ring = createRing();
    const worker = helper = new Worker(new URL("./net-helper.ts", import.meta.url).href);
    worker.postMessage({ type: "init", ring });
    const host = new NetHost(ring, (req, transfer = []) => worker.postMessage(req, transfer));
    host.attach(memory());
    if (process.env.SLOTS === "imports") wasi.hostCall = installHostSlotsViaImport(instance, host.slots());
    else installHostSlots(instance, host.slots());
  }
  linked?.initialize();
  code = wasi.start(instance);
}
catch (error) {
  if (!(error instanceof ProcessSignalExit)) throw error;
  code = error.status;
} finally {
  try { await helper?.terminate(); }
  finally {
    try { linked?.dispose(); }
    finally { supervisor.dispose(); }
  }
}
process.exit(code);
