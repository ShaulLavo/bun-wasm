// Symbolic links in the guest's namespace for Node's WASI (uvwasi).
//
// uvwasi refuses to create a symlink with an absolute target, follows an absolute final link
// against its preopen, and lets the host kernel follow every intermediate link: a relative link
// that climbs out of a preopen reaches host files. Here every path call is resolved first, the
// way Linux would inside the guest namespace: an absolute target restarts at guest `/`, `..`
// stops there, and at most 40 links are followed. uvwasi then receives the deepest preopen
// holding the result and a relative path with no link left for the kernel to follow. Links are
// stored as the guest wrote them. Node has no `openat2(RESOLVE_BENEATH)`, so a link swapped in
// by another process between this walk and uvwasi's call is the one gap left. Paths here are
// byte strings, one char per byte, so a name or link target need not be UTF-8; `bytesOf` turns
// one into the Buffer each host call takes.
// docs/bun-patches/node-wasi-guest-symlinks.md describes the contract.
import { Buffer } from "node:buffer";
import { accessSync, constants, lstatSync, readlinkSync, realpathSync, symlinkSync } from "node:fs";

type Preview1 = Record<string, (...args: never[]) => number>;
type Call = (...args: unknown[]) => number;

const ACCES = 2, BADF = 8, EXIST = 20, FAULT = 21, INVAL = 28, LOOP = 32, NAMETOOLONG = 37, NOENT = 44, NOTDIR = 54, PERM = 63, NOTCAPABLE = 76;
const O_CREAT = 1, O_DIRECTORY = 2, O_EXCL = 4;
const FD_READ = 1n << 1n, FD_WRITE = 1n << 6n, FD_FILESTAT_GET = 1n << 21n, FD_FILESTAT_SET_SIZE = 1n << 22n, FD_APPEND = 1;
const UVWASI_INHERITING_RIGHTS = (1n << 28n) - 1n;
const MAX_LINKS = 40;
const PATH_LIMIT = 32 << 10;
const VIRTUAL_DIRS = new Set(["dev", "dev/fd", "proc", "proc/self", "proc/self/fd"]);
const ERRNO: Record<string, number> = {
  EACCES: 2, EBADF: BADF, EBUSY: 10, EEXIST: 20, EINVAL: 28, EIO: 29, EISDIR: 31, ELOOP: LOOP,
  ENAMETOOLONG: NAMETOOLONG, ENOENT: NOENT, ENOSPC: 51, ENOTDIR: NOTDIR, ENOTEMPTY: 55, EPERM: PERM,
  EROFS: 69, EXDEV: 75,
};

/** A path argument: positions of its descriptor, pointer and length, and of lookup flags whose
 * bit 0 follows a final link. */
interface PathArg { fd: number; ptr: number; len: number; flags?: number }
/** Outputs are (pointer position, size) or, for a buffer, (pointer position, length position). */
interface Op {
  paths: readonly PathArg[]; output?: readonly [at: number, size: number]; buffer?: readonly [at: number, len: number];
  /** path_open: its oflags sit at position 4, and a final link it doesn't follow is refused here. */
  open?: true;
}

const one = (fd: number, ptr: number, len: number, flags?: number): PathArg => ({ fd, ptr, len, flags });
const OPS: Record<string, Op> = {
  path_create_directory: { paths: [one(0, 1, 2)] },
  path_filestat_get: { paths: [one(0, 2, 3, 1)], output: [4, 64] },
  path_filestat_set_times: { paths: [one(0, 2, 3, 1)] },
  path_link: { paths: [one(0, 2, 3, 1), one(4, 5, 6)] },
  path_open: { paths: [one(0, 2, 3, 1)], output: [8, 4], open: true },
  path_readlink: { paths: [one(0, 1, 2)], output: [5, 4], buffer: [3, 4] },
  path_remove_directory: { paths: [one(0, 1, 2)] },
  path_rename: { paths: [one(0, 1, 2), one(3, 4, 5)] },
  path_unlink_file: { paths: [one(0, 1, 2)] },
};

/** `guest` and `host` are byte strings. */
interface Mount { guest: string; host: string; fd: number }
interface Resolved { mount: Mount; relative: string; guest: string }
type Kind = { kind: "missing" | "directory" | "other" } | { kind: "link"; target: string };

/** A byte-string path as the bytes a host call takes. */
function bytesOf(path: string): Buffer {
  return Buffer.from(path, "latin1");
}

/** Bytes as a byte string: one char per byte. */
function byteString(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("latin1");
}

/** A walk mark: never a component, since `parts` drops every `.`. */
const DIRECTORY = ".";

/** Whether `path` must name a directory: it ends in `/` or `/.`, or is `.`. */
function namesDirectory(path: string): boolean {
  return path.endsWith("/") || path === "." || path.endsWith("/.");
}

function parts(path: string): string[] {
  return path.split("/").filter(part => part && part !== ".");
}

/** The guest path of `path` opened from `base`, unresolved. */
function joinGuest(base: string, path: string): string {
  if (path.startsWith("/")) return path;
  const joined = [base.replace(/\/+$/, "")].concat(parts(path)).join("/");
  return joined || "/";
}

function errnoOf(error: unknown): number {
  const code = error instanceof Error && "code" in error ? String(error.code) : "";
  return ERRNO[code] ?? 29;
}

class GuestNamespace {
  readonly mounts: Mount[];

  constructor(preopens: Record<string, string>) {
    this.mounts = Object.entries(preopens).map(([guest, host], index) => ({
      guest: byteString(Buffer.from(guest.replace(/(.)\/+$/, "$1"))), host: byteString(realpathSync.native(host, "buffer")), fd: 3 + index,
    })).filter(mount => mount.guest.startsWith("/"));
  }

  /** The deepest mount holding a normalized absolute guest path, and the rest of the path. */
  mount(path: string): { mount: Mount; rest: string } | undefined {
    let best: { mount: Mount; rest: string } | undefined;
    for (const mount of this.mounts) {
      const prefix = mount.guest === "/" ? "" : mount.guest;
      if (path !== prefix && !path.startsWith(prefix + "/")) continue;
      if (best && best.mount.guest.length >= mount.guest.length) continue;
      best = { mount, rest: path.slice(prefix.length).replace(/^\/+/, "") };
    }
    return best;
  }

  host(path: string): string | undefined {
    const found = this.mount(path);
    if (!found) return undefined;
    return found.rest ? `${found.mount.host}/${found.rest}` : found.mount.host;
  }

  kind(path: string): Kind {
    // A nested mount makes its ancestors directories in the guest namespace.
    if (this.mounts.some(mount => mount.guest.length > path.length && mount.guest.startsWith(path === "/" ? "/" : path + "/")))
      return { kind: "directory" };
    const host = this.host(path);
    if (host === undefined) return { kind: "missing" };
    const stat = (() => { try { return lstatSync(bytesOf(host), { throwIfNoEntry: false }); } catch { return undefined; } })();
    if (!stat) return { kind: "missing" };
    if (stat.isDirectory()) return { kind: "directory" };
    if (!stat.isSymbolicLink()) return { kind: "other" };
    try { return { kind: "link", target: byteString(readlinkSync(bytesOf(host), "buffer")) }; } catch { return { kind: "missing" }; }
  }

  /** Resolve `path` from guest directory `start` as Linux would inside the guest namespace. With
   * `directories`, a path or link target ending in `/` or `/.` (or being `.`) makes the
   * component before it a directory, as realpath(3) requires; a `DIRECTORY` mark stands for it. */
  resolve(start: string, path: string, follow: boolean, directories = false): Resolved | number {
    follow ||= path.endsWith("/");
    const pending = (path.startsWith("/") ? [] : parts(start)).concat(parts(path));
    if (directories && namesDirectory(path)) pending.push(DIRECTORY);
    pending.reverse();
    const current: string[] = [];
    let links = 0;
    while (pending.length) {
      const part = pending.pop()!;
      // The component before a mark is no longer last, so it must be a directory.
      if (part === DIRECTORY) continue;
      if (part === "..") { current.pop(); continue; }
      current.push(part);
      const last = !pending.length;
      if (last && !follow) break;
      const found = this.kind("/" + current.join("/"));
      if (found.kind === "link") {
        if (++links > MAX_LINKS) return LOOP;
        current.pop();
        if (found.target.startsWith("/")) current.length = 0;
        if (directories && namesDirectory(found.target)) pending.push(DIRECTORY);
        for (const next of parts(found.target).reverse()) pending.push(next);
        continue;
      }
      if (!last && found.kind === "missing") return NOENT;
      if (!last && found.kind === "other") return NOTDIR;
    }
    const guest = "/" + current.join("/");
    const found = this.mount(guest);
    if (!found) return NOENT;
    let relative = found.rest || ".";
    if (path.endsWith("/") && relative !== ".") relative += "/";
    return { mount: found.mount, relative, guest };
  }

  /** Whether uvwasi can take `path` from preopen `fd` unchanged: no `..`, no absolute path, no
   * link in the parent chain, and no final link to follow. Another directory's recorded path
   * may be stale (another process can rename it), so its calls are always resolved here. */
  direct(fd: number, start: string, path: string, follow: boolean): boolean {
    if (path.startsWith("/") || parts(path).includes("..")) return false;
    const guest = joinGuest(start, path);
    // Only when this preopen is the deepest one holding the path, so nested preopens agree.
    if (this.mount(guest)?.mount.fd !== fd) return false;
    const parent = guest.slice(0, guest.lastIndexOf("/")) || "/";
    const host = this.host(parent);
    if (host === undefined) return false;
    try { if (byteString(realpathSync.native(bytesOf(host), "buffer")) !== host) return false; } catch { return false; }
    if (!follow && !path.endsWith("/")) return true;
    const final = this.host(guest);
    if (final === undefined) return false;
    try { return !lstatSync(bytesOf(final), { throwIfNoEntry: false })?.isSymbolicLink(); } catch { return false; }
  }

  /** uvwasi's path_open never passes O_NOFOLLOW to the kernel, so a final link it isn't to follow
   * is answered here: ELOOP, or EEXIST for O_CREAT|O_EXCL on anything already there. */
  refuseFinal(guest: string, exclusive: boolean): number {
    const host = this.host(guest);
    if (host === undefined) return 0;
    const stat = (() => { try { return lstatSync(bytesOf(host), { throwIfNoEntry: false }); } catch { return undefined; } })();
    if (!stat) return 0;
    if (exclusive) return EXIST;
    return stat.isSymbolicLink() ? LOOP : 0;
  }
}

/** Guest memory access for one call: strings in, resolved paths out through a saved region. */
class Memory {
  private readonly memory: () => WebAssembly.Memory;
  constructor(memory: () => WebAssembly.Memory) { this.memory = memory; }
  bytes() { return new Uint8Array(this.memory().buffer); }
  /** A guest path as a byte string. */
  string(ptr: number, len: number): string | number {
    if (!this.inside(ptr, len)) return FAULT;
    return byteString(this.bytes().subarray(ptr, ptr + len));
  }
  /** A copy of guest bytes that need not be UTF-8, as a link target's need not be. */
  raw(ptr: number, len: number): Uint8Array | number {
    if (!this.inside(ptr, len)) return FAULT;
    return this.bytes().slice(ptr, ptr + len);
  }
  inside(ptr: number, len: number) { return ptr >= 0 && len >= 0 && ptr + len <= this.bytes().length; }
  /** Run `call` with `texts` written at the end of guest memory, restoring those bytes after.
   * The guest is one agent blocked in this call, so it never observes the region. */
  borrow(texts: readonly string[], outputs: readonly (readonly [number, number])[], call: (ptrs: number[]) => number): number {
    // Node's WASI reads a followed path up to a NUL, past its length: terminate each one.
    const encoded = texts.map(text => bytesOf(text + "\0"));
    const total = encoded.reduce((sum, bytes) => sum + bytes.length, 0);
    if (encoded.some(bytes => bytes.length > PATH_LIMIT)) return NAMETOOLONG;
    const memory = this.bytes();
    const start = this.region(memory.length, total, outputs);
    if (start === undefined) return FAULT;
    const saved = memory.slice(start, start + total);
    const ptrs: number[] = [];
    let at = start;
    for (const bytes of encoded) { memory.set(bytes, at); ptrs.push(at); at += bytes.length; }
    try { return call(ptrs); } finally { this.bytes().set(saved, start); }
  }
  /** Borrow `size` bytes at the end of guest memory (disjoint from `outputs`), restoring them after. */
  scratch<T>(size: number, outputs: readonly (readonly [number, number])[], call: (at: number) => T): T | undefined {
    const memory = this.bytes();
    const start = this.region(memory.length, size, outputs);
    if (start === undefined) return undefined;
    const saved = memory.slice(start, start + size);
    try { return call(start); } finally { this.bytes().set(saved, start); }
  }
  /** The top of memory, or just below an output, whichever misses every output. */
  private region(size: number, total: number, outputs: readonly (readonly [number, number])[]): number | undefined {
    const candidates = [size - total].concat(outputs.map(([at]) => at - total));
    return candidates.find(start => start >= 0 && outputs.every(([at, length]) => at + length <= start || at >= start + total));
  }
}

/** realpath(3) in the guest namespace from a Node WASI descriptor (Waffle's
 * `runtime_fs.path_realpath`, docs/host-abi.md): the absolute guest path, or a WASI errno.
 * Both paths are byte strings, one char per byte. */
export type NodeRealpath = (fd: number, path: string) => string | number;

/** Inode permission query in the guest namespace from a Node WASI descriptor (Waffle's
 * `runtime_fs.path_permissions_get`, docs/host-abi.md): `[mode, modeSupported, access, accessSupported]` or a WASI errno.
 * `path` is a byte string. */
export type NodePermissions = (fd: number, path: string, follow?: boolean) => readonly [number, number, number, number] | number;

export interface NodeOpenedFile {
  /** The host path's bytes. */
  host: Buffer;
  dev: bigint;
  ino: bigint;
  readable: boolean;
  writable: boolean;
  resizable?: boolean;
  append: boolean;
  fdflags: number;
}

export type CooperativeResolution =
  | { kind: "alias"; logical: number }
  | { kind: "null" }
  | { kind: "inode"; resolved: Resolved; trailingSlash: boolean };

export interface OpenedNodeDescriptor {
  nodeFd: number;
  isDirectory: boolean;
}

export interface NodeLinks {
  realpath: NodeRealpath;
  permissions: NodePermissions;
  preopenPath(fd: number): string | undefined;
  /** `path` is a byte string, one char per byte. */
  resolveCooperative(path: string, follow: boolean, expectedAlias: number | null): CooperativeResolution | number;
  openResolved(
    resolved: Resolved,
    trailingSlash: boolean,
    dirflags: number,
    oflags: number,
    rightsBase: bigint,
    rightsInheriting: bigint,
    fdflags: number,
  ): OpenedNodeDescriptor | number;
  openedFile(fd: number): NodeOpenedFile | undefined;
  fileIo(fd: number, ptr: number, len: number, write: boolean): number;
}

/** Wrap uvwasi's path calls (taking Node WASI descriptors) to resolve in the guest namespace. */
export function installNodeLinks(wasi: Preview1, memory: () => WebAssembly.Memory, preopens: Record<string, string>): NodeLinks {
  const namespace = new GuestNamespace(preopens);
  const guest = new Memory(memory);
  const paths = new Map(namespace.mounts.map(mount => [mount.fd, mount.guest]));
  const preopenPaths = new Map(namespace.mounts.map(mount => [mount.fd, bytesOf(mount.guest).toString()]));
  const files = new Map<number, NodeOpenedFile>();
  const original = wasi as unknown as Record<string, Call>;
  const rawOpen = original.path_open;
  const rawRead = original.fd_read;
  const rawWrite = original.fd_write;
  const rawFilestat = original.fd_filestat_get;
  for (const [name, op] of Object.entries(OPS)) {
    const call = original[name];
    if (!call) continue;
    original[name] = (...args: unknown[]) => {
      const result = resolvedCall(namespace, guest, paths, op, call, args);
      if (typeof result === "number") return result;
      if (name === "path_open") return recordOpen(namespace, guest, paths, files, rawFilestat, args, result);
      if (name === "path_rename") return recordRename(namespace, paths, files, result);
      return result.errno;
    };
  }
  const symlink = original.path_symlink;
  if (symlink) original.path_symlink = (...args: unknown[]) => createLink(namespace, guest, paths, symlink, args);
  const close = original.fd_close;
  if (close) original.fd_close = (...args: unknown[]) => {
    const result = close(...args);
    if (result === 0) {
      const fd = args[0] as number;
      paths.delete(fd);
      files.delete(fd);
    }
    return result;
  };
  return {
    realpath: (fd, path) => realpath(namespace, paths, fd, path),
    permissions: (fd, path, follow = true) => permissions(namespace, paths, fd, path, follow),
    preopenPath: fd => preopenPaths.get(fd),
    resolveCooperative: (path, follow, expectedAlias) => resolveCooperativePath(namespace, path, follow, expectedAlias),
    openResolved: (resolved, trailingSlash, dirflags, oflags, rightsBase, rightsInheriting, fdflags) =>
      openResolvedInode(namespace, guest, paths, files, rawOpen, rawFilestat, resolved, trailingSlash, dirflags, oflags, rightsBase, rightsInheriting, fdflags),
    openedFile: fd => files.get(fd),
    fileIo: (fd, ptr, len, write) => ioDescriptor(guest, write ? rawWrite : rawRead, fd, ptr, len),
  };
}

function ioDescriptor(guest: Memory, call: Call | undefined, fd: number, ptr: number, len: number): number {
  if (!guest.inside(ptr, len)) return -FAULT;
  if (!call) return -BADF;
  if (len === 0) return 0;
  const result = guest.scratch(12, [[ptr, len]], at => {
    const view = new DataView(guest.bytes().buffer);
    view.setUint32(at, ptr, true);
    view.setUint32(at + 4, len, true);
    const errno = call(fd, at, 1, at + 8);
    if (errno !== 0) return -errno;
    return new DataView(guest.bytes().buffer).getUint32(at + 8, true);
  });
  return result ?? -FAULT;
}

function realpath(namespace: GuestNamespace, paths: Map<number, string>, fd: number, path: string): string | number {
  const start = paths.get(fd);
  if (start === undefined) return BADF;
  if (path.startsWith("/")) return PERM;
  if (namespace.kind(joinGuest(start, ".")).kind !== "directory") return NOTDIR;
  const resolved = namespace.resolve(start, path, true, true);
  if (typeof resolved === "number") return resolved;
  return namespace.kind(resolved.guest).kind === "missing" ? NOENT : resolved.guest;
}

function canAccess(host: string, flag: number): boolean {
  try { accessSync(bytesOf(host), flag); return true; } catch { return false; }
}

function permissions(
  namespace: GuestNamespace,
  paths: Map<number, string>,
  fd: number,
  path: string,
  follow: boolean,
): readonly [number, number, number, number] | number {
  const start = paths.get(fd);
  if (start === undefined) return BADF;
  if (namespace.kind(joinGuest(start, ".")).kind !== "directory") return NOTDIR;
  const resolved = namespace.resolve(start, path, follow || namesDirectory(path), true);
  if (typeof resolved === "number") return resolved;
  const host = resolved.relative === "." ? resolved.mount.host : `${resolved.mount.host}/${resolved.relative}`;
  let stat;
  try { stat = lstatSync(bytesOf(host)); } catch (error) { return errnoOf(error); }
  if (stat.isSymbolicLink()) return [stat.mode & 0o7777, 0o7777, 0, 0] as const;
  const isDir = stat.isDirectory();
  const readBit = canAccess(host, constants.R_OK) ? 4 : 0;
  const writeBit = canAccess(host, constants.W_OK) ? 2 : 0;
  const execBit = isDir && canAccess(host, constants.X_OK) ? 1 : 0;
  return [stat.mode & 0o7777, 0o7777, readBit | writeBit | execBit, isDir ? 7 : 6] as const;
}

/** A call's errno and the guest paths of its path arguments. */
interface Outcome { errno: number; guests?: string[] }

/** One call with its paths resolved; an errno, or the call's outcome and its first guest path. */
function resolvedCall(namespace: GuestNamespace, guest: Memory, paths: Map<number, string>, op: Op, call: Call, args: unknown[]): number | Outcome {
  const texts: string[] = [];
  const guests: string[] = [];
  const next = args.slice();
  for (const arg of op.paths) {
    const start = paths.get(args[arg.fd] as number);
    const path = guest.string(args[arg.ptr] as number, args[arg.len] as number);
    if (typeof path === "number") return path;
    // An empty path names nothing (ENOENT); uvwasi answers it.
    if (start === undefined || !path) return { errno: call(...args) };
    // O_CREAT|O_EXCL never follows a final link, whatever the lookup flags say.
    const exclusive = op.open === true && ((args[4] as number) & (O_CREAT | O_EXCL)) === (O_CREAT | O_EXCL);
    const follow = !exclusive && (arg.flags !== undefined && ((args[arg.flags] as number) & 1) === 1 || path.endsWith("/"));
    if (arg.flags !== undefined && follow) next[arg.flags] = (args[arg.flags] as number) | 1;
    const direct = namespace.direct(args[arg.fd] as number, start, path, follow);
    const resolved = direct ? undefined : namespace.resolve(start, path, follow);
    if (typeof resolved === "number") return resolved;
    const target = resolved?.guest ?? joinGuest(start, path);
    const refused = op.open && !follow ? namespace.refuseFinal(target, exclusive) : 0;
    if (refused) return refused;
    guests.push(target);
    texts.push(resolved?.relative ?? "");
    if (resolved) next[arg.fd] = resolved.mount.fd;
  }
  if (texts.every(text => !text)) return { errno: call(...next), guests };
  const outputs: (readonly [number, number])[] = [];
  if (op.output) outputs.push([args[op.output[0]] as number, op.output[1]]);
  if (op.buffer) outputs.push([args[op.buffer[0]] as number, args[op.buffer[1]] as number]);
  if (outputs.some(([at, size]) => !guest.inside(at, size))) return FAULT;
  const errno = guest.borrow(texts.filter(Boolean), outputs, ptrs => {
    let index = 0;
    op.paths.forEach((arg, slot) => {
      if (!texts[slot]) return;
      next[arg.ptr] = ptrs[index++];
      next[arg.len] = texts[slot].length;
    });
    return call(...next);
  });
  return { errno, guests };
}

function fileIdentity(
  guest: Memory,
  call: Call | undefined,
  fd: number,
  outputs: readonly (readonly [number, number])[],
): { dev: bigint; ino: bigint; filetype: number } | undefined {
  if (!call) return undefined;
  return guest.scratch(64, outputs, at => {
    if (call(fd, at) !== 0) return undefined;
    const view = new DataView(guest.bytes().buffer);
    return {
      dev: view.getBigUint64(at, true),
      ino: view.getBigUint64(at + 8, true),
      filetype: view.getUint8(at + 16),
    };
  });
}

function recordOpenedFile(
  files: Map<number, NodeOpenedFile>,
  fd: number,
  host: string,
  identity: { dev: bigint; ino: bigint; filetype: number } | undefined,
  args: unknown[],
): void {
  if (!identity || identity.filetype !== 4) return;
  const rights = BigInt(args[5] as bigint | number);
  const readable = (rights & FD_READ) !== 0n;
  const writable = (rights & FD_WRITE) !== 0n;
  const resizable = (rights & FD_FILESTAT_SET_SIZE) !== 0n;
  if (!readable && !writable && !resizable) return;
  const fdflags = Number(args[7]) & 0b11111;
  const append = writable && (fdflags & FD_APPEND) !== 0;
  files.set(fd, { host: bytesOf(host), dev: identity.dev, ino: identity.ino, readable, writable, resizable, append, fdflags });
}

function recordOpen(
  namespace: GuestNamespace,
  guest: Memory,
  paths: Map<number, string>,
  files: Map<number, NodeOpenedFile>,
  rawFilestat: Call | undefined,
  args: unknown[],
  outcome: Outcome,
): number {
  const opened = outcome.guests?.[0];
  if (outcome.errno !== 0 || opened === undefined) return outcome.errno;
  const out = args[8] as number;
  const fd = new DataView(guest.bytes().buffer, out, 4).getUint32(0, true);
  paths.set(fd, opened);
  files.delete(fd);
  if ((Number(args[4]) & O_DIRECTORY) !== 0) return 0;
  const host = namespace.host(opened);
  if (host === undefined) return 0;
  const identity = fileIdentity(guest, rawFilestat, fd, [[out, 4]]);
  recordOpenedFile(files, fd, host, identity, args);
  return 0;
}

/** A renamed directory moves this process's open descriptors under it, as on Linux. */
function recordRename(
  namespace: GuestNamespace,
  paths: Map<number, string>,
  files: Map<number, NodeOpenedFile>,
  outcome: Outcome,
): number {
  const [from, to] = outcome.guests ?? [];
  if (outcome.errno !== 0 || from === undefined || to === undefined) return outcome.errno;
  for (const [fd, path] of paths) {
    if (path !== from && !path.startsWith(from + "/")) continue;
    const moved = to + path.slice(from.length);
    paths.set(fd, moved);
    const file = files.get(fd);
    const host = file ? namespace.host(moved) : undefined;
    if (file && host !== undefined) files.set(fd, { ...file, host: bytesOf(host) });
  }
  return 0;
}

/** path_symlink: uvwasi stores no absolute target, so every link is written here, as given,
 * under its parent resolved in the guest namespace. The target is stored as its bytes, which
 * need not be UTF-8; uvwasi's path_readlink returns them unchanged. */
function createLink(namespace: GuestNamespace, guest: Memory, paths: Map<number, string>, call: Call, args: unknown[]): number {
  const [targetPtr, targetLen, fd, ptr, len] = args as number[];
  const target = guest.raw(targetPtr!, targetLen!);
  const path = guest.string(ptr!, len!);
  if (typeof target === "number") return target;
  if (typeof path === "number") return path;
  const start = paths.get(fd!);
  if (start === undefined) return call(...args);
  const resolved = namespace.resolve(start, path, false);
  if (typeof resolved === "number") return resolved;
  const host = resolved.relative === "." ? resolved.mount.host : `${resolved.mount.host}/${resolved.relative}`;
  try { symlinkSync(Buffer.from(target.buffer, target.byteOffset, target.byteLength), bytesOf(host)); return 0; } catch (error) { return errnoOf(error); }
}

interface CooperativeParents {
  dev?: string;
  devFd?: string;
  procFd?: string;
}

interface WalkCursor {
  guest: string;
  synthetic: boolean;
  inoKey?: string;
}

type CooperativeEndpoint = Exclude<CooperativeResolution, { kind: "inode" }>;

function stdioAlias(name: string): number | undefined {
  if (name === "stdin") return 0;
  if (name === "stdout") return 1;
  if (name === "stderr") return 2;
  return undefined;
}

function directLogicalAlias(path: string): number | undefined {
  const segments = path.split("/");
  const last = segments[segments.length - 1];
  if (!last || last === "." || last === "..") return undefined;
  const normalized = segments.filter(part => part && part !== ".").join("/");
  if (normalized === `dev/${last}`) return stdioAlias(last);
  if (normalized === `dev/fd/${last}` || normalized === `proc/self/fd/${last}`) {
    return /^[0-9]+$/.test(last) ? Number(last) : undefined;
  }
  return undefined;
}

function dirInoKey(namespace: GuestNamespace, guestPath: string): string | undefined {
  const host = namespace.host(guestPath);
  if (host === undefined) return undefined;
  try {
    const stat = lstatSync(bytesOf(host), { bigint: true, throwIfNoEntry: false });
    return stat?.isDirectory() ? `${stat.dev}:${stat.ino}` : undefined;
  } catch {
    return undefined;
  }
}

function canSearchGuestDir(namespace: GuestNamespace, guestPath: string): number {
  if (namespace.kind(guestPath).kind !== "directory") return NOTDIR;
  const host = namespace.host(guestPath);
  if (host === undefined) return 0;
  let stat;
  try { stat = lstatSync(bytesOf(host), { throwIfNoEntry: false }); } catch (error) { return errnoOf(error); }
  if (!stat) return 0;
  if (!stat.isDirectory()) return NOTDIR;
  return canAccess(host, constants.X_OK) ? 0 : ACCES;
}

function sameParents(a: CooperativeParents, b: CooperativeParents): boolean {
  return a.dev === b.dev && a.devFd === b.devFd && a.procFd === b.procFd;
}

function matchEndpoint(
  parents: CooperativeParents,
  parentIno: string | undefined,
  prefix: string,
  name: string,
): CooperativeEndpoint | undefined {
  if (prefix === "dev" || (parentIno !== undefined && parentIno === parents.dev)) {
    if (name === "null") return { kind: "null" };
    const stdio = stdioAlias(name);
    if (stdio !== undefined) return { kind: "alias", logical: stdio };
  }
  const inFdDir = prefix === "dev/fd" || prefix === "proc/self/fd"
    || (parentIno !== undefined && (parentIno === parents.devFd || parentIno === parents.procFd));
  if (inFdDir && /^[0-9]+$/.test(name)) return { kind: "alias", logical: Number(name) };
  return undefined;
}

function rootCursor(namespace: GuestNamespace): WalkCursor {
  return { guest: "/", synthetic: false, inoKey: dirInoKey(namespace, "/") };
}

function stepUpCursor(namespace: GuestNamespace, guestPath: string): WalkCursor {
  if (guestPath === "/") return rootCursor(namespace);
  const parent = guestPath.slice(0, guestPath.lastIndexOf("/")) || "/";
  if (namespace.kind(parent).kind === "directory") {
    return { guest: parent, synthetic: false, inoKey: dirInoKey(namespace, parent) };
  }
  return { guest: parent, synthetic: true };
}

function hasRemainingSegment(pending: readonly string[], offset: number): boolean {
  for (let i = offset; i < pending.length; i++) {
    if (pending[i]) return true;
  }
  return false;
}

function discoverReservedDir(namespace: GuestNamespace, path: string, candidates: CooperativeParents): string | undefined {
  let current = rootCursor(namespace);
  let pending = path.split("/");
  let offset = 0;
  let expansions = 0;
  while (offset < pending.length) {
    const part = pending[offset++]!;
    if (!part || part === ".") continue;
    if (part === "..") { current = stepUpCursor(namespace, current.guest); continue; }
    const prefix = current.guest.slice(1);
    if (matchEndpoint(candidates, current.inoKey, prefix, part)) return undefined;
    const nextGuest = current.guest === "/" ? `/${part}` : `${current.guest}/${part}`;
    const found = current.synthetic ? { kind: "missing" as const } : namespace.kind(nextGuest);
    if (found.kind === "link") {
      if (++expansions > MAX_LINKS) return undefined;
      if (found.target.startsWith("/")) current = rootCursor(namespace);
      pending = found.target.split("/").concat(pending.slice(offset));
      offset = 0;
      continue;
    }
    if (found.kind === "directory") {
      current = { guest: nextGuest, synthetic: false, inoKey: dirInoKey(namespace, nextGuest) };
      continue;
    }
    if (found.kind === "missing" && hasRemainingSegment(pending, offset) && VIRTUAL_DIRS.has(nextGuest.slice(1))) {
      current = { guest: nextGuest, synthetic: true };
      continue;
    }
    return undefined;
  }
  return current.synthetic ? undefined : current.inoKey;
}

function discoverParents(namespace: GuestNamespace, candidates: CooperativeParents): CooperativeParents {
  return {
    dev: discoverReservedDir(namespace, "dev", candidates),
    devFd: discoverReservedDir(namespace, "dev/fd", candidates),
    procFd: discoverReservedDir(namespace, "proc/self/fd", candidates),
  };
}

function classifyReservedParents(namespace: GuestNamespace): { confirmed: CooperativeParents; ambiguous?: CooperativeParents } {
  let possible = discoverParents(namespace, {});
  for (;;) {
    const confirmed = discoverParents(namespace, possible);
    if (sameParents(confirmed, possible)) return { confirmed };
    const remaining = discoverParents(namespace, confirmed);
    if (sameParents(remaining, possible)) return { confirmed, ambiguous: possible };
    possible = remaining;
  }
}

function finishInode(
  namespace: GuestNamespace,
  guestPath: string,
  trailingSlash: boolean,
  expectedAlias: number | null,
): CooperativeResolution | number {
  if (expectedAlias !== null) return NOTCAPABLE;
  const found = namespace.mount(guestPath);
  if (!found) return NOENT;
  const relative = found.rest || ".";
  return { kind: "inode", resolved: { mount: found.mount, relative, guest: guestPath }, trailingSlash };
}

function confirmEndpoint(
  endpoint: CooperativeEndpoint,
  hasMore: boolean,
  trailing: boolean,
  expandedLink: boolean,
  direct: number | undefined,
  expectedAlias: number | null,
): CooperativeResolution | number {
  if (hasMore || trailing) return NOTDIR;
  if (endpoint.kind === "alias") {
    if (!Number.isSafeInteger(endpoint.logical) || endpoint.logical > 0xffff_ffff) return NOENT;
    if (expandedLink || endpoint.logical !== direct || endpoint.logical !== expectedAlias) return NOTCAPABLE;
    return endpoint;
  }
  return expectedAlias !== null ? NOTCAPABLE : endpoint;
}

function resolveCooperativePath(
  namespace: GuestNamespace,
  path: string,
  follow: boolean,
  expectedAlias: number | null,
): CooperativeResolution | number {
  if (!path) return NOENT;
  const direct = directLogicalAlias(path);
  const { confirmed, ambiguous } = classifyReservedParents(namespace);
  let current = rootCursor(namespace);
  let pending = path.split("/");
  let offset = 0;
  let expansions = 0;
  let expandedLink = false;
  while (offset < pending.length) {
    const part = pending[offset++]!;
    if (!part) continue;
    if (!current.synthetic) {
      const searchError = canSearchGuestDir(namespace, current.guest);
      if (searchError !== 0) return searchError;
    }
    if (part === ".") continue;
    if (part === "..") { current = stepUpCursor(namespace, current.guest); continue; }
    const prefix = current.guest.slice(1);
    const hasMore = hasRemainingSegment(pending, offset);
    const trailing = pending[pending.length - 1] === "";
    const endpoint = matchEndpoint(confirmed, current.inoKey, prefix, part);
    if (endpoint) return confirmEndpoint(endpoint, hasMore, trailing, expandedLink, direct, expectedAlias);
    if (ambiguous && matchEndpoint(ambiguous, current.inoKey, prefix, part)) return NOTCAPABLE;
    const nextGuest = current.guest === "/" ? `/${part}` : `${current.guest}/${part}`;
    const found = current.synthetic ? { kind: "missing" as const } : namespace.kind(nextGuest);
    if (found.kind === "link") {
      if (!hasMore && !follow) return trailing ? NOTDIR : finishInode(namespace, nextGuest, false, expectedAlias);
      if (++expansions > MAX_LINKS) return LOOP;
      expandedLink = true;
      if (found.target.startsWith("/")) current = rootCursor(namespace);
      pending = found.target.split("/").concat(pending.slice(offset));
      offset = 0;
      continue;
    }
    if (found.kind === "directory") {
      current = { guest: nextGuest, synthetic: false, inoKey: dirInoKey(namespace, nextGuest) };
      continue;
    }
    if (found.kind === "other") return hasMore || trailing ? NOTDIR : finishInode(namespace, nextGuest, false, expectedAlias);
    if (hasMore && VIRTUAL_DIRS.has(nextGuest.slice(1))) { current = { guest: nextGuest, synthetic: true }; continue; }
    if (hasMore || current.synthetic) return NOENT;
    return finishInode(namespace, nextGuest, trailing, expectedAlias);
  }
  if (expectedAlias !== null) return NOTCAPABLE;
  if (current.synthetic) return NOENT;
  return finishInode(namespace, current.guest, pending[pending.length - 1] === "", null);
}

function hostFileIdentity(host: string | undefined): { dev: bigint; ino: bigint; filetype: number } | undefined {
  if (host === undefined) return undefined;
  let stat;
  try { stat = lstatSync(bytesOf(host), { bigint: true, throwIfNoEntry: false }); } catch { return undefined; }
  if (!stat) return undefined;
  let filetype = 0;
  if (stat.isDirectory()) filetype = 3;
  else if (stat.isFile()) filetype = 4;
  return { dev: stat.dev, ino: stat.ino, filetype };
}

function recordCooperativeFile(
  files: Map<number, NodeOpenedFile>,
  nodeFd: number,
  host: string | undefined,
  identity: { dev: bigint; ino: bigint; filetype: number } | undefined,
  rightsBase: bigint,
  fdflags: number,
): void {
  if (!identity || identity.filetype !== 4 || host === undefined) return;
  const readable = (rightsBase & FD_READ) !== 0n;
  const writable = (rightsBase & FD_WRITE) !== 0n;
  const resizable = (rightsBase & FD_FILESTAT_SET_SIZE) !== 0n;
  const maskedFlags = fdflags & 0b11111;
  files.set(nodeFd, {
    host: bytesOf(host),
    dev: identity.dev,
    ino: identity.ino,
    readable,
    writable,
    resizable,
    append: writable && (maskedFlags & FD_APPEND) !== 0,
    fdflags: maskedFlags,
  });
}

function openWithInternalStatRight(
  rawOpen: Call,
  mountFd: number,
  dirflags: number,
  pathPtr: number,
  pathLen: number,
  oflags: number,
  rightsBase: bigint,
  rightsInheriting: bigint,
  fdflags: number,
  outAt: number,
): number {
  const maskedBase = rightsBase & UVWASI_INHERITING_RIGHTS;
  const maskedInheriting = rightsInheriting & UVWASI_INHERITING_RIGHTS;
  const withStat = (maskedBase | FD_FILESTAT_GET) & UVWASI_INHERITING_RIGHTS;
  const errno = rawOpen(mountFd, dirflags, pathPtr, pathLen, oflags, withStat, maskedInheriting, fdflags, outAt);
  if (errno !== NOTCAPABLE || withStat === maskedBase) return errno;
  return rawOpen(mountFd, dirflags, pathPtr, pathLen, oflags, maskedBase, maskedInheriting, fdflags, outAt);
}

function openResolvedInode(
  namespace: GuestNamespace,
  guest: Memory,
  paths: Map<number, string>,
  files: Map<number, NodeOpenedFile>,
  rawOpen: Call | undefined,
  rawFilestat: Call | undefined,
  resolved: Resolved,
  trailingSlash: boolean,
  dirflags: number,
  oflags: number,
  rightsBase: bigint,
  rightsInheriting: bigint,
  fdflags: number,
): OpenedNodeDescriptor | number {
  if (!rawOpen) return BADF;
  const exclusive = (oflags & (O_CREAT | O_EXCL)) === (O_CREAT | O_EXCL);
  const follow = !exclusive && ((dirflags & 1) !== 0 || trailingSlash);
  if (!follow) {
    const refused = namespace.refuseFinal(resolved.guest, exclusive);
    if (refused !== 0) return refused;
  }
  const existing = namespace.kind(resolved.guest);
  if (existing.kind === "missing") {
    if ((oflags & O_CREAT) === 0 || trailingSlash) return NOENT;
    if ((oflags & O_DIRECTORY) !== 0) return INVAL;
  }
  const relPath = trailingSlash && resolved.relative !== "." ? `${resolved.relative}/` : resolved.relative;
  const relLen = relPath.length;
  const effectiveDirflags = follow ? (dirflags | 1) : (dirflags & ~1);
  const host = namespace.host(resolved.guest);
  const result = guest.scratch<OpenedNodeDescriptor | number>(4, [], outAt => {
    const errno = guest.borrow([relPath], [[outAt, 4]], ptrs =>
      openWithInternalStatRight(
        rawOpen,
        resolved.mount.fd,
        effectiveDirflags,
        ptrs[0]!,
        relLen,
        oflags,
        rightsBase,
        rightsInheriting,
        fdflags,
        outAt,
      ),
    );
    if (errno !== 0) return errno;
    const nodeFd = new DataView(guest.bytes().buffer, outAt, 4).getUint32(0, true);
    const rawIdentity = fileIdentity(guest, rawFilestat, nodeFd, [[outAt, 4]]);
    const isDirectory = rawIdentity
      ? rawIdentity.filetype === 3
      : (hostFileIdentity(host)?.filetype === 3 || (oflags & O_DIRECTORY) !== 0);
    paths.set(nodeFd, resolved.guest);
    files.delete(nodeFd);
    if (!isDirectory) recordCooperativeFile(files, nodeFd, host, rawIdentity, rightsBase, fdflags);
    return { nodeFd, isDirectory };
  });
  return result ?? FAULT;
}
