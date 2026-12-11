import assert from "node:assert/strict";
import { once } from "node:events";
import { test, expect } from "bun:test";
import * as hostFs from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inherits } from "node:util";
import { runInNewContext } from "node:vm";
import { loadFileHandleModule } from "./fs-file-handle-source";

const require = createRequire(import.meta.url);
const runtimeSource = new URL("../crates/bunwasm-runtime/src/js/", import.meta.url);
const fsSource = hostFs.readFileSync(new URL("node_fs.js", runtimeSource), "utf8");
const streamSource = hostFs.readFileSync(new URL("node_stream_core.js", runtimeSource), "utf8");
const optionsSource = hostFs.readFileSync(new URL("fs_options.ts", runtimeSource), "utf8");
const helperSource = hostFs.readFileSync(new URL("fs_stream_constructors.ts", runtimeSource), "utf8");
const buffersReaddirSource = hostFs.readFileSync(new URL("fs_buffers_readdir.ts", runtimeSource), "utf8");
type Filesystem = typeof import("node:fs");
type Streams = typeof import("node:stream");

function productionFilesystem(root: string, options?: { failFsync?: Error; failWriteAfter?: { calls: number; error: Error } }) {
  const descriptors = new Set<number>();
  const destinations: number[] = [];
  const readBuffers: Uint8Array[] = [];
  const requests: number[] = [];
  const fdOps: string[] = [];
  let writeCalls = 0;
  const buffers = new Proxy(Buffer, {
    get(target, key) {
      if (key !== "allocUnsafe") return Reflect.get(target, key);
      return (length: number) => { destinations.push(length); return Buffer.allocUnsafe(length); };
    },
  });
  const context = {
    self: { AbortController, AbortSignal }, AbortController, AbortSignal,
    Uint8Array, ArrayBuffer, DataView, URL, Buffer, queueMicrotask, DOMException,
  };
  const streamFactory: unknown = runInNewContext(streamSource, context);
  assert.ok(typeof streamFactory === "function");
  const core: unknown = streamFactory({ primordials: { Boolean }, builtin: require, require: () => ({ adapters: {} }) });
  assert.ok(core && typeof core === "object" && "Stream" in core);
  const optionsFactory = runInNewContext(new Bun.Transpiler({ loader: "ts" }).transformSync(`globalThis.__factory = ${optionsSource}`));
  const helperFactory = runInNewContext(new Bun.Transpiler({ loader: "ts" }).transformSync(`globalThis.__factory = ${helperSource}`));
  const buffersReaddirFactory = runInNewContext(new Bun.Transpiler({ loader: "ts" }).transformSync(`globalThis.__factory = ${buffersReaddirSource}`), context);
  const factory: unknown = runInNewContext(fsSource, context);
  assert.ok(typeof factory === "function");
  const runtime: unknown = factory({
    primordials: { Boolean },
    native: {
      hostCaps: { proc_spawn: false },
      open(path: string, flags: string | number, mode?: number) {
        const fd = hostFs.openSync(path, flags, mode);
        descriptors.add(fd);
        return fd;
      },
      close(fd: number) { fdOps.push(`close:${fd}`); hostFs.closeSync(fd); descriptors.delete(fd); },
      fsync(fd: number) {
        fdOps.push(`fsync:${fd}`);
        if (options?.failFsync) throw options.failFsync;
        hostFs.fsyncSync(fd);
      },
      read(fd: number, length: number, position: number) {
        requests.push(length);
        const bytes = Buffer.alloc(length);
        const chunk = bytes.subarray(0, hostFs.readSync(fd, bytes, 0, length, position < 0 ? null : position));
        readBuffers.push(chunk);
        return chunk;
      },
      write(fd: number, bytes: Uint8Array, position: number) {
        writeCalls++;
        if (options?.failWriteAfter && writeCalls > options.failWriteAfter.calls) throw options.failWriteAfter.error;
        return hostFs.writeSync(fd, bytes, 0, Math.min(bytes.length, 2), position < 0 ? null : position);
      },
      writev: (fd: number, chunks: Uint8Array[], position: number) => hostFs.writevSync(fd, chunks, position < 0 ? undefined : position),
      readFile: hostFs.readFileSync,
      fstat: hostFs.fstatSync,
    },
    require(name: string): unknown {
      if (name === "buffer") return { Buffer: buffers };
      if (name === "fs_watch") return () => ({});
      if (name === "fs_buffer_pins") return { pin: () => () => {} };
      if (name === "fs_file_handle") return loadFileHandleModule();
      if (name === "fs_options") return optionsFactory({ primordials: { Boolean } });
      if (name === "fs_stream_constructors") return helperFactory({ primordials: { Boolean } });
      if (name === "fs_buffers_readdir") return buffersReaddirFactory();
      return require(name);
    },
    builtin: (name: string) => name === "node:stream" ? core.Stream : require(name),
    realTimers: { setImmediate },
    describe: String,
    toUint8: (view: ArrayBufferView) => new Uint8Array(view.buffer, view.byteOffset, view.byteLength),
  });
  assert.ok(runtime && typeof runtime === "object" && "fs" in runtime);
  const fs = runtime.fs as Filesystem;
  const streams = core.Stream as Streams;
  return {
    fs, streams, destinations, readBuffers, requests, fdOps,
    cleanup() {
      for (const fd of descriptors) hostFs.closeSync(fd);
      hostFs.rmSync(root, { recursive: true, force: true });
      expect(descriptors.size).toBe(0);
    },
  };
}

function descriptor(stream: object) {
  assert.ok("fd" in stream);
  return stream.fd;
}

async function closed(stream: import("node:stream").Readable | import("node:stream").Writable) {
  await new Promise<void>(resolve => { stream.once("close", resolve); });
}

function isReadStream(stream: object | undefined, constructor: Filesystem["ReadStream"]) {
  return stream instanceof constructor;
}

test("destroy can test an absent response stream against fs constructors", () => {
  const root = hostFs.mkdtempSync(join(tmpdir(), "bun-wasm-fsstream-destroy-"));
  const runtime = productionFilesystem(root);
  try {
    expect(isReadStream(undefined, runtime.fs.ReadStream)).toBe(false);
  } finally { runtime.cleanup(); }
});

test("production fs streams preserve the Node constructor and descriptor contract", async () => {
  const root = hostFs.mkdtempSync(join(tmpdir(), "bun-wasm-fsstream-contract-"));
  const runtime = productionFilesystem(root);
  try {
    await verifyFilesystemStreams(runtime.fs, root, runtime.streams);
    expect(isReadStream(undefined, runtime.fs.ReadStream)).toBe(false);
  } finally { runtime.cleanup(); }
});

test("tiny tails and EOF use native stream buffers without destination allocations", async () => {
  const root = hostFs.mkdtempSync(join(tmpdir(), "bun-wasm-fsstream-tail-"));
  const runtime = productionFilesystem(root);
  try {
    const path = join(root, "tail");
    hostFs.writeFileSync(path, "abcdef");
    const fd = runtime.fs.openSync(path, "r");
    runtime.fs.readSync(fd, Buffer.alloc(3), 0, 3, null);
    runtime.readBuffers.length = 0;
    const stream = runtime.fs.createReadStream(path, { fd });
    const done = closed(stream);
    const chunks: Buffer[] = [];
    stream.on("data", chunk => { assert.ok(Buffer.isBuffer(chunk)); chunks.push(chunk); });
    await done;
    expect(Buffer.concat(chunks).toString()).toBe("def");
    expect(runtime.readBuffers.map(bytes => bytes.length)).toEqual([3, 0]);
    expect(runtime.destinations).toEqual([]);
    expect(chunks[0]?.buffer).toBe(runtime.readBuffers[0]?.buffer);
    expect(chunks[0]?.byteOffset).toBe(runtime.readBuffers[0]?.byteOffset);
  } finally { runtime.cleanup(); }
});

test("large regular stream buffers retain the existing native read piece limit", async () => {
  const root = hostFs.mkdtempSync(join(tmpdir(), "bun-wasm-fsstream-pieces-"));
  const runtime = productionFilesystem(root);
  try {
    const path = join(root, "large");
    hostFs.writeFileSync(path, Buffer.alloc(2 * 1024 * 1024 + 3, 65));
    const stream = runtime.fs.createReadStream(path, { highWaterMark: 4 * 1024 * 1024 });
    const done = closed(stream);
    let count = 0;
    stream.on("data", chunk => { count += chunk.length; });
    await done;
    expect(count).toBe(2 * 1024 * 1024 + 3);
    expect(runtime.requests.every(length => length <= 1024 * 1024)).toBe(true);
    expect(runtime.destinations).toEqual([]);
  } finally { runtime.cleanup(); }
});

async function verifyFilesystemStreams(fs: Filesystem, root: string, streams: Streams) {
  assert.equal(typeof fs.ReadStream, "function");
  assert.equal(typeof fs.WriteStream, "function");
  assert.equal(Reflect.get(fs, "FileReadStream"), fs.ReadStream);
  assert.equal(Reflect.get(fs, "FileWriteStream"), fs.WriteStream);
  assert.ok(fs.ReadStream.prototype instanceof streams.Readable);
  assert.ok(fs.WriteStream.prototype instanceof streams.Writable);

  const path = join(root, "stream.txt");
  const output = fs.createWriteStream(path, { highWaterMark: 2 });
  const outputClosed = closed(output);
  let writeFd: number | undefined;
  output.once("open", fd => { writeFd = fd; });
  const order: string[] = [];
  output.on("finish", () => order.push("finish"));
  output.on("close", () => order.push("close"));
  assert.ok(output instanceof fs.WriteStream);
  assert.equal(output.write(Buffer.from("abcd")), false);
  output.end("é");
  await outputClosed;
  assert.equal(fs.readFileSync(path, "utf8"), "abcdé");
  assert.equal(output.bytesWritten, 6);
  assert.deepEqual(order, ["finish", "close"]);
  assert.equal(output.destroyed, true);
  assert.equal(descriptor(output), null);
  assert.equal(typeof writeFd, "number");
  assert.ok(typeof writeFd === "number");
  const savedWriteFd = writeFd;
  assert.throws(() => fs.fstatSync(savedWriteFd), { code: "EBADF" });

  const modePath = join(root, "mode.txt");
  const modeOutput = fs.createWriteStream(modePath, { mode: 0o600 });
  const modeClosed = closed(modeOutput);
  modeOutput.end("secret");
  await modeClosed;
  assert.equal(hostFs.statSync(modePath).mode & 0o777, 0o600);

  const decodedPath = join(root, "decoded.txt");
  const decoded: import("node:fs").WriteStream = Reflect.apply(fs.createWriteStream, fs, [decodedPath, { decodeStrings: false }]);
  const decodedClosed = closed(decoded);
  decoded.end("éABC");
  await decodedClosed;
  assert.equal(hostFs.readFileSync(decodedPath).toString("hex"), "c3a9414243");
  assert.equal(decoded.bytesWritten, 5);

  const manual = fs.createWriteStream(join(root, "manual.txt"), { autoClose: false });
  await once(manual, "ready");
  const manualFd = descriptor(manual);
  assert.ok(typeof manualFd === "number");
  const manualClosed = closed(manual);
  let closeCallbacks = 0;
  manual.write("hello");
  manual.close(() => { closeCallbacks++; });
  await manualClosed;
  assert.equal(closeCallbacks, 1);
  assert.equal(manual.destroyed, true);
  assert.equal(descriptor(manual), null);
  assert.throws(() => hostFs.fstatSync(manualFd), { code: "EBADF" });
  assert.equal(hostFs.readFileSync(join(root, "manual.txt"), "utf8"), "hello");

  const input = fs.createReadStream(path, { highWaterMark: 2, start: 1, end: 4 });
  const inputClosed = closed(input);
  const chunks: Buffer[] = [];
  input.on("data", chunk => { assert.ok(Buffer.isBuffer(chunk)); chunks.push(chunk); });
  await inputClosed;
  assert.ok(input instanceof fs.ReadStream);
  assert.equal(Buffer.concat(chunks).toString("hex"), Buffer.from("bcdé").subarray(0, 4).toString("hex"));
  assert.ok(chunks.length > 1);
  assert.equal(input.bytesRead, 4);
  assert.equal(descriptor(input), null);

  const encoded = fs.createReadStream(path, { highWaterMark: 1, encoding: "utf8" });
  let text = "";
  for await (const chunk of encoded) text += chunk;
  assert.equal(text, "abcdé");
  assert.equal(encoded.destroyed, true);

  const ranged = fs.createReadStream(path, { end: Infinity });
  const rangeClosed = closed(ranged);
  ranged.resume();
  await rangeClosed;
  const hexPath = join(root, "hex.txt");
  const hex = fs.createWriteStream(hexPath, { encoding: "hex" });
  const hexClosed = closed(hex);
  hex.end("c3a9");
  await hexClosed;
  assert.equal(fs.readFileSync(hexPath, "utf8"), "é");
  await inheritedStreams(fs, path, root);
  await errorAndDestroy(fs, path, root);
}

async function inheritedStreams(fs: Filesystem, path: string, root: string) {
  function WrappedRead(this: import("node:fs").ReadStream, file: string, options: object) {
    Reflect.apply(fs.ReadStream, this, [file, options]);
  }
  function WrappedWrite(this: import("node:fs").WriteStream, file: string) {
    Reflect.apply(fs.WriteStream, this, [file]);
  }
  inherits(WrappedRead, fs.ReadStream);
  inherits(WrappedWrite, fs.WriteStream);
  const input: unknown = Reflect.construct(WrappedRead, [path, { highWaterMark: 2 }]);
  const target = join(root, "piped.txt");
  const output: unknown = Reflect.construct(WrappedWrite, [target]);
  assert.ok(input instanceof fs.ReadStream && input instanceof WrappedRead);
  assert.ok(output instanceof fs.WriteStream && output instanceof WrappedWrite);
  const done = closed(output);
  input.pipe(output);
  await done;
  assert.equal(fs.readFileSync(target, "utf8"), "abcdé");
  assert.equal(input.destroyed, true);
  assert.equal(output.destroyed, true);
}

async function errorAndDestroy(fs: Filesystem, path: string, root: string) {
  const missing = join(root, "missing", "file");
  for (const method of [fs.createReadStream, fs.createWriteStream]) {
    const stream = method(missing);
    const done = closed(stream);
    const errors: unknown[] = [];
    stream.on("error", error => errors.push(error));
    await done;
    assert.equal(errors.length, 1);
    assert.ok(errors[0] && typeof errors[0] === "object" && "code" in errors[0]);
    assert.equal(errors[0].code, "ENOENT");
    assert.equal(stream.destroyed, true);
    assert.equal(descriptor(stream), null);
  }
  const denied = fs.createWriteStream(path, { flags: "r" });
  const deniedClosed = closed(denied);
  const deniedErrors: unknown[] = [];
  denied.on("error", error => deniedErrors.push(error));
  denied.end("forbidden");
  await deniedClosed;
  assert.equal(deniedErrors.length, 1);
  assert.ok(deniedErrors[0] && typeof deniedErrors[0] === "object" && "code" in deniedErrors[0]);
  assert.equal(deniedErrors[0].code, "EBADF");
  assert.equal(descriptor(denied), null);
  const input = fs.createReadStream(path, { highWaterMark: 1 });
  const done = closed(input);
  input.once("data", () => input.destroy());
  input.resume();
  await done;
  assert.equal(input.destroyed, true);
  assert.equal(descriptor(input), null);
  const premature = fs.createWriteStream(join(root, "destroyed.txt"));
  const prematureClosed = closed(premature);
  premature.destroy();
  await prematureClosed;
  assert.equal(descriptor(premature), null);
  assert.equal(premature.destroyed, true);
  const reader = fs.createReadStream(path);
  const readerClosed = closed(reader);
  reader.close();
  await readerClosed;
  assert.equal(descriptor(reader), null);
  const prematureReader = fs.createReadStream(path);
  const prematureErr = await new Promise<unknown>(resolve => { prematureReader.close(resolve); });
  assert.ok(prematureErr && typeof prematureErr === "object" && "message" in prematureErr && "code" in prematureErr);
  assert.equal(prematureErr.code, "ERR_STREAM_PREMATURE_CLOSE");
  assert.ok(String(prematureErr.message).includes("Premature close"));
  assert.throws(() => fs.createReadStream(path, { start: 4, end: 2 }), { code: "ERR_OUT_OF_RANGE" });
  const append = fs.createWriteStream(path, { flags: "a" });
  const appended = once(append, "close");
  append.end("!");
  await appended;
  assert.equal(fs.readFileSync(path, "utf8"), "abcdé!");
}

test("WriteStream options.fs defers _destroy until in-flight _write/_writev finishes and retries short writes cleanly", async () => {
  const root = hostFs.mkdtempSync(join(tmpdir(), "bun-wasm-fsstream-customfs-"));
  const runtime = productionFilesystem(root);
  const { fs } = runtime;
  try {
    // 1. _destroy waits for in-flight _write.
    {
      const events: string[] = [];
      let finishWrite!: () => void;
      let started!: () => void;
      const writeStarted = new Promise<void>(resolve => { started = resolve; });
      const stream = Reflect.apply(fs.createWriteStream, fs, [join(root, "w.txt"), {
        fs: {
          open: fs.open,
          write(_fd: number, buf: Buffer, _off: number, len: number, _pos: unknown, cb: Function) {
            events.push("write-start");
            started();
            finishWrite = () => { events.push("write-cb"); cb(null, len, buf); };
          },
          close(fd: number, cb: Function) { events.push("close"); fs.close(fd, cb as () => void); },
        },
      }]) as import("node:fs").WriteStream;
      stream.on("error", (error: Error & { code?: string }) => events.push(`error:${error.code}`));
      const done = closed(stream);
      stream.on("close", () => events.push("close-event"));
      stream.write(Buffer.from("hello"));
      await writeStarted;
      stream.destroy();
      await new Promise<void>(resolve => setImmediate(() => setImmediate(resolve)));
      finishWrite();
      await done;
      expect(events).toEqual(["write-start", "write-cb", "close", "error:ERR_STREAM_DESTROYED", "close-event"]);
    }

    // 2. _destroy waits for in-flight _writev.
    {
      const events: string[] = [];
      let finishWritev!: () => void;
      let started!: () => void;
      const writevStarted = new Promise<void>(resolve => { started = resolve; });
      const stream = Reflect.apply(fs.createWriteStream, fs, [join(root, "wv.txt"), {
        fs: {
          open: fs.open,
          write: fs.write,
          writev(_fd: number, buffers: Buffer[], _pos: unknown, cb: Function) {
            events.push("writev-start");
            started();
            const total = buffers.reduce((sum, buf) => sum + buf.length, 0);
            finishWritev = () => { events.push("writev-cb"); cb(null, total, buffers); };
          },
          close(fd: number, cb: Function) { events.push("close"); fs.close(fd, cb as () => void); },
        },
      }]) as import("node:fs").WriteStream;
      stream.on("error", (error: Error & { code?: string }) => events.push(`error:${error.code}`));
      await once(stream, "ready");
      const done = closed(stream);
      stream.on("close", () => events.push("close-event"));
      stream.cork();
      stream.write(Buffer.from("aa"));
      stream.write(Buffer.from("bb"));
      stream.uncork();
      await writevStarted;
      stream.destroy();
      await new Promise<void>(resolve => setImmediate(() => setImmediate(resolve)));
      finishWritev();
      await done;
      expect(events).toEqual(["writev-start", "writev-cb", "close", "error:ERR_STREAM_DESTROYED", "close-event"]);
    }

    // 3. options.fs without writev sets _writev = null and retries short writes with position undefined.
    {
      const target = join(root, "short.txt");
      const writes: Array<{ length: number; position: unknown }> = [];
      const stream = Reflect.apply(fs.createWriteStream, fs, [target, {
        fs: {
          open: fs.open,
          close: fs.close,
          write(fd: number, buf: Buffer, off: number, len: number, pos: unknown, cb: Function) {
            writes.push({ length: len, position: pos });
            const take = writes.length === 1 ? 4 : len;
            return Reflect.apply(hostFs.write, hostFs, [fd, buf, off, take, pos, cb]);
          },
        },
      }]) as import("node:fs").WriteStream;
      expect(Reflect.get(stream, "_writev")).toBeNull();
      const done = closed(stream);
      stream.end(Buffer.from("AAAABBBBCCCCDDDD"));
      await done;
      expect(stream.bytesWritten).toBe(16);
      expect(hostFs.readFileSync(target, "utf8")).toBe("AAAABBBBCCCCDDDD");
      expect(writes).toEqual([
        { length: 16, position: undefined },
        { length: 12, position: undefined },
      ]);
    }
  } finally { runtime.cleanup(); }
});

test("rejected stream options leave a FileHandle usable and closable", async () => {
  const root = hostFs.mkdtempSync(join(tmpdir(), "bun-wasm-fsstream-fh-reject-"));
  const runtime = productionFilesystem(root);
  const { fs } = runtime;
  try {
    const target = join(root, "fh.txt");
    const handle = await fs.promises.open(target, "w");
    expect(() => Reflect.apply(fs.createWriteStream, fs, [target, {
      fd: handle,
      fs: { write: fs.write, close: fs.close },
    }])).toThrow(expect.objectContaining({ code: "ERR_METHOD_NOT_IMPLEMENTED" }));
    await handle.writeFile("still-works");
    await handle.close();
    expect(hostFs.readFileSync(target, "utf8")).toBe("still-works");

    const handle2 = await fs.promises.open(target, "r");
    expect(() => Reflect.apply(fs.createReadStream, fs, [target, {
      fd: handle2,
      start: 4,
      end: 2,
    }])).toThrow(expect.objectContaining({ code: "ERR_OUT_OF_RANGE" }));
    await handle2.close();
  } finally { runtime.cleanup(); }
});

test("options.fs accepts null write with writev and null writev with write, and rejects invalid hooks", async () => {
  const root = hostFs.mkdtempSync(join(tmpdir(), "bun-wasm-fsstream-nullhooks-"));
  const runtime = productionFilesystem(root);
  const { fs } = runtime;
  try {
    const vectored = join(root, "vectored.txt");
    const vstream = Reflect.apply(fs.createWriteStream, fs, [vectored, {
      fs: { open: fs.open, close: fs.close, write: null, writev: fs.writev },
    }]) as import("node:fs").WriteStream;
    expect(Reflect.get(vstream, "_write")).toBeNull();
    expect(typeof Reflect.get(vstream, "_writev")).toBe("function");
    const vdone = closed(vstream);
    vstream.cork();
    vstream.write(Buffer.from("hello "));
    vstream.write(Buffer.from("world"));
    vstream.uncork();
    vstream.end();
    await vdone;
    expect(hostFs.readFileSync(vectored, "utf8")).toBe("hello world");

    const scalar = join(root, "scalar.txt");
    const sstream = Reflect.apply(fs.createWriteStream, fs, [scalar, {
      fs: { open: fs.open, close: fs.close, write: fs.write, writev: null },
    }]) as import("node:fs").WriteStream;
    expect(Reflect.get(sstream, "_writev")).toBeNull();
    const sdone = closed(sstream);
    sstream.cork();
    sstream.write(Buffer.from("aa"));
    sstream.write(Buffer.from("bb"));
    sstream.uncork();
    sstream.end();
    await sdone;
    expect(hostFs.readFileSync(scalar, "utf8")).toBe("aabb");

    expect(() => Reflect.apply(fs.createWriteStream, fs, [join(root, "bad1.txt"), {
      fs: { open: fs.open, close: fs.close, write: null, writev: null },
    }])).toThrow(expect.objectContaining({ code: "ERR_INVALID_ARG_TYPE" }));
    expect(() => Reflect.apply(fs.createWriteStream, fs, [join(root, "bad2.txt"), {
      fs: { open: fs.open, close: fs.close, write: 123, writev: fs.writev },
    }])).toThrow(expect.objectContaining({ code: "ERR_INVALID_ARG_TYPE" }));
  } finally { runtime.cleanup(); }
});

test("default WriteStream flush: true fsyncs before closing and surfaces fsync errors", async () => {
  const root = hostFs.mkdtempSync(join(tmpdir(), "bun-wasm-fsstream-flush-"));
  const runtime = productionFilesystem(root);
  try {
    const target = join(root, "flushed.txt");
    const stream = runtime.fs.createWriteStream(target, { flush: true });
    let fd: number | undefined;
    stream.once("open", opened => { fd = opened; });
    const done = closed(stream);
    stream.end("durable");
    await done;
    expect(hostFs.readFileSync(target, "utf8")).toBe("durable");
    expect(typeof fd).toBe("number");
    expect(runtime.fdOps).toEqual([`fsync:${fd}`, `close:${fd}`]);
  } finally { runtime.cleanup(); }

  const failRoot = hostFs.mkdtempSync(join(tmpdir(), "bun-wasm-fsstream-flush-err-"));
  const syncError = Object.assign(new Error("fsync failed"), { code: "EIO", syscall: "fsync" });
  const failRuntime = productionFilesystem(failRoot, { failFsync: syncError });
  try {
    const target = join(failRoot, "flushed-err.txt");
    const stream = failRuntime.fs.createWriteStream(target, { flush: true });
    let fd: number | undefined;
    const events: string[] = [];
    stream.once("open", opened => { fd = opened; });
    stream.on("error", (error: Error & { code?: string }) => events.push(`error:${error.code}`));
    const done = closed(stream);
    stream.on("close", () => events.push("close-event"));
    stream.end("durable");
    await done;
    expect(failRuntime.fdOps).toEqual([`fsync:${fd}`, `close:${fd}`]);
    expect(events).toEqual(["error:EIO", "close-event"]);
  } finally { failRuntime.cleanup(); }
});

test("numeric-fd writeFileSync loops across short writes and propagates mid-write errors", () => {
  const root = hostFs.mkdtempSync(join(tmpdir(), "bun-wasm-writefile-short-"));
  const runtime = productionFilesystem(root);
  try {
    const target = join(root, "full.txt");
    const fd = runtime.fs.openSync(target, "w");
    runtime.fs.writeFileSync(fd, "abcdef");
    runtime.fs.closeSync(fd);
    expect(hostFs.readFileSync(target, "utf8")).toBe("abcdef");
  } finally { runtime.cleanup(); }

  const errRoot = hostFs.mkdtempSync(join(tmpdir(), "bun-wasm-writefile-efbig-"));
  const efbig = Object.assign(new Error("file too large"), { code: "EFBIG", syscall: "write" });
  const errRuntime = productionFilesystem(errRoot, { failWriteAfter: { calls: 1, error: efbig } });
  try {
    const target = join(errRoot, "partial.txt");
    const fd = errRuntime.fs.openSync(target, "w");
    expect(() => errRuntime.fs.writeFileSync(fd, "abcdef")).toThrow(expect.objectContaining({ code: "EFBIG" }));
    errRuntime.fs.closeSync(fd);
    expect(hostFs.readFileSync(target, "utf8")).toBe("ab");
  } finally { errRuntime.cleanup(); }
});
