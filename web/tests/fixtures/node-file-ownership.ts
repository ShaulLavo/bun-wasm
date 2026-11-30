import assert from "node:assert/strict";
import { closeSync, constants, fstatSync, mkdtempSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WASI } from "node:wasi";
import { isMainThread, parentPort, threadId, workerData } from "node:worker_threads";
import { createNodeWorker } from "../../scripts/node-worker.ts";
import { NodeProcessBroker } from "../../scripts/node-spawn.ts";
import { createNodeProcess, nodeStdioCodec, releaseNodeFile, type NodeFileHoldMessage, type NodeFileToken, type NodeWasiImports } from "../../scripts/node-process.ts";
import { createWorkerProcessTransport, type WorkerProcessTransport } from "waffle/proc/worker-client";

interface ProbeData {
  mode: "reuse-on-exit" | "terminate-opened" | "terminate-inherited" | "lock-and-hold" | "read-shared-token" | "churn-holds";
  fileA: string;
  fileB?: string;
  slot?: number;
  token?: NodeFileToken;
  transport: WorkerProcessTransport;
  gate: SharedArrayBuffer;
}

function makeToken(osFd: number, refs: number): NodeFileToken {
  const state = new SharedArrayBuffer(32);
  const ctrl = new Int32Array(state, 0, 8);
  ctrl.set([refs, 0, 0, 0]);
  ctrl[6] = -1;
  new BigInt64Array(state, 16, 1)[0] = 0n;
  return { kind: "node-file", osFd, state, readable: true, writable: false, append: false };
}

function withMinimalWasiGuest(
  scratch: string,
  beforeInstall: ((imports: NodeWasiImports) => void) | undefined,
  run: (ctx: { bytes: Uint8Array; view: DataView; preview1: NodeWasiImports["wasi_snapshot_preview1"]; allRights: bigint }) => void,
): void {
  const guest = new WebAssembly.Module(Uint8Array.from([
    0, 97, 115, 109, 1, 0, 0, 0,
    1, 4, 1, 96, 0, 0,
    3, 2, 1, 0,
    5, 3, 1, 0, 1,
    7, 19, 2, 6, 109, 101, 109, 111, 114, 121, 2, 0, 6, 95, 115, 116, 97, 114, 116, 0, 0,
    10, 4, 1, 2, 0, 11,
  ]));
  const proc = createNodeProcess({
    transport: createWorkerProcessTransport(),
    preopenCount: 1,
    preopens: { "/": scratch },
    postMessage() {},
    finish(code): never { throw new Error(`unexpected exit ${code}`); },
  });
  try {
    const wasi = new WASI({ version: "preview1", preopens: { "/": scratch }, env: {}, args: [], returnOnExit: true });
    const imports = wasi.getImportObject() as NodeWasiImports;
    beforeInstall?.(imports);
    let instance: WebAssembly.Instance | undefined;
    proc.install(imports, () => instance!);
    instance = new WebAssembly.Instance(guest, imports);
    wasi.start(instance as Parameters<typeof wasi.start>[0]);
    const memory = instance.exports.memory as WebAssembly.Memory;
    const bytes = new Uint8Array(memory.buffer);
    const view = new DataView(memory.buffer);
    const preview1 = imports.wasi_snapshot_preview1;
    assert.equal(preview1.fd_fdstat_get!(3, 512), 0);
    const allRights = view.getBigUint64(528, true);
    run({ bytes, view, preview1, allRights });
  } finally {
    proc.dispose();
  }
}

function testWasiRightsAndAppendClear(scratch: string): void {
  withMinimalWasiGuest(scratch, undefined, ({ bytes, view, preview1, allRights }) => {
    const writeRight = 1n << 6n;

    const openAppend = (name: string): number => {
      const encoded = new TextEncoder().encode(name);
      bytes.set(encoded, 256);
      // oflags = O_CREAT(1) | O_TRUNC(8) = 9, fdflags = APPEND(1)
      const err = (preview1.path_open as (...args: unknown[]) => number)(3, 1, 256, encoded.length, 9, allRights, allRights, 1, 512);
      assert.equal(err, 0);
      return view.getUint32(512, true);
    };

    // 4a. Removing FD_WRITE via fd_fdstat_set_rights causes fd_pwrite to fail with ENOTCAPABLE (76).
    const fdRights = openAppend("rights.txt");
    bytes.set(new TextEncoder().encode("abc"), 1024);
    view.setUint32(128, 1024, true);
    view.setUint32(132, 3, true);
    assert.equal(preview1.fd_write!(fdRights, 128, 1, 512), 0);
    assert.equal(view.getUint32(512, true), 3);
    assert.equal((preview1.fd_fdstat_set_rights as (...args: unknown[]) => number)(fdRights, allRights & ~writeRight, allRights), 0);
    bytes[1024] = 0x58; // 'X'
    view.setUint32(132, 1, true);
    assert.equal((preview1.fd_pwrite as (...args: unknown[]) => number)(fdRights, 128, 1, 0n, 512), 76);
    assert.equal(readFileSync(join(scratch, "rights.txt"), "utf8"), "abc");
    assert.equal(preview1.fd_close!(fdRights), 0);

    // 4b. Clearing O_APPEND via fd_fdstat_set_flags makes fd_pwrite at offset 0 overwrite "abc" -> "Xbc",
    // while unsupported sync flags (SYNC = 16) fail with EINVAL (28) without altering reported flags.
    const fdAppend = openAppend("append-clear.txt");
    bytes.set(new TextEncoder().encode("abc"), 1024);
    view.setUint32(128, 1024, true);
    view.setUint32(132, 3, true);
    assert.equal(preview1.fd_write!(fdAppend, 128, 1, 512), 0);
    assert.equal(preview1.fd_fdstat_set_flags!(fdAppend, 16), 28);
    assert.equal(preview1.fd_fdstat_get!(fdAppend, 512), 0);
    assert.equal(view.getUint16(514, true), 1);
    assert.equal(preview1.fd_fdstat_set_flags!(fdAppend, 4), 0);
    assert.equal(preview1.fd_fdstat_get!(fdAppend, 512), 0);
    assert.equal(view.getUint16(514, true), 4);
    assert.equal(preview1.fd_fdstat_set_flags!(fdAppend, 0), 0);
    assert.equal(preview1.fd_fdstat_get!(fdAppend, 512), 0);
    assert.equal(view.getUint16(514, true), 0);
    bytes[1024] = 0x58; // 'X'
    view.setUint32(132, 1, true);
    assert.equal((preview1.fd_pwrite as (...args: unknown[]) => number)(fdAppend, 128, 1, 0n, 512), 0);
    assert.equal(view.getUint32(512, true), 1);
    assert.equal(readFileSync(join(scratch, "append-clear.txt"), "utf8"), "Xbc");
    assert.equal(preview1.fd_close!(fdAppend), 0);

    // 4b-bis. Opening with NONBLOCK (fdflags = 4) and narrowed rights preserves both on fd_fdstat_get.
    const nonblockName = new TextEncoder().encode("nonblock.txt");
    bytes.set(nonblockName, 256);
    const narrowedBase = 0x200040n; // FD_WRITE | FD_FILESTAT_GET
    assert.equal((preview1.path_open as (...args: unknown[]) => number)(3, 1, 256, nonblockName.length, 9, narrowedBase, 0n, 4, 512), 0);
    const fdNonblock = view.getUint32(512, true);
    assert.equal(preview1.fd_fdstat_get!(fdNonblock, 512), 0);
    assert.equal(bytes[512], 4);
    assert.equal(view.getUint16(514, true), 4);
    assert.equal(view.getBigUint64(520, true), narrowedBase);
    assert.equal(view.getBigUint64(528, true), 0n);
    assert.equal(preview1.fd_close!(fdNonblock), 0);

    // 4b-ter. fd_allocate returns ENOTSUP (58) without growing the file, and dropping FD_WRITE
    // while retaining FD_FILESTAT_SET_SIZE still allows fd_filestat_set_size on a writable open.
    const allocName = new TextEncoder().encode("alloc-truncate.txt");
    bytes.set(allocName, 256);
    const filestatGetRight = 1n << 21n;
    const setSizeRight = 1n << 22n;
    const allocateRight = 1n << 8n;
    assert.equal(
      (preview1.path_open as (...args: unknown[]) => number)(
        3, 1, 256, allocName.length, 9, writeRight | filestatGetRight | setSizeRight | allocateRight, 0n, 0, 512,
      ),
      0,
    );
    const fdAlloc = view.getUint32(512, true);
    assert.equal((preview1.fd_allocate as (...args: unknown[]) => number)(fdAlloc, 0n, 67_108_864n), 58);
    assert.equal(readFileSync(join(scratch, "alloc-truncate.txt")).byteLength, 0);
    assert.equal((preview1.fd_fdstat_set_rights as (...args: unknown[]) => number)(fdAlloc, setSizeRight, 0n), 0);
    assert.equal((preview1.fd_filestat_set_size as (...args: unknown[]) => number)(fdAlloc, 16n), 0);
    assert.equal(readFileSync(join(scratch, "alloc-truncate.txt")).byteLength, 16);
    assert.equal(preview1.fd_close!(fdAlloc), 0);

    // 4c. Vectored I/O across multiple iovecs writes/reads all buffers (fd_write, fd_pwrite, fd_read, fd_pread).
    const vecName = new TextEncoder().encode("vectored.txt");
    bytes.set(vecName, 256);
    assert.equal((preview1.path_open as (...args: unknown[]) => number)(3, 1, 256, vecName.length, 9, allRights, allRights, 0, 512), 0);
    const fdVec = view.getUint32(512, true);
    bytes.set(new TextEncoder().encode("ab"), 1024);
    bytes.set(new TextEncoder().encode("CD"), 1040);
    view.setUint32(128, 1024, true);
    view.setUint32(132, 2, true);
    view.setUint32(136, 1040, true);
    view.setUint32(140, 2, true);
    assert.equal(preview1.fd_write!(fdVec, 128, 2, 512), 0);
    assert.equal(view.getUint32(512, true), 4);
    assert.equal(readFileSync(join(scratch, "vectored.txt"), "utf8"), "abCD");
    bytes.set(new TextEncoder().encode("ef"), 1024);
    bytes.set(new TextEncoder().encode("GH"), 1040);
    assert.equal((preview1.fd_pwrite as (...args: unknown[]) => number)(fdVec, 128, 2, 0n, 512), 0);
    assert.equal(view.getUint32(512, true), 4);
    assert.equal(readFileSync(join(scratch, "vectored.txt"), "utf8"), "efGH");
    bytes.fill(0, 1100, 1120);
    view.setUint32(160, 1100, true);
    view.setUint32(164, 2, true);
    view.setUint32(168, 1110, true);
    view.setUint32(172, 2, true);
    assert.equal((preview1.fd_pread as (...args: unknown[]) => number)(fdVec, 160, 2, 0n, 512), 0);
    assert.equal(view.getUint32(512, true), 4);
    assert.equal(new TextDecoder().decode(bytes.subarray(1100, 1102)) + new TextDecoder().decode(bytes.subarray(1110, 1112)), "efGH");
    bytes.fill(0, 1100, 1120);
    assert.equal((preview1.fd_seek as (...args: unknown[]) => number)(fdVec, 0n, 0, 512), 0);
    assert.equal(preview1.fd_read!(fdVec, 160, 2, 512), 0);
    assert.equal(view.getUint32(512, true), 4);
    assert.equal(new TextDecoder().decode(bytes.subarray(1100, 1102)) + new TextDecoder().decode(bytes.subarray(1110, 1112)), "efGH");
    assert.equal(preview1.fd_close!(fdVec), 0);
  });
}

function testConcurrentRenameDuringAdopt(scratch: string): void {
  const racePath = join(scratch, "race-adopt.txt");
  const movedPath = join(scratch, "race-adopt-moved.txt");
  writeFileSync(racePath, "ORIGINAL");
  let swapped = false;
  withMinimalWasiGuest(
    scratch,
    imports => {
      const rawOpen = imports.wasi_snapshot_preview1.path_open as (...args: unknown[]) => number;
      imports.wasi_snapshot_preview1.path_open = (...args: number[]) => {
        const err = rawOpen(...args);
        if (err === 0 && !swapped) {
          swapped = true;
          renameSync(racePath, movedPath);
          writeFileSync(racePath, "REPLACEMENT");
        }
        return err;
      };
    },
    ({ bytes, view, preview1, allRights }) => {
      const encoded = new TextEncoder().encode("race-adopt.txt");
      bytes.set(encoded, 256);
      assert.equal((preview1.path_open as (...args: unknown[]) => number)(3, 1, 256, encoded.length, 0, allRights, allRights, 0, 512), 0);
      assert.equal(swapped, true);
      const fd = view.getUint32(512, true);

      // Reading from fd must see the original inode, not the replacement created after path_open.
      bytes.fill(0, 1024, 1064);
      view.setUint32(128, 1024, true);
      view.setUint32(132, 32, true);
      assert.equal(preview1.fd_read!(fd, 128, 1, 512), 0);
      const readLen = view.getUint32(512, true);
      assert.equal(new TextDecoder().decode(bytes.subarray(1024, 1024 + readLen)), "ORIGINAL");

      // Writing to fd must land in the original renamed inode, leaving the replacement untouched.
      const suffix = new TextEncoder().encode("-EXT");
      bytes.set(suffix, 1024);
      view.setUint32(128, 1024, true);
      view.setUint32(132, suffix.length, true);
      assert.equal(preview1.fd_write!(fd, 128, 1, 512), 0);
      assert.equal(view.getUint32(512, true), suffix.length);
      assert.equal(preview1.fd_close!(fd), 0);
      assert.equal(readFileSync(movedPath, "utf8"), "ORIGINAL-EXT");
      assert.equal(readFileSync(racePath, "utf8"), "REPLACEMENT");
    },
  );
}

function assertClosed(fd: number): void {
  assert.throws(() => fstatSync(fd), (err: NodeJS.ErrnoException) => err.code === "EBADF");
}

function releaseHold(entry: { token: NodeFileToken; held: Int32Array }): void {
  if (Atomics.compareExchange(entry.held, 0, 1, 0) === 1) releaseNodeFile(entry.token);
}

function runChurnHolds(fileA: string, gate: Int32Array): void {
  const live: Array<{ token: NodeFileToken; held: Int32Array }> = [];
  for (let i = 0; i < 2500; i++) {
    if (live.length >= 100) releaseHold(live.shift()!);
    const fd = openSync(fileA, constants.O_RDONLY);
    const token = makeToken(fd, 1);
    const heldBuf = new SharedArrayBuffer(4);
    const held = new Int32Array(heldBuf, 0, 1);
    Atomics.store(held, 0, 1);
    parentPort!.postMessage({ type: "node-file-hold", slot: -1, token, held: heldBuf } satisfies NodeFileHoldMessage);
    live.push({ token, held });
  }
  parentPort!.postMessage({ type: "churned" });
  Atomics.wait(gate, 0, 0);
  for (const entry of live) releaseHold(entry);
  parentPort!.postMessage({ type: "closed-all" });
  Atomics.wait(gate, 0, 1);
}

function runWorker(data: ProbeData): void {
  if (data.mode === "read-shared-token") {
    const desc = nodeStdioCodec.import(data.token!, 2);
    desc.retain();
    const buf = new Uint8Array(1);
    const n = desc.resource.kind === "pipe" ? desc.resource.read([buf]) : -1;
    desc.drop();
    parentPort!.postMessage({ type: "read", n, byte: buf[0] });
    return;
  }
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
  if (data.mode === "lock-and-hold") {
    const ctrl = new Int32Array(data.token!.state, 0, 8);
    assert.equal(Atomics.compareExchange(ctrl, 1, 0, threadId + 1), 0);
    Atomics.store(inherited, data.slot!, 1);
    parentPort!.postMessage({ type: "locked" });
    Atomics.wait(gate, 0, 0);
    return;
  }
  if (data.mode === "churn-holds") {
    runChurnHolds(data.fileA, gate);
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

    // 4. Forceful worker.terminate() while holding a shared file lock unblocks surviving workers.
    const broker4 = new NodeProcessBroker({ module, launch() { throw new Error("unused"); } });
    try {
      const lockedFd = openSync(fileC, constants.O_RDONLY);
      const token = makeToken(lockedFd, 3);
      const slot = broker4.root.resources.push(token) - 1;
      const inheritedBuf = new SharedArrayBuffer(broker4.root.resources.length * 4);
      (broker4.root.data as Record<string, unknown>).nodeFileInherited = inheritedBuf;
      (broker4 as unknown as { workerFiles: Map<WorkerProcessTransport, { inherited: Int32Array }> }).workerFiles.get(broker4.root)!.inherited = new Int32Array(inheritedBuf);
      const gate = new SharedArrayBuffer(4);
      const holder = createNodeWorker(new URL(import.meta.url), {
        workerData: { mode: "lock-and-hold", fileA: fileC, slot, token, transport: broker4.root, gate } satisfies ProbeData,
      }, 16);
      broker4.attach(holder, broker4.root);
      await new Promise<void>(resolve => {
        holder.on("message", (msg: { type?: string }) => {
          if (msg?.type === "locked") resolve();
        });
      });
      const ctrl = new Int32Array(token.state, 0, 8);
      assert.equal(Atomics.load(ctrl, 1), holder.threadId + 1);
      const reader = createNodeWorker(new URL(import.meta.url), {
        workerData: { mode: "read-shared-token", fileA: fileC, token, transport: createWorkerProcessTransport(), gate } satisfies ProbeData,
      }, 16);
      const readResult = new Promise<{ n: number; byte: number }>((resolve, reject) => {
        reader.on("message", (msg: { type?: string; n?: number; byte?: number }) => {
          if (msg?.type === "read") resolve({ n: msg.n!, byte: msg.byte! });
        });
        reader.once("error", reject);
      });
      const holderExited = new Promise<void>(resolve => holder.once("exit", () => resolve()));
      await holder.terminate();
      await holderExited;
      const got = await readResult;
      await new Promise<void>(resolve => reader.once("exit", () => resolve()));
      assert.equal(got.n, 1);
      assert.equal(got.byte, 0x43); // 'C'
      assert.equal(Atomics.load(ctrl, 1), 0);
      releaseNodeFile(token);
      assertClosed(lockedFd);
    } finally {
      await broker4.dispose();
    }

    // 5. Opening and closing 2,500 descriptors (peak 100 open) must not retain closed holds in the broker.
    const broker5 = new NodeProcessBroker({ module, launch() { throw new Error("unused"); } });
    try {
      const gate = new SharedArrayBuffer(4);
      const worker = createNodeWorker(new URL(import.meta.url), {
        workerData: { mode: "churn-holds", fileA, transport: broker5.root, gate } satisfies ProbeData,
      }, 16);
      broker5.attach(worker, broker5.root);
      await new Promise<void>(resolve => {
        worker.on("message", (msg: { type?: string }) => {
          if (msg?.type === "churned") resolve();
        });
      });
      const retainedDuringChurn = broker5.trackedFileHoldCount(broker5.root);
      assert.ok(retainedDuringChurn <= 256, `expected bounded holds (<= 256), got ${retainedDuringChurn}`);
      const closedAll = new Promise<void>(resolve => {
        worker.on("message", (msg: { type?: string }) => {
          if (msg?.type === "closed-all") resolve();
        });
      });
      Atomics.store(new Int32Array(gate), 0, 1);
      Atomics.notify(new Int32Array(gate), 0, 1);
      await closedAll;
      const deadline = performance.now() + 2000;
      while (broker5.trackedFileHoldCount(broker5.root) > 0 && performance.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.equal(broker5.trackedFileHoldCount(broker5.root), 0, "expected idle closed holds to be pruned to 0");
      Atomics.store(new Int32Array(gate), 0, 2);
      Atomics.notify(new Int32Array(gate), 0, 1);
      await new Promise<void>(resolve => worker.once("exit", () => resolve()));
    } finally {
      await broker5.dispose();
    }

    testWasiRightsAndAppendClear(scratch);
    testConcurrentRenameDuringAdopt(scratch);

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
