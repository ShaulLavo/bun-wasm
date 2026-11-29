import assert from "node:assert/strict";
import { closeSync, constants, fstatSync, mkdtempSync, openSync, readSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isMainThread, parentPort, workerData } from "node:worker_threads";
import { createNodeWorker } from "../../scripts/node-worker.ts";
import { NodeProcessBroker } from "../../scripts/node-spawn.ts";
import { releaseNodeFile, type NodeFileHoldMessage, type NodeFileToken } from "../../scripts/node-process.ts";
import type { WorkerProcessTransport } from "waffle/proc/worker-client";

interface ProbeData {
  mode: "reuse-on-exit" | "terminate-opened" | "terminate-inherited";
  fileA: string;
  fileB?: string;
  slot?: number;
  transport: WorkerProcessTransport;
  gate: SharedArrayBuffer;
}

function makeToken(osFd: number, refs: number): NodeFileToken {
  const state = new SharedArrayBuffer(24);
  new Int32Array(state, 0, 4).set([refs, 0, 0, 0]);
  new BigInt64Array(state, 16, 1)[0] = 0n;
  return { kind: "node-file", osFd, state, readable: true, writable: false, append: false };
}

function assertClosed(fd: number): void {
  assert.throws(() => fstatSync(fd), (err: NodeJS.ErrnoException) => err.code === "EBADF");
}

function runWorker(data: ProbeData): void {
  const transportData = data.transport.data as { nodeFilePending: SharedArrayBuffer; nodeFileInherited: SharedArrayBuffer };
  const pending = new Int32Array(transportData.nodeFilePending);
  const inherited = new Int32Array(transportData.nodeFileInherited);
  const gate = new Int32Array(data.gate);
  if (data.mode === "reuse-on-exit") {
    const fd = openSync(data.fileA, constants.O_RDONLY);
    pending[0] = fd;
    const token = makeToken(fd, 2);
    const heldBuf = new SharedArrayBuffer(4);
    new Int32Array(heldBuf)[0] = 1;
    const msg: NodeFileHoldMessage = { type: "node-file-hold", slot: 0, token, held: heldBuf };
    parentPort!.postMessage(msg);
    parentPort!.postMessage({ type: "ready", fd, token });
    Atomics.wait(gate, 0, 0);
    // Worker releases its own ref cleanly (pending cleared before release).
    Atomics.compareExchange(pending, 0, fd, 0);
    if (Atomics.compareExchange(new Int32Array(heldBuf), 0, 1, 0) === 1) releaseNodeFile(token);
    return;
  }
  if (data.mode === "terminate-opened") {
    const fdTracked = openSync(data.fileA, constants.O_RDONLY);
    pending[0] = fdTracked;
    const token = makeToken(fdTracked, 1);
    const heldBuf = new SharedArrayBuffer(4);
    new Int32Array(heldBuf)[0] = 1;
    const msg: NodeFileHoldMessage = { type: "node-file-hold", slot: 0, token, held: heldBuf };
    parentPort!.postMessage(msg);
    // Second FD sits only in the synchronous pending SAB (simulating terminate before postMessage delivery).
    const fdPending = openSync(data.fileB!, constants.O_RDONLY);
    pending[1] = fdPending;
    parentPort!.postMessage({ type: "ready", fds: [fdTracked, fdPending] });
    Atomics.wait(gate, 0, 0);
    return;
  }
  // terminate-inherited: mark inherited slot held and block until forcefully terminated.
  Atomics.store(inherited, data.slot!, 1);
  parentPort!.postMessage({ type: "ready" });
  Atomics.wait(gate, 0, 0);
}

async function runMain(): Promise<void> {
  const scratch = mkdtempSync(join(process.argv[2] ?? tmpdir(), "bun-wasm-node-fd-owner-"));
  const module = new WebAssembly.Module(Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0]));
  try {
    const fileA = join(scratch, "a.txt");
    const fileB = join(scratch, "b.txt");
    const fileC = join(scratch, "c.txt");
    writeFileSync(fileA, "AAA");
    writeFileSync(fileB, "BBB");
    writeFileSync(fileC, "CCC");

    // 1. Worker exit after cross-thread close + OS FD reuse must NOT close the replacement FD.
    const broker1 = new NodeProcessBroker({ module, launch() { throw new Error("unused"); } });
    try {
      const gate = new SharedArrayBuffer(4);
      const worker = createNodeWorker(new URL(import.meta.url), {
        workerData: { mode: "reuse-on-exit", fileA, transport: broker1.root, gate } satisfies ProbeData,
      }, 16);
      broker1.attach(worker, broker1.root);
      const ready = await new Promise<{ fd: number; token: NodeFileToken }>(resolve => {
        worker.on("message", (msg: { type?: string; fd?: number; token?: NodeFileToken }) => {
          if (msg?.type === "ready") resolve({ fd: msg.fd!, token: msg.token! });
        });
      });
      // Drop main's ref, let worker drop its ref and exit; or close here first to reuse FD before exit.
      releaseNodeFile(ready.token); // ref 2 -> 1
      Atomics.store(new Int32Array(gate), 0, 1);
      Atomics.notify(new Int32Array(gate), 0, 1);
      await new Promise<void>(resolve => worker.once("exit", () => resolve()));
      assertClosed(ready.fd);

      // Now test reuse WHILE worker is still alive: worker opens fd, main closes last ref, main
      // opens replacement reusing the exact same fd number, then worker exits normally.
      const brokerReuse = new NodeProcessBroker({ module, launch() { throw new Error("unused"); } });
      try {
        const reuseGate = new SharedArrayBuffer(4);
        const reuseWorker = createNodeWorker(new URL(import.meta.url), {
          workerData: { mode: "reuse-on-exit", fileA, transport: brokerReuse.root, gate: reuseGate } satisfies ProbeData,
        }, 16);
        brokerReuse.attach(reuseWorker, brokerReuse.root);
        const opened = await new Promise<{ fd: number; token: NodeFileToken }>(resolve => {
          reuseWorker.on("message", (msg: { type?: string; fd?: number; token?: NodeFileToken }) => {
            if (msg?.type === "ready") resolve({ fd: msg.fd!, token: msg.token! });
          });
        });
        // Close BOTH refs from main so the OS frees opened.fd BEFORE reuseWorker exits.
        releaseNodeFile(opened.token);
        releaseNodeFile(opened.token);
        assertClosed(opened.fd);
        const sentinelFd = openSync(fileB, constants.O_RDONLY);
        assert.equal(sentinelFd, opened.fd, "OS should reuse the lowest freed FD number");
        Atomics.store(new Int32Array(reuseGate), 0, 1);
        Atomics.notify(new Int32Array(reuseGate), 0, 1);
        await new Promise<void>(resolve => reuseWorker.once("exit", () => resolve()));
        const buf = Buffer.alloc(3);
        assert.equal(readSync(sentinelFd, buf, 0, 3, 0), 3);
        assert.equal(buf.toString("utf8"), "BBB");
        closeSync(sentinelFd);
      } finally {
        await brokerReuse.dispose();
      }
    } finally {
      await broker1.dispose();
    }

    // 2. Forceful worker.terminate() closes both tracked and pending-SAB FDs cleanly.
    const broker2 = new NodeProcessBroker({ module, launch() { throw new Error("unused"); } });
    try {
      const gate = new SharedArrayBuffer(4);
      const worker = createNodeWorker(new URL(import.meta.url), {
        workerData: { mode: "terminate-opened", fileA, fileB, transport: broker2.root, gate } satisfies ProbeData,
      }, 16);
      broker2.attach(worker, broker2.root);
      const fds = await new Promise<number[]>(resolve => {
        worker.on("message", (msg: { type?: string; fds?: number[] }) => {
          if (msg?.type === "ready") resolve(msg.fds!);
        });
      });
      // Both FDs are live while worker is blocked.
      for (const fd of fds) fstatSync(fd);
      const exited = new Promise<void>(resolve => worker.once("exit", () => resolve()));
      await worker.terminate();
      await exited;
      for (const fd of fds) assertClosed(fd);
    } finally {
      await broker2.dispose();
    }

    // 3. Forceful worker.terminate() releases inherited NodeFileToken ref without leaking.
    const broker3 = new NodeProcessBroker({ module, launch() { throw new Error("unused"); } });
    try {
      const inheritedFd = openSync(fileC, constants.O_RDONLY);
      const token = makeToken(inheritedFd, 2);
      const slot = broker3.root.resources.push(token) - 1;
      // Match the populated resources array shape of a spawned child transport.
      const inheritedBuf = new SharedArrayBuffer(broker3.root.resources.length * 4);
      (broker3.root.data as Record<string, unknown>).nodeFileInherited = inheritedBuf;
      const gate = new SharedArrayBuffer(4);
      (broker3 as unknown as { workerFiles: Map<WorkerProcessTransport, { inherited: Int32Array }> }).workerFiles.get(broker3.root)!.inherited = new Int32Array(inheritedBuf);
      const worker = createNodeWorker(new URL(import.meta.url), {
        workerData: { mode: "terminate-inherited", fileA: fileC, slot, transport: broker3.root, gate } satisfies ProbeData,
      }, 16);
      broker3.attach(worker, broker3.root);
      await new Promise<void>(resolve => {
        worker.on("message", (msg: { type?: string }) => {
          if (msg?.type === "ready") resolve();
        });
      });
      // Main drops its ref; FD stays open while worker holds its inherited ref.
      releaseNodeFile(token);
      fstatSync(inheritedFd);
      const exited = new Promise<void>(resolve => worker.once("exit", () => resolve()));
      await worker.terminate();
      await exited;
      assertClosed(inheritedFd);
    } finally {
      await broker3.dispose();
    }

    console.log("node file ownership ok");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (isMainThread) {
  await runMain();
} else {
  runWorker(workerData as ProbeData);
}
