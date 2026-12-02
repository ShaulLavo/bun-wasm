import { readOutcome } from "waffle/adapter/host";
import { spawnSync } from "node:child_process";
import { closeSync, constants, fdatasyncSync, fstatSync, fsyncSync, ftruncateSync, futimesSync, openSync, readSync, writeSync } from "node:fs";
import { threadId } from "node:worker_threads";
import { DescriptorTable, OpenDescription, type Stream } from "waffle/adapter/worker";
import { installNodeWasiDescriptors, nodeWasiDescriptor, type NodeWasiImports } from "waffle/adapter/node";
import { ProcessErrno, ProcessError } from "waffle/adapter/host";
import { MemFS } from "waffle/adapter/worker";
import { memoryViews } from "waffle/adapter/worker";
import { ProcessABI, ProcessSignalExit } from "waffle/adapter/worker";
import { WorkerProcessClient, type WorkerDescriptorCodec } from "waffle/adapter/worker";
import { type WorkerProcessMessage, type WorkerProcessTransport } from "waffle/adapter/host";
import { WorkerPipeHost } from "waffle/adapter/host";
import type { PipePublicationRegistryHandle } from "waffle/adapter/host";
import { HOST_CALL_FD, installHostSlotsViaImport, type SlotImpls } from "../src/net/trampoline.ts";
import { writeStdio } from "./node-stdio.ts";
import { createNodeSignalController } from "./node-signals.ts";
import { installNodeLinks, type NodeLinks, type NodeOpenedFile, type NodePermissions, type NodeRealpath } from "./node-links.ts";
import { nodePathProbe } from "./node-probe.ts";
import type { EngineNet } from "../src/net/host.ts";

export type { NodeWasiImports } from "waffle/adapter/node";

type HostCall = (slot: number, a: number, b: number, c: number, d: number) => number;
const RIGHT_FD_DATASYNC = 1n << 0n;
const RIGHT_FD_READ = 1n << 1n;
const RIGHT_FD_SEEK = 1n << 2n;
const RIGHT_FD_FDSTAT_SET_FLAGS = 1n << 3n;
const RIGHT_FD_SYNC = 1n << 4n;
const RIGHT_FD_TELL = 1n << 5n;
const RIGHT_FD_WRITE = 1n << 6n;
const RIGHT_FD_ADVISE = 1n << 7n;
const RIGHT_FD_ALLOCATE = 1n << 8n;
const RIGHT_PATH_CREATE_DIRECTORY = 1n << 9n;
const RIGHT_PATH_CREATE_FILE = 1n << 10n;
const RIGHT_PATH_LINK_SOURCE = 1n << 11n;
const RIGHT_PATH_LINK_TARGET = 1n << 12n;
const RIGHT_PATH_OPEN = 1n << 13n;
const RIGHT_FD_READDIR = 1n << 14n;
const RIGHT_PATH_READLINK = 1n << 15n;
const RIGHT_PATH_RENAME_SOURCE = 1n << 16n;
const RIGHT_PATH_RENAME_TARGET = 1n << 17n;
const RIGHT_PATH_FILESTAT_GET = 1n << 18n;
const RIGHT_PATH_FILESTAT_SET_SIZE = 1n << 19n;
const RIGHT_PATH_FILESTAT_SET_TIMES = 1n << 20n;
const RIGHT_FD_FILESTAT_GET = 1n << 21n;
const RIGHT_FD_FILESTAT_SET_SIZE = 1n << 22n;
const RIGHT_FD_FILESTAT_SET_TIMES = 1n << 23n;
const RIGHT_PATH_SYMLINK = 1n << 24n;
const RIGHT_PATH_REMOVE_DIRECTORY = 1n << 25n;
const RIGHT_PATH_UNLINK_FILE = 1n << 26n;
const READ = RIGHT_FD_READ, WRITE = RIGHT_FD_WRITE, POLL = 1n << 27n;
const O_CREAT = 1, O_DIRECTORY = 2, O_EXCL = 4, O_TRUNC = 8;
const FDFLAG_APPEND = 1, FDFLAG_NONBLOCK = 4, FDFLAG_SYNC_BITS = 2 | 8 | 16;
const FDFLAGS_MASK = FDFLAG_APPEND | FDFLAG_NONBLOCK | FDFLAG_SYNC_BITS;

function descriptorFlagError(flags: number, current = 0): number {
  if ((flags & ~FDFLAGS_MASK) !== 0) return 28;
  if (((flags ^ current) & FDFLAG_SYNC_BITS) !== 0) return 58;
  return 0;
}

function discardChunks(chunks: readonly Uint8Array[]): number {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  return total;
}

function createNodeNullDevice(fdflags = 0): Stream {
  return {
    kind: "device",
    device: "null",
    fdflags,
    read: () => 0,
    tryRead: () => 0,
    write: discardChunks,
    tryWrite: discardChunks,
    readiness: () => ({ readable: true, writable: true, hangup: false }),
  };
}
interface NativeStdio extends Stream { nativeFd: number }

function nativeStdio(fd: number): NativeStdio {
  const read = (chunks: readonly Uint8Array[]) => {
    const bytes = chunks.find(chunk => chunk.length);
    if (!bytes) return 0;
    try { return readSync(fd, bytes); }
    catch (error) { return error instanceof Error && "code" in error && error.code === "EAGAIN" ? -6 : -29; }
  };
  return {
    kind: "terminal", nativeFd: fd, read,
    write: chunks => writeStdio(fd, chunks),
    // Native input is serviced by preview1's blocking fd_read, not a blocking runtime_proc import.
    tryRead: () => -6,
    tryWrite: chunks => {
      const bytes = chunks.find(chunk => chunk.length);
      if (!bytes) return 0;
      try { return writeSync(fd, bytes); }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return code === "EAGAIN" || code === "EWOULDBLOCK" || code === "EINTR" ? -6 : code === "EPIPE" ? -64 : -29;
      }
    },
    readiness: () => ({ readable: false, writable: fd !== 0, hangup: false }),
  };
}

export interface NodeFileToken {
  kind: "node-file";
  osFd: number;
  /** Layout (32 B): i32[0]=refCount, i32[1]=spinlock, i32[2]=closed, i32[3]=fdFlags, i64[2]=fileOffset, i32[6]=altFd (-1 if unset). */
  state: SharedArrayBuffer;
  readable: boolean;
  writable: boolean;
  resizable?: boolean;
  append: boolean;
  host?: string;
  dev?: bigint;
  ino?: bigint;
}
export interface NodeFileHoldMessage {
  type: "node-file-hold";
  slot: number;
  token: NodeFileToken;
  held: SharedArrayBuffer;
}
export const NODE_FILE_PENDING_SLOTS = 1024;
export function createNodeFilePendingBuffer(): SharedArrayBuffer {
  return new SharedArrayBuffer(NODE_FILE_PENDING_SLOTS * 4);
}
export function createNodeFileInheritedBuffer(resourceCount: number): SharedArrayBuffer {
  return new SharedArrayBuffer(Math.max(1, resourceCount) * 4);
}
export function isNodeFileHoldMessage(value: unknown): value is NodeFileHoldMessage {
  if (typeof value !== "object" || value === null) return false;
  const msg = value as Partial<NodeFileHoldMessage>;
  return msg.type === "node-file-hold"
    && typeof msg.slot === "number"
    && Number.isInteger(msg.slot)
    && isNodeFileToken(msg.token)
    && msg.held instanceof SharedArrayBuffer
    && msg.held.byteLength >= 4;
}
interface NativeFileOps {
  seek(offset: bigint, whence: number): bigint | number;
  tell(): bigint;
  pread(chunks: readonly Uint8Array[], offset: bigint): number;
  pwrite(chunks: readonly Uint8Array[], offset: bigint): number;
  filestat(view: DataView, at: number): number;
  setSize(size: bigint): number;
  setTimes(atim: bigint, mtim: bigint, fstFlags: number): number;
  allocate(offset: bigint, len: bigint): number;
  sync(dataOnly: boolean): number;
  fdFlags(): number;
  setFlags(flags: number): number;
}
interface NativeFile extends Stream {
  nodeFile: NodeFileToken;
  nodeFileOps: NativeFileOps;
}

/** Tokens already adopted by `import` or released by `discard` in this thread (e.g. broker dispose). */
const settledFileTokens = new WeakSet<object>();

export function isNodeFileToken(value: unknown): value is NodeFileToken {
  if (typeof value !== "object" || value === null) return false;
  const token = value as Partial<NodeFileToken>;
  return token.kind === "node-file"
    && typeof token.osFd === "number"
    && Number.isInteger(token.osFd)
    && token.osFd >= 0
    && token.state instanceof SharedArrayBuffer
    && token.state.byteLength >= 32
    && typeof token.readable === "boolean"
    && typeof token.writable === "boolean"
    && typeof token.append === "boolean";
}

function nodeFileFlags(file: Pick<NodeOpenedFile, "readable" | "writable" | "resizable" | "append"> & { fdflags?: number }): number {
  const openWritable = file.writable || file.resizable === true;
  let flags = constants.O_RDONLY;
  if (file.readable && openWritable) flags = constants.O_RDWR;
  else if (openWritable) flags = constants.O_WRONLY;
  if (file.append) flags |= constants.O_APPEND;
  const fdflags = file.fdflags ?? 0;
  if ((fdflags & 2) !== 0) flags |= constants.O_DSYNC ?? 0;
  if ((fdflags & 16) !== 0) flags |= constants.O_SYNC ?? 0;
  return flags;
}

/** Reopen a path only when the reopened descriptor still refers to the exact `(dev, ino)` WASI opened. */
function openVerifiedNodeFile(file: NodeOpenedFile): number | undefined {
  const flags = nodeFileFlags(file) | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  let osFd: number;
  try { osFd = openSync(file.host, flags); } catch { return undefined; }
  try {
    const stat = fstatSync(osFd, { bigint: true });
    if (stat.isFile() && stat.dev === file.dev && stat.ino === file.ino) return osFd;
  } catch {}
  try { closeSync(osFd); } catch {}
  return undefined;
}

function retainNodeFile(token: NodeFileToken): boolean {
  const ctrl = new Int32Array(token.state, 0, 8);
  for (;;) {
    const current = Atomics.load(ctrl, 0);
    if (current <= 0) return false;
    if (Atomics.compareExchange(ctrl, 0, current, current + 1) === current) return true;
  }
}

export function releaseNodeFile(token: NodeFileToken): void {
  const ctrl = new Int32Array(token.state, 0, 8);
  if (Atomics.sub(ctrl, 0, 1) !== 1) return;
  if (Atomics.compareExchange(ctrl, 2, 0, 1) !== 0) return;
  const altFd = Atomics.exchange(ctrl, 6, -1);
  try { closeSync(token.osFd); } catch {}
  if (altFd >= 0) {
    try { closeSync(altFd); } catch {}
  }
}

function claimPendingFdSlot(pending: Int32Array | undefined, osFd: number): number {
  if (!pending) return -1;
  for (let i = 0; i < pending.length; i++) {
    if (Atomics.compareExchange(pending, i, 0, osFd) === 0) return i;
  }
  return -1;
}

function findInheritedFileSlot(resources: readonly unknown[], inherited: Int32Array | undefined, token: NodeFileToken): number {
  if (!inherited) return -1;
  for (let i = 0; i < resources.length && i < inherited.length; i++) {
    const entry = resources[i];
    if (isNodeFileToken(entry) && entry.state === token.state && Atomics.load(inherited, i) === 0) return i;
  }
  return -1;
}

const FILE_LOCK_OWNER = threadId + 1;

export function releaseNodeFileLock(token: NodeFileToken, owner: number): void {
  if (owner <= 0) return;
  const ctrl = new Int32Array(token.state, 0, 8);
  if (Atomics.compareExchange(ctrl, 1, owner, 0) === owner) {
    Atomics.notify(ctrl, 1, 1);
  }
}

function withFileLock<T>(ctrl: Int32Array, fn: () => T): T {
  for (;;) {
    const holder = Atomics.compareExchange(ctrl, 1, 0, FILE_LOCK_OWNER);
    if (holder === 0) break;
    Atomics.wait(ctrl, 1, holder, 1);
  }
  try { return fn(); }
  finally {
    if (Atomics.compareExchange(ctrl, 1, FILE_LOCK_OWNER, 0) === FILE_LOCK_OWNER) {
      Atomics.notify(ctrl, 1, 1);
    }
  }
}

function seekBase(whence: number, pos: BigInt64Array, osFd: number): bigint | undefined {
  if (whence === 0) return 0n;
  if (whence === 1) return Atomics.load(pos, 0);
  if (whence === 2) return BigInt(fstatSync(osFd).size);
  return undefined;
}

function resolveFileTime(value: bigint, setBit: number, nowBit: number, fstFlags: number, now: number, fallback: number): number {
  if ((fstFlags & setBit) !== 0) return Number(value) / 1e9;
  if ((fstFlags & nowBit) !== 0) return now;
  return fallback;
}

const NODE_FS_ERRNOS: Record<string, number> = {
  EACCES: 2,
  EBADF: 8,
  EEXIST: 20,
  EINVAL: 28,
  EISDIR: 31,
  ELOOP: 32,
  ENOENT: 44,
  ENOTDIR: 54,
  EPERM: 63,
  EROFS: 69,
};

function nodeFsErrno(error: unknown): number {
  const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
  return NODE_FS_ERRNOS[code] ?? 29;
}

function closeQuietly(fd: number): void {
  try { closeSync(fd); } catch {}
}

function openVerifiedPath(path: string, openFlags: number, dev: bigint, ino: bigint): number | { errno: number } {
  let reopened: number;
  try { reopened = openSync(path, openFlags | (constants.O_NOFOLLOW ?? 0)); }
  catch (error) { return { errno: nodeFsErrno(error) }; }
  try {
    const stat = fstatSync(reopened, { bigint: true });
    if (stat.isFile() && stat.dev === dev && stat.ino === ino) return reopened;
  } catch {}
  closeQuietly(reopened);
  return { errno: 44 };
}

function darwinLiveFdPath(osFd: number): string | undefined {
  if (process.platform !== "darwin") return undefined;
  const probe = spawnSync("/usr/sbin/lsof", ["-a", "-p", String(process.pid), "-d", String(osFd), "-Fn0"], { encoding: "utf8" });
  if (probe.status !== 0 || !probe.stdout) return undefined;
  for (const field of probe.stdout.split("\0")) {
    if (field.startsWith("n/")) return field.slice(1);
  }
  return undefined;
}

function reopenFallbackPath(token: NodeFileToken, openFlags: number): number | { errno: number } {
  let live: { dev: bigint; ino: bigint };
  try { live = fstatSync(token.osFd, { bigint: true }); }
  catch (error) { return { errno: nodeFsErrno(error) }; }
  let staleResult: { errno: number } = { errno: 44 };
  if (token.host !== undefined) {
    const direct = openVerifiedPath(token.host, openFlags, live.dev, live.ino);
    if (typeof direct === "number") return direct;
    staleResult = direct;
  }
  const livePath = darwinLiveFdPath(token.osFd);
  if (livePath === undefined || livePath === token.host) return staleResult;
  return openVerifiedPath(livePath, openFlags, live.dev, live.ino);
}

function truncateReopenedFd(fd: number): number {
  try { ftruncateSync(fd, 0); return 0; }
  catch (error) { closeQuietly(fd); return nodeFsErrno(error); }
}

function reopenNativeFileFd(
  token: NodeFileToken,
  wantRead: boolean,
  wantWrite: boolean,
  wantResize: boolean,
  oflags: number,
  fdflags: number,
): number | { errno: number } {
  const needWrite = wantWrite || wantResize || (oflags & O_TRUNC) !== 0;
  const openFlags = nodeFileFlags({
    readable: wantRead,
    writable: needWrite,
    append: wantWrite && (fdflags & FDFLAG_APPEND) !== 0,
    fdflags,
  }) | ((fdflags & FDFLAG_NONBLOCK) !== 0 ? (constants.O_NONBLOCK ?? 0) : 0);
  let reopened: number;
  try {
    reopened = openSync(`/proc/self/fd/${token.osFd}`, openFlags);
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
    if (code !== "ENOENT") return { errno: nodeFsErrno(error) };
    const fallback = reopenFallbackPath(token, openFlags);
    if (typeof fallback !== "number") return fallback;
    reopened = fallback;
  }
  if ((oflags & O_TRUNC) === 0) return reopened;
  const truncErr = truncateReopenedFd(reopened);
  return truncErr === 0 ? reopened : { errno: truncErr };
}

function ensureAltFd(token: NodeFileToken, ctrl: Int32Array, wantAppend: boolean): number | undefined {
  const existing = Atomics.load(ctrl, 6);
  if (existing >= 0) return existing;
  try {
    const fd = openSync(`/proc/self/fd/${token.osFd}`, nodeFileFlags({ readable: token.readable, writable: token.writable, append: wantAppend }));
    Atomics.store(ctrl, 6, fd);
    return fd;
  } catch {
    return undefined;
  }
}

function writeFdFor(token: NodeFileToken, ctrl: Int32Array, appendMode: boolean): number {
  if (appendMode === token.append) return token.osFd;
  const altFd = Atomics.load(ctrl, 6);
  return altFd >= 0 ? altFd : token.osFd;
}

function joinChunks(chunks: readonly Uint8Array[]): Uint8Array | undefined {
  let total = 0;
  let single: Uint8Array | undefined;
  let count = 0;
  for (const chunk of chunks) {
    if (chunk.length === 0) continue;
    total += chunk.length;
    single = chunk;
    count++;
  }
  if (count === 0) return undefined;
  if (count === 1) return single;
  const merged = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    if (chunk.length === 0) continue;
    merged.set(chunk, at);
    at += chunk.length;
  }
  return merged;
}

function readIntoChunks(osFd: number, chunks: readonly Uint8Array[], startOffset: number): number {
  let total = 0;
  for (const chunk of chunks) {
    if (chunk.length === 0) continue;
    const got = readSync(osFd, chunk, 0, chunk.length, startOffset + total);
    total += got;
    if (got < chunk.length) break;
  }
  return total;
}

function appendWrite(osFd: number, bytes: Uint8Array, pos?: BigInt64Array): number {
  const count = writeSync(osFd, bytes, 0, bytes.length, null);
  if (pos) Atomics.store(pos, 0, BigInt(fstatSync(osFd).size));
  return count;
}

function sharedNodeFile(token: NodeFileToken, onRelease?: () => void): OpenDescription {
  const ctrl = new Int32Array(token.state, 0, 8);
  const pos = new BigInt64Array(token.state, 16, 1);
  const closed = (): boolean => Atomics.load(ctrl, 2) !== 0;
  const read = (chunks: readonly Uint8Array[]): number => {
    if (!token.readable) return -76;
    if (closed()) return -8;
    if (!chunks.some(chunk => chunk.length > 0)) return 0;
    try {
      return withFileLock(ctrl, () => {
        if (closed()) return -8;
        const offset = Number(Atomics.load(pos, 0));
        const count = readIntoChunks(token.osFd, chunks, offset);
        Atomics.store(pos, 0, BigInt(offset + count));
        return count;
      });
    } catch { return -29; }
  };
  const writeChunks = (chunks: readonly Uint8Array[], explicitOffset?: bigint): number => {
    if (!token.writable) return -76;
    if (closed()) return -8;
    const bytes = joinChunks(chunks);
    if (!bytes) return 0;
    try {
      return withFileLock(ctrl, () => {
        if (closed()) return -8;
        const isAppend = (Atomics.load(ctrl, 3) & 1) !== 0;
        const fd = writeFdFor(token, ctrl, isAppend);
        if (isAppend) return appendWrite(fd, bytes, explicitOffset === undefined ? pos : undefined);
        if (explicitOffset !== undefined) return writeSync(fd, bytes, 0, bytes.length, Number(explicitOffset));
        const offset = Number(Atomics.load(pos, 0));
        const count = writeSync(fd, bytes, 0, bytes.length, offset);
        Atomics.store(pos, 0, BigInt(offset + count));
        return count;
      });
    } catch { return -29; }
  };
  const write = (chunks: readonly Uint8Array[]): number => writeChunks(chunks);
  const nodeFileOps: NativeFileOps = {
    seek(offset, whence) {
      if (closed()) return 8;
      try {
        return withFileLock(ctrl, () => {
          if (closed()) return 8;
          const base = seekBase(whence, pos, token.osFd);
          if (base === undefined) return 28;
          const next = base + offset;
          if (next < 0n) return 28;
          Atomics.store(pos, 0, next);
          return next;
        });
      } catch { return 29; }
    },
    tell: () => Atomics.load(pos, 0),
    pread(chunks, offset) {
      if (!token.readable) return -76;
      if (closed()) return -8;
      if (!chunks.some(chunk => chunk.length > 0)) return 0;
      try { return readIntoChunks(token.osFd, chunks, Number(offset)); }
      catch { return -29; }
    },
    pwrite: (chunks, offset) => writeChunks(chunks, offset),
    filestat(view, at) {
      if (closed()) return 8;
      try {
        const stat = fstatSync(token.osFd, { bigint: true });
        view.setBigUint64(at, stat.dev, true);
        view.setBigUint64(at + 8, stat.ino, true);
        view.setUint8(at + 16, 4);
        view.setBigUint64(at + 24, stat.nlink, true);
        view.setBigUint64(at + 32, stat.size, true);
        view.setBigUint64(at + 40, stat.atimeNs, true);
        view.setBigUint64(at + 48, stat.mtimeNs, true);
        view.setBigUint64(at + 56, stat.ctimeNs, true);
        return 0;
      } catch { return 29; }
    },
    setSize(size) {
      if (!token.writable && !token.resizable) return 76;
      if (closed()) return 8;
      try { ftruncateSync(token.osFd, Number(size)); return 0; }
      catch { return 29; }
    },
    setTimes(atim, mtim, fstFlags) {
      if (closed()) return 8;
      if ((fstFlags & ~0b1111) !== 0 || (fstFlags & 0b0011) === 0b0011 || (fstFlags & 0b1100) === 0b1100) return 28;
      if (fstFlags === 0) return 0;
      try {
        const stat = fstatSync(token.osFd);
        const now = Date.now() / 1000;
        const atime = resolveFileTime(atim, 1, 2, fstFlags, now, stat.atimeMs / 1000);
        const mtime = resolveFileTime(mtim, 4, 8, fstFlags, now, stat.mtimeMs / 1000);
        futimesSync(token.osFd, atime, mtime);
        return 0;
      } catch (error) { return nodeFsErrno(error); }
    },
    allocate(offset, len) {
      if (!token.writable) return 76;
      if (closed()) return 8;
      if (offset < 0n || len < 0n || offset + len < 0n) return 28;
      return 58;
    },
    sync(dataOnly) {
      if (closed()) return 8;
      try {
        if (dataOnly) fdatasyncSync(token.osFd);
        else fsyncSync(token.osFd);
        return 0;
      } catch { return 29; }
    },
    fdFlags: () => Atomics.load(ctrl, 3),
    setFlags(flags) {
      if (closed()) return 8;
      if ((flags & ~5) !== 0) return 28;
      const wantAppend = (flags & 1) !== 0;
      return withFileLock(ctrl, () => {
        if (closed()) return 8;
        if (token.writable && wantAppend !== token.append && ensureAltFd(token, ctrl, wantAppend) === undefined) return 58;
        Atomics.store(ctrl, 3, flags & 5);
        return 0;
      });
    },
  };
  const resource: NativeFile = {
    kind: "pipe",
    nodeFile: token,
    nodeFileOps,
    read,
    write,
    tryRead: read,
    tryWrite: write,
    readiness: () => ({ readable: token.readable, writable: token.writable, hangup: false }),
  };
  return new OpenDescription(resource, onRelease ?? (() => releaseNodeFile(token)));
}

function nativeFileResource(resource: OpenDescription["resource"] | undefined): NativeFile | undefined {
  if (!resource || !("nodeFile" in resource) || !("nodeFileOps" in resource)) return undefined;
  return isNodeFileToken(resource.nodeFile) ? (resource as NativeFile) : undefined;
}

/** Explicit native stdio, /dev/null and shared regular-file capabilities cross workers; pipes use Waffle's shared codec. */
export const nodeStdioCodec: WorkerDescriptorCodec = {
  export(descriptor) {
    const file = nativeFileResource(descriptor.resource);
    if (file) {
      if (!retainNodeFile(file.nodeFile)) throw new ProcessError(ProcessErrno.BADF, "closed Node file descriptor");
      return { ...file.nodeFile };
    }
    const resource = descriptor.resource;
    if (resource.kind === "device" && resource.device === "null") {
      return { kind: "node-null", fdflags: resource.fdflags ?? 0 };
    }
    if (resource.kind !== "terminal" || !("nativeFd" in resource) || !Number.isInteger(resource.nativeFd) ||
      (resource.nativeFd as number) < 0 || (resource.nativeFd as number) > 2) throw new ProcessError(ProcessErrno.BADF, "unsupported Node process descriptor");
    return { kind: "node-stdio", fd: resource.nativeFd };
  },
  import(value) {
    if (isNodeFileToken(value)) {
      settledFileTokens.add(value);
      return sharedNodeFile(value);
    }
    const token = value as { kind?: string; fd?: number; fdflags?: number };
    if (token?.kind === "node-null") {
      return new OpenDescription(createNodeNullDevice(typeof token.fdflags === "number" ? token.fdflags : 0));
    }
    if (token?.kind !== "node-stdio" || !Number.isInteger(token.fd) || token.fd! < 0 || token.fd! > 2) throw new TypeError("invalid Node stdio token");
    return new OpenDescription(nativeStdio(token.fd!));
  },
  discard(value) {
    if (!isNodeFileToken(value) || settledFileTokens.has(value)) return;
    settledFileTokens.add(value);
    releaseNodeFile(value);
  },
};

/** Worker controls are ordinary child bindings, but must follow the child's real preopens. */
function childControls(transport: WorkerProcessTransport, env: Record<string, string>, preopenCount: number) {
  const text = env.BUNWASM_WORKER_CONTROL;
  if (text === undefined) return { transport, env };
  const control = JSON.parse(text) as { input: number; output: number };
  if (!Number.isInteger(control.input) || !Number.isInteger(control.output) || control.input < 3 || control.output < 3 || control.input === control.output ||
    ![control.input, control.output].every(fd => transport.bindings.some(binding => binding.fd === fd))) {
    throw new ProcessError(ProcessErrno.BADF, "invalid worker control descriptors");
  }
  const used = new Set(transport.bindings.filter(binding => binding.fd !== control.input && binding.fd !== control.output).map(binding => binding.fd));
  // An explicit binding can occupy a preopen's usual number. Reserve the resulting guest
  // preopen locations before selecting controls, so both namespaces remain discoverable.
  let next = 3 + preopenCount;
  for (let index = 0; index < preopenCount; index++) {
    let fd = 3 + index;
    while (used.has(fd)) fd++;
    used.add(fd); next = Math.max(next, fd + 1);
  }
  const allocate = () => { while (used.has(next)) next++; const fd = next++; used.add(fd); return fd; };
  const input = allocate(), output = allocate();
  return {
    transport: { ...transport, bindings: transport.bindings.map(binding => ({ ...binding,
      fd: binding.fd === control.input ? input : binding.fd === control.output ? output : binding.fd })) },
    env: { ...env, BUNWASM_WORKER_CONTROL: JSON.stringify({ input, output }) },
  };
}

export interface NodeProcessOptions {
  transport: WorkerProcessTransport;
  env?: Record<string, string>;
  preopenCount?: number;
  /** Node WASI's preopens (guest path to host directory), to resolve symlinks in the guest namespace. */
  preopens?: Record<string, string>;
  registry?: PipePublicationRegistryHandle;
  isSignalPending?(): boolean;
  postMessage(message: WorkerProcessMessage): void;
  postFileHold?(message: NodeFileHoldMessage): void;
  finish(code: number, signal?: number): never;
}

/** The Node fixture worker uses the exact same descriptor ABI and service as browser workers. */
export function createNodeProcess(options: NodeProcessOptions) {
  const preopenCount = options.preopenCount ?? 0;
  const { transport, env } = childControls(options.transport, options.env ?? {}, preopenCount);
  const transportData = transport.data as { nodeFilePending?: SharedArrayBuffer; nodeFileInherited?: SharedArrayBuffer } | undefined;
  const pendingFds = transportData?.nodeFilePending ? new Int32Array(transportData.nodeFilePending) : undefined;
  const inheritedFds = transportData?.nodeFileInherited ? new Int32Array(transportData.nodeFileInherited) : undefined;
  const descriptors = new DescriptorTable();
  const createTrackedNativeFile = (
    osFd: number,
    meta: { readable: boolean; writable: boolean; resizable?: boolean; append: boolean; fdflags: number; host?: string; dev?: bigint; ino?: bigint },
  ): OpenDescription => {
    const slot = claimPendingFdSlot(pendingFds, osFd);
    const state = new SharedArrayBuffer(32);
    const ctrl = new Int32Array(state, 0, 8);
    ctrl.set([1, 0, 0, meta.fdflags & 0b11111]);
    ctrl[6] = -1;
    new BigInt64Array(state, 16, 1)[0] = 0n;
    const token: NodeFileToken = {
      kind: "node-file",
      osFd,
      state,
      readable: meta.readable,
      writable: meta.writable,
      resizable: meta.resizable,
      append: meta.append,
      host: meta.host,
      dev: meta.dev,
      ino: meta.ino,
    };
    const heldBuf = new SharedArrayBuffer(4);
    const held = new Int32Array(heldBuf, 0, 1);
    Atomics.store(held, 0, 1);
    if (pendingFds) options.postFileHold?.({ type: "node-file-hold", slot, token, held: heldBuf });
    return sharedNodeFile(token, () => {
      if (pendingFds && slot >= 0) Atomics.compareExchange(pendingFds, slot, token.osFd, 0);
      if (Atomics.compareExchange(held, 0, 1, 0) === 1) releaseNodeFile(token);
    });
  };
  const adoptNativeFile = (links: NodeLinks | undefined, guestFd: number): void => {
    const entry = descriptors.get(guestFd);
    const nodeFd = nodeWasiDescriptor(entry);
    if (!entry || nodeFd === undefined) return;
    if (entry.resource.kind === "file" && links?.isOpenedDirectory(nodeFd)) {
      (entry.resource as { kind: "file" | "directory" }).kind = "directory";
      return;
    }
    const file = links?.openedFile(nodeFd);
    if (!file) return;
    const osFd = openVerifiedNodeFile(file);
    if (osFd === undefined) return;
    const promoted = createTrackedNativeFile(osFd, file);
    descriptors.inherit(guestFd, {
      description: promoted,
      resource: promoted.resource,
      rightsBase: entry.rightsBase,
      rightsInheriting: entry.rightsInheriting,
    });
  };
  const fallbackCodec: WorkerDescriptorCodec = {
    export(descriptor, pid) {
      return nodeStdioCodec.export(descriptor, pid);
    },
    import(value, pid) {
      if (isNodeFileToken(value)) {
        const slot = findInheritedFileSlot(transport.resources, inheritedFds, value);
        if (!retainNodeFile(value)) throw new ProcessError(ProcessErrno.BADF, "closed Node file descriptor");
        if (inheritedFds && slot >= 0) {
          Atomics.store(inheritedFds, slot, 1);
          return sharedNodeFile(value, () => {
            if (Atomics.compareExchange(inheritedFds, slot, 1, 0) === 1) releaseNodeFile(value);
          });
        }
        return sharedNodeFile(value);
      }
      return nodeStdioCodec.import(value, pid);
    },
    discard(value) { nodeStdioCodec.discard?.(value); },
  };
  const pipes = new WorkerPipeHost({ transport, registry: options.registry, postMessage: options.postMessage, fallback: fallbackCodec });
  const client = new WorkerProcessClient({
    transport, descriptors, codec: pipes.codec(),
    postMessage(message) {
      // Resource limits are Bun worker policy, not part of Waffle's generic SpawnRequest.
      if (message.operation === "spawn" && "worker" in message.request) {
        message.transport.data = { registry: pipes.registry.handle(), worker: message.request.worker };
      }
      options.postMessage(message);
    },
    createPipe: () => pipes.createPipe(), revokeProcess: pid => pipes.revokeProcess(pid),
    prepareSpawn(pid) {
      pipes.registry.registerProcess(pid);
      return { data: { registry: pipes.registry.handle() }, cancel: () => pipes.registry.collectProcess(pid) };
    },
  });
  const isSignalPending = options.isSignalPending ?? createNodeSignalController(client.signals).pending;
  client.installBindings();
  if (client.pid === 1) for (const fd of [0, 1, 2]) {
    if (descriptors.get(fd)) continue;
    const resource = nativeStdio(fd), description = new OpenDescription(resource);
    descriptors.inherit(fd, { description, resource, rightsBase: (fd === 0 ? READ : WRITE) | POLL, rightsInheriting: 0n });
  }
  const inherited = descriptors.inheritable();
  let abi: ProcessABI;
  const guard = <Args extends readonly (number | bigint)[]>(fn: (...args: Args) => number) => (...args: Args): number => {
    try {
      if (readOutcome(client.signals.outcome) !== null) {
        // ProcessABI checks typed default outcomes at signal checkpoints. Never allow guest
        // JS to catch a default action and continue writing inherited native stdio.
        abi.imports.interrupted!();
      }
      return fn(...args);
    } catch (error) {
      if (error instanceof ProcessSignalExit) options.finish(error.status, error.signal);
      throw error;
    }
  };
  return {
    client, descriptors, env, registry: pipes.registry.handle(),
    install(imports: NodeWasiImports, instance: () => WebAssembly.Instance, fetchCall?: HostCall) {
      const memory = () => {
        const memory = instance().exports.memory;
        if (!(memory instanceof WebAssembly.Memory)) throw new Error("Missing guest memory");
        return memory;
      };
      abi = new ProcessABI({ memory, descriptors, fs: new MemFS(), pid: client.pid, processIdentity: client.processIdentity, service: client,
        signals: client.signals, wake: client.wake, createPipe: () => client.createPipe() });
      const proc = Object.fromEntries(Object.entries(abi.imports).map(([name, fn]) => [name, guard(fn)]));
      proc.inherited_fd = guard(index => inherited[index >>> 0] ?? -44);
      proc.close = fd => descriptors.close(fd!) ? 0 : -8;
      const origFdKind = proc.fd_kind;
      if (origFdKind) {
        proc.fd_kind = guard(fd => nativeFileResource(descriptors.get(fd! >>> 0)?.resource) ? 3 : origFdKind(fd!));
      }
      imports.runtime_proc = proc;
      imports.bun_package_scripts = { handoff: guard(() => -58) };
      imports.runtime_fs = watchImports(memory, descriptors, guard);
      imports.runtime_fs.path_probe = guard(nodePathProbe(memory, () => imports.wasi_snapshot_preview1.path_filestat_get as never));
      imports.shell_terminal = {
        inherited_fd: guard((index: number) => index >= 0 && index < 3 ? index : -1),
        columns: guard(() => 80), rows: guard(() => 24), phase: guard(() => 0),
        prompt_names: guard(() => -1), prompt: guard(() => -1), prompt_update: guard(() => -1),
        output_position: guard(() => 0),
      };
      // Waffle captures fd_close for native release, then installs guest close itself.
      // Startup failure can dispose Bun's host before Node WASI binds guest memory.
      const wasi = imports.wasi_snapshot_preview1;
      // Below Waffle's descriptor layer, on Node WASI's own descriptors.
      const links = options.preopens ? installNodeLinks(wasi, memory, options.preopens) : undefined;
      const rawClose = allowUnstartedWasiClose(wasi.fd_close!);
      wasi.fd_close = rawClose;
      imports.runtime_fs.path_permissions_get = guard(permissionsImport(memory, descriptors, links?.permissions));
      imports.runtime_fs.path_realpath = guard(realpathImport(memory, descriptors, links?.realpath));
      imports.runtime_fs.path_open_cooperative = guard(
        pathOpenCooperativeImport(memory, descriptors, links, rawClose, guestFd => adoptNativeFile(links, guestFd)),
      );
      imports.runtime_fs.fd_reopen_alias = guard(reopenAliasImport(memory, descriptors, createTrackedNativeFile));
      installNodeWasiDescriptors(imports, memory, descriptors, preopenCount, client, isSignalPending, guard);
      if (links) markPreopenDescriptors(descriptors, links);
      installNativeRightsWasi(imports.wasi_snapshot_preview1, memory, descriptors, guard);
      installSharedFileWasi(imports.wasi_snapshot_preview1, memory, descriptors, isSignalPending, guard, guestFd => adoptNativeFile(links, guestFd));
      const original = imports.wasi_snapshot_preview1.sock_send!;
      let dispatch: ReturnType<typeof installHostSlotsViaImport> = null;
      const views = () => memoryViews(memory());
      imports.wasi_snapshot_preview1.sock_send = (fd, packet, count, flags, result) => {
        if (fd !== HOST_CALL_FD) return original(fd!, packet!, count!, flags!, result!);
        const view = views().view();
        const args = [4, 8, 12, 16].map(offset => view.getInt32(packet! + offset, true));
        const value = dispatch?.(view.getInt32(packet!, true), args) ?? -52;
        views().view().setInt32(result!, value, true);
        return 0;
      };
      const fetch = (slot: number) => (...args: number[]) => fetchCall?.(slot, args[0] ?? 0, args[1] ?? 0, args[2] ?? 0, args[3] ?? 0) ?? -4;
      const slots: SlotImpls = {
        ...(fetchCall ? {
          poll: fetch(0),
          fetch: fetch(1),
          fetch_head: fetch(2),
          read: fetch(3),
          close: fetch(5),
          listen: fetch(6),
          local_port: fetch(7),
          connect: fetch(9),
          error: fetch(10),
          peer_addr: fetch(11),
        } : {}),
      };
      // Bridge runtime_proc.read/write on native preview1 file handles (e.g. shell builtin redirections).
      for (const operation of ["read", "write"] as const) {
        const call = proc[operation]!;
        const isWrite = operation === "write";
        proc[operation] = (fd, ptr, length) => {
          const nodeFd = nodeWasiDescriptor(descriptors.get(fd! >>> 0));
          if (nodeFd === undefined) return call(fd!, ptr!, length!);
          return links ? links.fileIo(nodeFd, ptr! >>> 0, length! >>> 0, isWrite) : -8;
        };
      }
      return { proc, installSlots() { dispatch = installHostSlotsViaImport(instance(), slots); } };
    },
    engineNet(net?: EngineNet): EngineNet {
      // Rust native marshaling calls runtime_proc directly; the engine loop polls readiness.
      return { natives: net?.natives ?? {}, caps: { ...net?.caps, signal: true, proc_spawn: true }, onNews: notify => net?.onNews(notify) };
    },
    dispose() { descriptors.dispose(); },
  };
}

function markPreopenDescriptors(descriptors: DescriptorTable, links: NodeLinks): void {
  descriptors.forEach(entry => {
    const nodeFd = nodeWasiDescriptor(entry);
    if (nodeFd === undefined) return;
    const preopen = links.preopenPath(nodeFd);
    if (preopen !== undefined) entry.preopen = preopen;
  });
}

const NATIVE_RIGHT_CHECKS: readonly (readonly [string, readonly (readonly [number, bigint])[]])[] = [
  ["fd_datasync", [[0, RIGHT_FD_DATASYNC]]],
  ["fd_read", [[0, RIGHT_FD_READ]]],
  ["fd_seek", [[0, RIGHT_FD_SEEK]]],
  ["fd_fdstat_set_flags", [[0, RIGHT_FD_FDSTAT_SET_FLAGS]]],
  ["fd_sync", [[0, RIGHT_FD_SYNC]]],
  ["fd_tell", [[0, RIGHT_FD_TELL]]],
  ["fd_write", [[0, RIGHT_FD_WRITE]]],
  ["fd_advise", [[0, RIGHT_FD_ADVISE]]],
  ["fd_allocate", [[0, RIGHT_FD_ALLOCATE]]],
  ["fd_pread", [[0, RIGHT_FD_READ | RIGHT_FD_SEEK]]],
  ["fd_pwrite", [[0, RIGHT_FD_WRITE | RIGHT_FD_SEEK]]],
  ["fd_readdir", [[0, RIGHT_FD_READDIR]]],
  ["fd_filestat_get", [[0, RIGHT_FD_FILESTAT_GET]]],
  ["fd_filestat_set_size", [[0, RIGHT_FD_FILESTAT_SET_SIZE]]],
  ["fd_filestat_set_times", [[0, RIGHT_FD_FILESTAT_SET_TIMES]]],
  ["path_create_directory", [[0, RIGHT_PATH_CREATE_DIRECTORY]]],
  ["path_link", [[0, RIGHT_PATH_LINK_SOURCE], [4, RIGHT_PATH_LINK_TARGET]]],
  ["path_readlink", [[0, RIGHT_PATH_READLINK]]],
  ["path_rename", [[0, RIGHT_PATH_RENAME_SOURCE], [3, RIGHT_PATH_RENAME_TARGET]]],
  ["path_filestat_get", [[0, RIGHT_PATH_FILESTAT_GET]]],
  ["path_filestat_set_times", [[0, RIGHT_PATH_FILESTAT_SET_TIMES]]],
  ["path_symlink", [[2, RIGHT_PATH_SYMLINK]]],
  ["path_remove_directory", [[0, RIGHT_PATH_REMOVE_DIRECTORY]]],
  ["path_unlink_file", [[0, RIGHT_PATH_UNLINK_FILE]]],
];

function checkNativeArgsRights(
  descriptors: DescriptorTable,
  args: readonly (number | bigint)[],
  checks: readonly (readonly [number, bigint])[],
): number {
  for (const [index, required] of checks) {
    const entry = descriptors.get((Number(args[index]!) >>> 0));
    if (!entry || nodeWasiDescriptor(entry) === undefined) continue;
    if ((entry.rightsBase & required) !== required) return 76;
  }
  return 0;
}

function checkNativePathOpenRights(descriptors: DescriptorTable, args: readonly (number | bigint)[]): number {
  const entry = descriptors.get(Number(args[0]!) >>> 0);
  if (!entry || nodeWasiDescriptor(entry) === undefined) return 0;
  if (entry.resource.kind !== "directory") return 54;
  if ((entry.rightsBase & RIGHT_PATH_OPEN) === 0n) return 76;
  const oflags = Number(args[4]!) >>> 0;
  if ((oflags & O_CREAT) !== 0 && (entry.rightsBase & RIGHT_PATH_CREATE_FILE) === 0n) return 76;
  if ((oflags & O_TRUNC) !== 0 && (entry.rightsBase & RIGHT_PATH_FILESTAT_SET_SIZE) === 0n) return 76;
  const reqBase = BigInt.asUintN(64, BigInt(args[5]!));
  const reqInheriting = BigInt.asUintN(64, BigInt(args[6]!));
  const fdflags = Number(args[7]!) >>> 0;
  const writeRights = RIGHT_FD_WRITE | RIGHT_FD_ALLOCATE | RIGHT_FD_FILESTAT_SET_SIZE;
  let neededInheriting = reqBase | reqInheriting;
  if ((fdflags & 2) !== 0) neededInheriting |= RIGHT_FD_DATASYNC;
  if ((fdflags & (8 | 16)) !== 0) neededInheriting |= RIGHT_FD_SYNC;
  if ((reqBase & writeRights) !== 0n && (fdflags & FDFLAG_APPEND) === 0 && (oflags & O_TRUNC) === 0) {
    neededInheriting |= RIGHT_FD_SEEK;
  }
  return (neededInheriting & entry.rightsInheriting) === neededInheriting ? 0 : 76;
}

function setSharedNativeRights(
  descriptors: DescriptorTable,
  origSetRights: (...args: number[]) => number,
  fd: number,
  base: number | bigint,
  inheriting: number | bigint,
): number {
  const entry = descriptors.get(fd >>> 0);
  if (!entry || nodeWasiDescriptor(entry) === undefined || entry.description.references <= 1) {
    return origSetRights(fd, base as number, inheriting as number);
  }
  const nextBase = BigInt.asUintN(64, BigInt(base));
  const nextInheriting = BigInt.asUintN(64, BigInt(inheriting));
  if ((entry.rightsBase & nextBase) !== nextBase || (entry.rightsInheriting & nextInheriting) !== nextInheriting) return 76;
  entry.rightsBase = nextBase;
  entry.rightsInheriting = nextInheriting;
  return 0;
}

function installNativeRightsWasi(
  wasi: NodeWasiImports["wasi_snapshot_preview1"],
  memory: () => WebAssembly.Memory,
  descriptors: DescriptorTable,
  guard: <Args extends readonly (number | bigint)[]>(fn: (...args: Args) => number) => (...args: Args) => number,
): void {
  for (const [name, checks] of NATIVE_RIGHT_CHECKS) {
    const orig = wasi[name];
    if (!orig) continue;
    wasi[name] = guard((...args) => {
      const error = checkNativeArgsRights(descriptors, args, checks);
      return error !== 0 ? error : orig(...(args as number[]));
    });
  }
  const origOpen = wasi.path_open;
  if (origOpen) {
    wasi.path_open = guard((...args) => {
      const error = checkNativePathOpenRights(descriptors, args);
      return error !== 0 ? error : origOpen(...(args as number[]));
    });
  }
  const origFdstat = wasi.fd_fdstat_get;
  if (origFdstat) {
    wasi.fd_fdstat_get = guard((fd, ptr) => {
      const errno = origFdstat(fd!, ptr!);
      if (errno !== 0) return errno;
      const entry = descriptors.get(fd! >>> 0);
      if (!entry || nodeWasiDescriptor(entry) === undefined) return 0;
      const view = memoryViews(memory()).view();
      const at = ptr! >>> 0;
      view.setBigUint64(at + 8, view.getBigUint64(at + 8, true) & entry.rightsBase, true);
      view.setBigUint64(at + 16, view.getBigUint64(at + 16, true) & entry.rightsInheriting, true);
      return 0;
    });
  }
  const origSetRights = wasi.fd_fdstat_set_rights;
  if (origSetRights) {
    wasi.fd_fdstat_set_rights = guard((fd, base, inheriting) =>
      setSharedNativeRights(descriptors, origSetRights, fd!, base!, inheriting!));
  }
}

function hasDeviceSubscription(
  views: ReturnType<typeof memoryViews>,
  descriptors: DescriptorTable,
  input: number,
  count: number,
): boolean | number {
  views.range(input, count * 48);
  const view = views.view();
  let found = false;
  for (let i = 0; i < count; i++) {
    const ptr = input + i * 48;
    const type = view.getUint8(ptr + 8);
    if (type > 2) return 28;
    if (type === 0) continue;
    const entry = descriptors.get(view.getUint32(ptr + 16, true));
    if (entry?.resource.kind === "device") found = true;
  }
  return found;
}

function emitPollRecord(
  views: ReturnType<typeof memoryViews>,
  outAt: number,
  userdata: bigint,
  error: number,
  type: number,
  nbytes: bigint,
  hangup: boolean,
): void {
  views.range(outAt, 32).fill(0);
  const view = views.view();
  view.setBigUint64(outAt, userdata, true);
  view.setUint16(outAt + 8, error, true);
  view.setUint8(outAt + 10, type);
  view.setBigUint64(outAt + 16, nbytes, true);
  view.setUint16(outAt + 24, hangup ? 1 : 0, true);
}

function findDisjointScratch(size: number, needed: number, reserved: readonly (readonly [number, number])[]): number | undefined {
  const candidates = [(size - needed) & ~7].concat(reserved.map(([at]) => (at - needed) & ~7));
  return candidates.find(start =>
    start >= 0 && start + needed <= size && reserved.every(([at, len]) => at + len <= start || at >= start + needed));
}

function readWasiClockNs(
  views: ReturnType<typeof memoryViews>,
  clockTimeGet: ((...args: (number | bigint)[]) => number) | undefined,
  scratchAt: number,
  clock: number,
): bigint | undefined {
  if (clockTimeGet && clockTimeGet(clock, 0n, scratchAt + 160) === 0) {
    return views.view().getBigUint64(scratchAt + 160, true);
  }
  if (clock === 0) return BigInt(Date.now()) * 1_000_000n;
  if (clock === 1) return process.hrtime.bigint();
  return undefined;
}

function evaluateMixedClock(
  views: ReturnType<typeof memoryViews>,
  clockTimeGet: ((...args: (number | bigint)[]) => number) | undefined,
  scratchAt: number,
  ptr: number,
  outAt: number,
  userdata: bigint,
): number {
  const view = views.view();
  const clock = view.getUint32(ptr + 16, true);
  if (clock > 3) {
    emitPollRecord(views, outAt, userdata, 28, 0, 0n, false);
    return 1;
  }
  const timeoutNs = view.getBigUint64(ptr + 24, true);
  const absolute = (view.getUint16(ptr + 40, true) & 1) !== 0;
  let remaining = timeoutNs;
  if (absolute) {
    const nowNs = readWasiClockNs(views, clockTimeGet, scratchAt, clock);
    if (nowNs === undefined) return 0;
    remaining = timeoutNs - nowNs;
  }
  if (remaining > 0n) return 0;
  emitPollRecord(views, outAt, userdata, 0, 0, 0n, false);
  return 1;
}

function pollSingleNativeNonBlocking(
  views: ReturnType<typeof memoryViews>,
  origPoll: (...args: number[]) => number,
  subPtr: number,
  outAt: number,
  scratchAt: number,
): number {
  const bytes = views.bytes();
  bytes.copyWithin(scratchAt, subPtr, subPtr + 48);
  bytes.fill(0, scratchAt + 48, scratchAt + 168);
  const view = views.view();
  // Pair the native FD subscription with a 0ns relative monotonic clock so uvwasi never blocks.
  view.setUint32(scratchAt + 48 + 16, 1, true);
  const errno = origPoll(scratchAt, scratchAt + 96, 2, scratchAt + 160);
  if (errno !== 0) return -errno;
  const nevents = views.view().getUint32(scratchAt + 160, true);
  const outBytes = views.bytes();
  const outView = views.view();
  for (let i = 0; i < nevents; i++) {
    const eventPtr = scratchAt + 96 + i * 32;
    if (outView.getUint8(eventPtr + 10) === 0) continue;
    outBytes.copyWithin(outAt, eventPtr, eventPtr + 32);
    return 1;
  }
  return 0;
}

function evaluateMixedSubscription(
  views: ReturnType<typeof memoryViews>,
  descriptors: DescriptorTable,
  origPoll: (...args: number[]) => number,
  clockTimeGet: ((...args: (number | bigint)[]) => number) | undefined,
  scratchAt: number,
  ptr: number,
  outAt: number,
): number {
  const view = views.view();
  const userdata = view.getBigUint64(ptr, true);
  const type = view.getUint8(ptr + 8);
  if (type === 0) return evaluateMixedClock(views, clockTimeGet, scratchAt, ptr, outAt, userdata);
  const entry = descriptors.get(view.getUint32(ptr + 16, true));
  if (!entry) { emitPollRecord(views, outAt, userdata, 8, type, 0n, false); return 1; }
  if ((entry.rightsBase & POLL) === 0n) { emitPollRecord(views, outAt, userdata, 76, type, 0n, false); return 1; }
  if (entry.resource.kind === "device") { emitPollRecord(views, outAt, userdata, 0, type, 0n, false); return 1; }
  if (entry.resource.kind === "pipe" || entry.resource.kind === "terminal") {
    const state = entry.resource.readiness();
    const ready = type === 1 ? (state.readable || state.hangup) : (state.writable || state.hangup);
    if (!ready) return 0;
    emitPollRecord(views, outAt, userdata, state.error ?? 0, type, type === 1 ? BigInt(state.nbytes ?? 0) : 0n, state.hangup);
    return 1;
  }
  if (nodeWasiDescriptor(entry) !== undefined) {
    return pollSingleNativeNonBlocking(views, origPoll, ptr, outAt, scratchAt);
  }
  emitPollRecord(views, outAt, userdata, 8, type, 0n, false);
  return 1;
}

function pollMixedWithDevices(
  views: ReturnType<typeof memoryViews>,
  descriptors: DescriptorTable,
  origPoll: (...args: number[]) => number,
  clockTimeGet: ((...args: (number | bigint)[]) => number) | undefined,
  input: number,
  output: number,
  count: number,
  result: number,
): number {
  views.range(output, count * 32);
  views.range(result, 4);
  const bytes = views.bytes();
  const scratchAt = findDisjointScratch(bytes.length, 168, [[input, count * 48], [output, count * 32], [result, 4]]);
  if (scratchAt === undefined) return 21;
  const saved = bytes.slice(scratchAt, scratchAt + 168);
  try {
    let emitted = 0;
    for (let i = 0; i < count; i++) {
      const added = evaluateMixedSubscription(views, descriptors, origPoll, clockTimeGet, scratchAt, input + i * 48, output + emitted * 32);
      if (added < 0) return -added;
      emitted += added;
    }
    views.view().setUint32(result, emitted, true);
    return 0;
  } finally {
    views.bytes().set(saved, scratchAt);
  }
}

/** Preview1 regular-file adoption and operations for shared regular files and virtual devices across workers. */
function installSharedFileWasi(
  wasi: NodeWasiImports["wasi_snapshot_preview1"],
  memory: () => WebAssembly.Memory,
  descriptors: DescriptorTable,
  isSignalPending: () => boolean,
  guard: <Args extends readonly (number | bigint)[]>(fn: (...args: Args) => number) => (...args: Args) => number,
  adoptFile: (guestFd: number) => void,
): void {
  const views = () => memoryViews(memory());
  const fileWithRight = (fd: number, right: bigint): NativeFile | number | undefined => {
    const entry = descriptors.get(fd >>> 0);
    const file = nativeFileResource(entry?.resource);
    if (!entry || !file) return undefined;
    if ((entry.rightsBase & right) !== right) return 76;
    return file;
  };
  const origOpen = wasi.path_open;
  if (origOpen) {
    wasi.path_open = guard((...args) => {
      const errno = origOpen(...args);
      if (errno === 0) adoptFile(views().view().getUint32(args[8]! >>> 0, true));
      return errno;
    });
  }
  for (const name of ["fd_read", "fd_write"] as const) {
    const orig = wasi[name];
    const isWrite = name === "fd_write";
    const right = isWrite ? RIGHT_FD_WRITE : RIGHT_FD_READ;
    wasi[name] = guard((fd, ptr, count, out) => {
      const entry = descriptors.get(fd! >>> 0);
      if (!entry || entry.resource.kind !== "device") return orig ? orig(fd!, ptr!, count!, out!) : 8;
      if ((entry.rightsBase & right) !== right) return 76;
      const view = views().view();
      const chunks = Array.from({ length: count! >>> 0 }, (_, index) =>
        views().range(view.getUint32((ptr! >>> 0) + index * 8, true), view.getUint32((ptr! >>> 0) + index * 8 + 4, true)));
      const bytes = isWrite ? entry.resource.write(chunks) : entry.resource.read(chunks);
      if (bytes < 0) return -bytes;
      views().view().setUint32(out! >>> 0, bytes, true);
      return 0;
    });
  }
  const origSeek = wasi.fd_seek;
  wasi.fd_seek = guard((fd, offset, whence, out) => {
    const file = fileWithRight(fd!, RIGHT_FD_SEEK);
    if (file === undefined) return origSeek ? origSeek(fd!, offset!, whence!, out!) : 8;
    if (typeof file === "number") return file;
    const result = file.nodeFileOps.seek(BigInt(offset!), whence!);
    if (typeof result === "number") return result;
    views().view().setBigUint64(out! >>> 0, result, true);
    return 0;
  });
  const origTell = wasi.fd_tell;
  wasi.fd_tell = guard((fd, out) => {
    const file = fileWithRight(fd!, RIGHT_FD_TELL);
    if (file === undefined) return origTell ? origTell(fd!, out!) : 8;
    if (typeof file === "number") return file;
    views().view().setBigUint64(out! >>> 0, file.nodeFileOps.tell(), true);
    return 0;
  });
  for (const name of ["fd_pread", "fd_pwrite"] as const) {
    const orig = wasi[name];
    const isWrite = name === "fd_pwrite";
    const right = (isWrite ? RIGHT_FD_WRITE : RIGHT_FD_READ) | RIGHT_FD_SEEK;
    wasi[name] = guard((fd, ptr, count, offset, out) => {
      const file = fileWithRight(fd!, right);
      if (file === undefined) return orig ? orig(fd!, ptr!, count!, offset!, out!) : 8;
      if (typeof file === "number") return file;
      const view = views().view();
      const chunks = Array.from({ length: count! >>> 0 }, (_, index) =>
        views().range(view.getUint32((ptr! >>> 0) + index * 8, true), view.getUint32((ptr! >>> 0) + index * 8 + 4, true)));
      const bytes = isWrite ? file.nodeFileOps.pwrite(chunks, BigInt(offset!)) : file.nodeFileOps.pread(chunks, BigInt(offset!));
      if (bytes < 0) return -bytes;
      views().view().setUint32(out! >>> 0, bytes, true);
      return 0;
    });
  }
  const origFdstat = wasi.fd_fdstat_get;
  wasi.fd_fdstat_get = guard((fd, ptr) => {
    const entry = descriptors.get(fd! >>> 0);
    if (entry?.resource.kind === "device") {
      const at = ptr! >>> 0;
      views().range(at, 24).fill(0);
      const view = views().view();
      view.setUint8(at, 2);
      view.setUint16(at + 2, entry.resource.fdflags ?? 0, true);
      view.setBigUint64(at + 8, entry.rightsBase, true);
      view.setBigUint64(at + 16, entry.rightsInheriting, true);
      return 0;
    }
    const file = nativeFileResource(entry?.resource);
    if (!entry || !file) return origFdstat ? origFdstat(fd!, ptr!) : 8;
    const at = ptr! >>> 0;
    views().range(at, 24).fill(0);
    const view = views().view();
    view.setUint8(at, 4);
    view.setUint16(at + 2, file.nodeFileOps.fdFlags(), true);
    view.setBigUint64(at + 8, entry.rightsBase, true);
    view.setBigUint64(at + 16, entry.rightsInheriting, true);
    return 0;
  });
  const origSetFlags = wasi.fd_fdstat_set_flags;
  wasi.fd_fdstat_set_flags = guard((fd, flags) => {
    const entry = descriptors.get(fd! >>> 0);
    if (entry?.resource.kind === "device") {
      if ((entry.rightsBase & RIGHT_FD_FDSTAT_SET_FLAGS) === 0n) return 76;
      const err = descriptorFlagError(flags! >>> 0, entry.resource.fdflags ?? 0);
      if (err !== 0) return err;
      entry.resource.fdflags = flags! >>> 0;
      return 0;
    }
    const file = fileWithRight(fd!, RIGHT_FD_FDSTAT_SET_FLAGS);
    if (file === undefined) return origSetFlags ? origSetFlags(fd!, flags!) : 8;
    if (typeof file === "number") return file;
    return file.nodeFileOps.setFlags(flags! >>> 0);
  });
  const origFilestat = wasi.fd_filestat_get;
  wasi.fd_filestat_get = guard((fd, ptr) => {
    const entry = descriptors.get(fd! >>> 0);
    if (entry?.resource.kind === "device" && (entry.rightsBase & RIGHT_FD_FILESTAT_GET) === 0n) return 76;
    const file = fileWithRight(fd!, RIGHT_FD_FILESTAT_GET);
    if (file === undefined) return origFilestat ? origFilestat(fd!, ptr!) : 8;
    if (typeof file === "number") return file;
    const at = ptr! >>> 0;
    views().range(at, 64).fill(0);
    return file.nodeFileOps.filestat(views().view(), at);
  });
  const origSetSize = wasi.fd_filestat_set_size;
  wasi.fd_filestat_set_size = guard((fd, size) => {
    const file = fileWithRight(fd!, RIGHT_FD_FILESTAT_SET_SIZE);
    if (file === undefined) return origSetSize ? origSetSize(fd!, size!) : 8;
    if (typeof file === "number") return file;
    return file.nodeFileOps.setSize(BigInt(size!));
  });
  const origSetTimes = wasi.fd_filestat_set_times;
  wasi.fd_filestat_set_times = guard((fd, atim, mtim, fstFlags) => {
    const file = fileWithRight(fd!, RIGHT_FD_FILESTAT_SET_TIMES);
    if (file === undefined) return origSetTimes ? origSetTimes(fd!, atim!, mtim!, fstFlags!) : 8;
    if (typeof file === "number") return file;
    return file.nodeFileOps.setTimes(BigInt(atim!), BigInt(mtim!), fstFlags! >>> 0);
  });
  const origAllocate = wasi.fd_allocate;
  wasi.fd_allocate = guard((fd, offset, len) => {
    const file = fileWithRight(fd!, RIGHT_FD_ALLOCATE);
    if (file === undefined) return origAllocate ? origAllocate(fd!, offset!, len!) : 8;
    if (typeof file === "number") return file;
    return file.nodeFileOps.allocate(BigInt(offset!), BigInt(len!));
  });
  const origAdvise = wasi.fd_advise;
  wasi.fd_advise = guard((fd, offset, len, advice) => {
    const entry = descriptors.get(fd! >>> 0);
    if (entry?.resource.kind === "device") return (entry.rightsBase & RIGHT_FD_ADVISE) === 0n ? 76 : 0;
    const file = fileWithRight(fd!, RIGHT_FD_ADVISE);
    if (file === undefined) return origAdvise ? origAdvise(fd!, offset!, len!, advice!) : 8;
    if (typeof file === "number") return file;
    return 0;
  });
  for (const name of ["fd_sync", "fd_datasync"] as const) {
    const orig = wasi[name];
    const dataOnly = name === "fd_datasync";
    const right = dataOnly ? RIGHT_FD_DATASYNC : RIGHT_FD_SYNC;
    wasi[name] = guard(fd => {
      const entry = descriptors.get(fd! >>> 0);
      if (entry?.resource.kind === "device") return (entry.rightsBase & right) === 0n ? 76 : 0;
      const file = fileWithRight(fd!, right);
      if (file === undefined) return orig ? orig(fd!) : 8;
      if (typeof file === "number") return file;
      return file.nodeFileOps.sync(dataOnly);
    });
  }
  const origPoll = wasi.poll_oneoff;
  const clockTimeGet = wasi.clock_time_get as ((...args: (number | bigint)[]) => number) | undefined;
  if (origPoll) {
    wasi.poll_oneoff = guard((input, output, count, result) => {
      if (!count) return 28;
      if (isSignalPending()) return 27;
      const v = views();
      const mixed = hasDeviceSubscription(v, descriptors, input! >>> 0, count! >>> 0);
      if (typeof mixed === "number") return mixed;
      if (!mixed) return origPoll(input!, output!, count!, result!);
      return pollMixedWithDevices(v, descriptors, origPoll, clockTimeGet, input! >>> 0, output! >>> 0, count! >>> 0, result! >>> 0);
    });
  }
}

/** `runtime_fs.path_permissions_get` (Waffle docs/host-abi.md, "Inode permission query") over Node WASI. */
function permissionsImport(memory: () => WebAssembly.Memory, descriptors: DescriptorTable, permissions: NodePermissions | undefined) {
  const EBADF = 8, EFAULT = 21, EINVAL = 28, ENOTDIR = 54, ENOTSUP = 58, ENOTCAPABLE = 76;
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  return (fd: number, pathPtr: number, pathLen: number, flags: number, outPtr: number): number => {
    if (!permissions) return ENOTSUP;
    if (((flags >>> 0) & ~1) !== 0) return ENOTSUP;
    const ptr = pathPtr >>> 0, len = pathLen >>> 0, out = outPtr >>> 0;
    const size = memory().buffer.byteLength;
    if (ptr + len > size || out + 16 > size) return EFAULT;
    let path: string;
    try { path = decoder.decode(new Uint8Array(memory().buffer, ptr, len)); } catch { return EINVAL; }
    if (!path || path.includes("\0")) return EINVAL;
    const entry = descriptors.get(fd >>> 0);
    if (!entry) return EBADF;
    if (entry.resource.kind !== "directory") return ENOTDIR;
    if ((entry.rightsBase & RIGHT_PATH_FILESTAT_GET) === 0n) return ENOTCAPABLE;
    const nodeFd = nodeWasiDescriptor(entry);
    if (nodeFd === undefined) return EBADF;
    const result = permissions(nodeFd, path, ((flags >>> 0) & 1) !== 0);
    if (typeof result === "number") return result;
    const view = new DataView(memory().buffer);
    view.setUint32(out, result[0], true);
    view.setUint32(out + 4, result[1], true);
    view.setUint32(out + 8, result[2], true);
    view.setUint32(out + 12, result[3], true);
    return 0;
  };
}

/** `runtime_fs.path_open_cooperative` (Waffle host interface 4) over Node WASI. */
function pathOpenCooperativeImport(
  memory: () => WebAssembly.Memory,
  descriptors: DescriptorTable,
  links: NodeLinks | undefined,
  rawClose: (fd: number) => number,
  adoptFile: (guestFd: number) => void,
) {
  const EBADF = 8, EEXIST = 20, EFAULT = 21, EINVAL = 28, ENOENT = 44, ENOTDIR = 54, ENOTSUP = 58, ENOTCAPABLE = 76;
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  return (
    fd: number,
    dirflags: number,
    pathPtr: number,
    pathLen: number,
    oflags: number,
    rightsBase: bigint,
    rightsInheriting: bigint,
    fdflags: number,
    expectedAlias: bigint,
    outPtr: number,
  ): number => {
    const df = dirflags >>> 0, of = oflags >>> 0, ff = fdflags >>> 0;
    if (expectedAlias < -1n || expectedAlias > 0xffff_ffffn || (df & ~1) !== 0 || (of & ~15) !== 0) return EINVAL;
    if (expectedAlias !== -1n && (of & (O_CREAT | O_EXCL)) !== 0) return EINVAL;
    const dir = descriptors.get(fd >>> 0);
    if (!dir) return EBADF;
    if (dir.resource.kind !== "directory") return ENOTDIR;
    if ((dir.rightsBase & RIGHT_PATH_OPEN) === 0n) return ENOTCAPABLE;
    const base = BigInt.asUintN(64, rightsBase);
    const inheriting = BigInt.asUintN(64, rightsInheriting);
    if ((base & dir.rightsInheriting) !== base || (inheriting & dir.rightsInheriting) !== inheriting) return ENOTCAPABLE;
    if ((of & O_CREAT) !== 0 && (dir.rightsBase & RIGHT_PATH_CREATE_FILE) === 0n) return ENOTCAPABLE;
    if ((of & O_TRUNC) !== 0 && (dir.rightsBase & RIGHT_PATH_FILESTAT_SET_SIZE) === 0n) return ENOTCAPABLE;
    const flagErr = descriptorFlagError(ff);
    if (flagErr !== 0) return flagErr;
    const ptr = pathPtr >>> 0, len = pathLen >>> 0, out = outPtr >>> 0;
    const bytes = new Uint8Array(memory().buffer);
    if (ptr + len > bytes.length || out + 8 > bytes.length) return EFAULT;
    let path: string;
    try { path = decoder.decode(bytes.subarray(ptr, ptr + len)); } catch { return EINVAL; }
    if (path.includes("\0")) return EINVAL;
    if (!links) return ENOTSUP;
    if (dir !== descriptors.rootPreopen()) return ENOTCAPABLE;
    if (!path) return ENOENT;
    const exclusive = (of & (O_CREAT | O_EXCL)) === (O_CREAT | O_EXCL);
    const follow = !exclusive && ((df & 1) !== 0 || path.endsWith("/"));
    const resolved = links.resolveCooperative(path, follow, expectedAlias === -1n ? null : Number(expectedAlias));
    if (typeof resolved === "number") return resolved;
    const view = () => new DataView(memory().buffer);
    if (resolved.kind === "alias") {
      view().setUint32(out + 4, resolved.logical, true);
      view().setUint32(out, 1, true);
      return 0;
    }
    if (resolved.kind === "null") {
      if ((of & O_DIRECTORY) !== 0) return ENOTDIR;
      if (exclusive) return EEXIST;
      const guestFd = descriptors.open(createNodeNullDevice(ff), base, inheriting);
      view().setUint32(out + 4, guestFd, true);
      view().setUint32(out, 0, true);
      return 0;
    }
    const opened = links.openResolved(resolved.resolved, resolved.trailingSlash, df, of, base, inheriting, ff);
    if (typeof opened === "number") return opened;
    const resource = opened.isDirectory
      ? { kind: "directory" as const, handle: opened.nodeFd, nodeWasiFd: opened.nodeFd, fdflags: ff }
      : { kind: "file" as const, handle: opened.nodeFd, nodeWasiFd: opened.nodeFd, offset: 0, append: (ff & FDFLAG_APPEND) !== 0, fdflags: ff };
    const description = new OpenDescription(resource, () => { rawClose(opened.nodeFd); });
    let guestFd: number;
    try {
      guestFd = descriptors.add(description, { rightsBase: base, rightsInheriting: inheriting });
    } catch (error) {
      if (!description.references) rawClose(opened.nodeFd);
      throw error;
    }
    if (!opened.isDirectory) adoptFile(guestFd);
    view().setUint32(out + 4, guestFd, true);
    view().setUint32(out, 0, true);
    return 0;
  };
}

function reopenNativeFileDescriptor(
  descriptors: DescriptorTable,
  file: NativeFile,
  oflags: number,
  fdflags: number,
  base: bigint,
  createTrackedNativeFile: (
    osFd: number,
    meta: { readable: boolean; writable: boolean; resizable?: boolean; append: boolean; fdflags: number; host?: string; dev?: bigint; ino?: bigint },
  ) => OpenDescription,
): { fd: number } | { errno: number } {
  if ((oflags & O_DIRECTORY) !== 0) return { errno: 54 };
  const wantRead = (base & RIGHT_FD_READ) !== 0n;
  const wantWrite = (base & RIGHT_FD_WRITE) !== 0n;
  const wantResize = (base & RIGHT_FD_FILESTAT_SET_SIZE) !== 0n;
  const reopened = reopenNativeFileFd(file.nodeFile, wantRead, wantWrite, wantResize, oflags, fdflags);
  if (typeof reopened !== "number") return reopened;
  const description = createTrackedNativeFile(reopened, {
    readable: wantRead,
    writable: wantWrite,
    resizable: wantResize,
    append: wantWrite && (fdflags & FDFLAG_APPEND) !== 0,
    fdflags,
    host: file.nodeFile.host,
    dev: file.nodeFile.dev,
    ino: file.nodeFile.ino,
  });
  try {
    return { fd: descriptors.add(description, { rightsBase: base, rightsInheriting: 0n }) };
  } catch (error) {
    if (!description.references) { description.retain(); description.drop(); }
    throw error;
  }
}

/** `runtime_fs.fd_reopen_alias` (Waffle host interface 4) over Node WASI. */
function reopenAliasImport(
  memory: () => WebAssembly.Memory,
  descriptors: DescriptorTable,
  createTrackedNativeFile: (
    osFd: number,
    meta: { readable: boolean; writable: boolean; resizable?: boolean; append: boolean; fdflags: number; host?: string; dev?: bigint; ino?: bigint },
  ) => OpenDescription,
) {
  const EACCES = 2, EBADF = 8, EFAULT = 21, EINVAL = 28, EISDIR = 31, ENOTDIR = 54, ENOTCAPABLE = 76;
  return (fd: number, oflags: number, fdflags: number, rightsBase: bigint, outPtr: number): number => {
    const root = descriptors.rootPreopen();
    if (!root || (root.rightsBase & RIGHT_PATH_OPEN) === 0n) return ENOTCAPABLE;
    const of = oflags >>> 0, ff = fdflags >>> 0;
    if ((of & (O_CREAT | O_EXCL)) !== 0) return EINVAL;
    const base = BigInt.asUintN(64, rightsBase);
    if ((base & root.rightsInheriting) !== base) return ENOTCAPABLE;
    if ((of & O_TRUNC) !== 0 && (root.rightsBase & RIGHT_PATH_FILESTAT_SET_SIZE) === 0n) return ENOTCAPABLE;
    const out = outPtr >>> 0;
    if (out + 4 > memory().buffer.byteLength) return EFAULT;
    const source = descriptors.get(fd >>> 0);
    if (!source) return EBADF;
    if ((of & ~15) !== 0) return EINVAL;
    const flagErr = descriptorFlagError(ff);
    if (flagErr !== 0) return flagErr;
    const file = nativeFileResource(source.resource);
    if (file) {
      const reopened = reopenNativeFileDescriptor(descriptors, file, of, ff, base, createTrackedNativeFile);
      if ("errno" in reopened) return reopened.errno;
      new DataView(memory().buffer).setUint32(out, reopened.fd, true);
      return 0;
    }
    const isDir = source.resource.kind === "directory";
    if ((of & O_DIRECTORY) !== 0 && !isDir) return ENOTDIR;
    if ((of & O_TRUNC) !== 0 && isDir) return EISDIR;
    const access = isDir ? RIGHT_FD_WRITE : RIGHT_FD_READ | RIGHT_FD_WRITE;
    if ((base & access & ~source.rightsBase) !== 0n) return EACCES;
    const guestFd = descriptors.add(source.description, { rightsBase: base & source.rightsBase, rightsInheriting: 0n });
    new DataView(memory().buffer).setUint32(out, guestFd, true);
    return 0;
  };
}

/** `runtime_fs.path_realpath` (Waffle docs/host-abi.md, "Canonical path query") over Node WASI
 * descriptors: the pathname's exact UTF-8 bytes, disjoint outputs, ENOBUFS with the needed length. */
function realpathImport(memory: () => WebAssembly.Memory, descriptors: DescriptorTable, realpath: NodeRealpath | undefined) {
  const EBADF = 8, EFAULT = 21, EINVAL = 28, ENOBUFS = 42, ENOTDIR = 54, ENOTSUP = 58, ENOTCAPABLE = 76;
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  return (fd: number, pathPtr: number, pathLen: number, bufPtr: number, bufLen: number, usedPtr: number): number => {
    const ptr = pathPtr >>> 0, len = pathLen >>> 0, buf = bufPtr >>> 0, capacity = bufLen >>> 0, used = usedPtr >>> 0;
    const size = memory().buffer.byteLength;
    if (ptr + len > size || buf + capacity > size || used + 4 > size) return EFAULT;
    if (capacity > 0 && buf < used + 4 && used < buf + capacity) return EINVAL;
    let path: string;
    try { path = decoder.decode(new Uint8Array(memory().buffer, ptr, len)); } catch { return EINVAL; }
    if (path.includes("\0")) return EINVAL;
    const entry = descriptors.get(fd >>> 0);
    if (!entry) return EBADF;
    if (entry.resource.kind !== "directory") return ENOTDIR;
    if ((entry.rightsBase & RIGHT_PATH_FILESTAT_GET) === 0n) return ENOTCAPABLE;
    const nodeFd = nodeWasiDescriptor(entry);
    if (nodeFd === undefined) return EBADF;
    if (!realpath) return ENOTSUP;
    const real = realpath(nodeFd, path);
    if (typeof real === "number") return real;
    const bytes = new TextEncoder().encode(real);
    new DataView(memory().buffer).setUint32(used, bytes.length, true);
    if (bytes.length > capacity) return ENOBUFS;
    new Uint8Array(memory().buffer, buf, bytes.length).set(bytes);
    return 0;
  };
}

function allowUnstartedWasiClose(close: (fd: number) => number) {
  return (fd: number) => {
    try { return close(fd); }
    catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "ERR_WASI_NOT_STARTED") return 0;
      throw error;
    }
  };
}

/** Waffle's `runtime_fs` watch ABI over this host's descriptor table (adapted from Waffle 0.0.103
 * `Wasi.watchOpen`/`watchRead`; docs/bun-patches/portable-filesystem-watcher.md). Node WASI
 * serves the real filesystem and has no change source, so this host answers as Waffle's Wasi
 * does for a filesystem without `watches`: a valid file or directory reports ENOTSUP, and no
 * watch id ever exists for read or close. */
function watchImports(memory: () => WebAssembly.Memory, descriptors: DescriptorTable,
  guard: (fn: (...args: number[]) => number) => (...args: number[]) => number): WebAssembly.ModuleImports {
  const EAGAIN = 6, EBADF = 8, EFAULT = 21, EINVAL = 28, ENOTSUP = 58;
  const fits = (...ranges: [number, number][]) => ranges.every(([at, length]) => (at >>> 0) + length <= memory().buffer.byteLength);
  const overlap = ([a, aLength]: [number, number], [b, bLength]: [number, number]) =>
    aLength > 0 && bLength > 0 && (a >>> 0) < (b >>> 0) + bLength && (b >>> 0) < (a >>> 0) + aLength;
  return {
    watch_open: guard((fd, flags, out) => {
      if (!fits([out!, 4])) return EFAULT;
      if ((flags! >>> 0) & ~1) return EINVAL;
      const entry = descriptors.get(fd! >>> 0);
      if (!entry) return EBADF;
      return entry.resource.kind === "file" || entry.resource.kind === "directory" || nativeFileResource(entry.resource) ? ENOTSUP : EINVAL;
    }),
    watch_read: guard((_id, buf, len, out) => {
      if (!fits([buf!, len! >>> 0], [out!, 4])) return EFAULT;
      return overlap([buf!, len! >>> 0], [out!, 4]) ? EINVAL : EBADF;
    }),
    // No id ever exists, so nothing is ready: EAGAIN with out_id 0 once the spans are valid.
    watch_next: guard((outId, buf, len, out) => {
      if (!fits([outId!, 4], [buf!, len! >>> 0], [out!, 4])) return EFAULT;
      if (overlap([outId!, 4], [out!, 4]) || overlap([buf!, len! >>> 0], [outId!, 4]) || overlap([buf!, len! >>> 0], [out!, 4])) return EINVAL;
      new DataView(memory().buffer).setUint32(outId! >>> 0, 0, true);
      return EAGAIN;
    }),
    watch_ready: guard(() => 0),
    watch_close: guard(() => EBADF),
  };
}
