import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WASI } from "node:wasi";
import { createWorkerProcessTransport } from "waffle/adapter/host";
import { createNodeProcess, type NodeWasiImports } from "../../scripts/node-process.ts";
import { compileSections, section, utf8Name } from "../../src/nested/binary.ts";

// Original minimal guest linking the exact runtime_fs imports a Bun guest declares, re-exported
// so the checks call them through a real instance:
// (module
//   (import "runtime_fs" "watch_open" (func $open (param i32 i32 i32) (result i32)))
//   (import "runtime_fs" "watch_read" (func $read (param i32 i32 i32 i32) (result i32)))
//   (import "runtime_fs" "watch_close" (func $close (param i32) (result i32)))
//   (memory (export "memory") 1)
//   (func (export "_start"))
//   (func (export "open") (param i32 i32 i32) (result i32) local.get 0 local.get 1 local.get 2 call $open)
//   (func (export "read") (param i32 i32 i32 i32) (result i32) local.get 0 local.get 1 local.get 2 local.get 3 call $read)
//   (func (export "close") (param i32) (result i32) local.get 0 call $close))
const guest = new WebAssembly.Module(new Uint8Array([
  0,97,115,109,1,0,0,0,1,24,4,96,3,127,127,127,1,127,96,4,127,127,127,127,1,127,96,1,127,1,127,96,0,0,2,74,3,10,114,117,110,
  116,105,109,101,95,102,115,10,119,97,116,99,104,95,111,112,101,110,0,0,10,114,117,110,116,105,109,101,95,102,115,10,119,97,
  116,99,104,95,114,101,97,100,0,1,10,114,117,110,116,105,109,101,95,102,115,11,119,97,116,99,104,95,99,108,111,115,101,0,2,
  3,5,4,3,0,1,2,5,3,1,0,1,7,41,5,6,109,101,109,111,114,121,2,0,6,95,115,116,97,114,116,0,3,4,111,112,101,110,0,4,4,114,101,
  97,100,0,5,5,99,108,111,115,101,0,6,10,35,4,2,0,11,10,0,32,0,32,1,32,2,16,0,11,12,0,32,0,32,1,32,2,32,3,16,1,11,6,0,32,0,
  16,2,11,
]));
interface WatchExports {
  memory: WebAssembly.Memory;
  open(fd: number, flags: number, out: number): number;
  read(id: number, buf: number, len: number, out: number): number;
  close(id: number): number;
}
const EAGAIN = 6, EBADF = 8, EFAULT = 21, EINVAL = 28, ENOTSUP = 58, PAGE = 65536, UNTOUCHED = 0xdeadbeef;
const scratch = mkdtempSync(join(process.argv[2] ?? tmpdir(), "bun-wasm-node-runtime-fs-"));
const owned: ReturnType<typeof createNodeProcess>[] = [];
function host(preopens?: Record<string, string>) {
  const created = createNodeProcess({ transport: createWorkerProcessTransport(), preopenCount: 1, preopens,
    postMessage() {}, finish(code): never { throw new Error(`unexpected exit ${code}`); } });
  owned.push(created);
  const wasi = new WASI({ version: "preview1", preopens: { "/": scratch }, env: {}, args: [], returnOnExit: true });
  return { created, wasi, imports: wasi.getImportObject() as NodeWasiImports };
}
try {
  writeFileSync(join(scratch, "file.txt"), "watched");

  const { created, wasi, imports } = host();
  let instance: WebAssembly.Instance | undefined;
  const { proc } = created.install(imports, () => instance!);
  instance = new WebAssembly.Instance(guest, imports);
  assert.deepEqual(Object.keys(imports.runtime_fs!).toSorted(), [
    "fd_reopen_alias",
    "path_open_cooperative",
    "path_permissions_get",
    "path_probe",
    "path_realpath",
    "watch_close",
    "watch_next",
    "watch_open",
    "watch_read",
    "watch_ready",
  ]);
  const permissions = imports.runtime_fs!.path_permissions_get;
  if (typeof permissions !== "function") throw new Error("missing path_permissions_get import");
  assert.equal(permissions(-1, -1, -1, -1, -1), ENOTSUP);
  wasi.start(instance as Parameters<typeof wasi.start>[0]);
  const readiness = compileSections(
    section(1, [1, 0x60, 0, 1, 0x7f]),
    section(2, [1].concat(utf8Name("runtime_fs"), utf8Name("watch_ready"), [0, 0])),
    section(7, [1].concat(utf8Name("ready"), [0, 0])),
  );
  const ready = new WebAssembly.Instance(readiness, imports).exports.ready;
  assert.equal(typeof ready, "function");
  if (typeof ready !== "function") throw new Error("missing readiness export");
  assert.equal(ready(), 0);
  const guestFs = instance.exports as unknown as WatchExports;
  const view = () => new DataView(guestFs.memory.buffer);
  const name = new TextEncoder().encode("file.txt");
  new Uint8Array(guestFs.memory.buffer).set(name, 256);
  const pathOpen = imports.wasi_snapshot_preview1.path_open! as (...args: (number | bigint)[]) => number;
  assert.equal(pathOpen(3, 0, 256, name.length, 0, 2n, 0n, 0, 128), 0);
  const file = view().getUint32(128, true);
  assert.equal(proc.pipe!(0), 0);
  const pipe = view().getUint32(0, true);

  // Waffle's Wasi over a filesystem without `watches`: validated descriptors report ENOTSUP and
  // write no id; ids never exist, so read and close are EBADF.
  const open = (fd: number, flags: number, out = 64) => {
    view().setUint32(64, UNTOUCHED, true);
    const errno = guestFs.open(fd, flags, out);
    assert.equal(view().getUint32(64, true), UNTOUCHED, "watch_open writes no id when it fails");
    return errno;
  };
  assert.deepEqual([open(3, 0), open(3, 1), open(file, 0)], [ENOTSUP, ENOTSUP, ENOTSUP]);
  assert.deepEqual([open(3, 2), open(pipe, 0), open(99, 0), open(3, 0, PAGE - 2)], [EINVAL, EINVAL, EBADF, EFAULT]);
  assert.deepEqual([guestFs.read(1, 512, 64, 128), guestFs.read(1, PAGE - 8, 64, 128), guestFs.read(1, 512, 64, PAGE - 2), guestFs.read(1, 512, 64, 520)], [EBADF, EFAULT, EFAULT, EINVAL]);
  assert.equal(guestFs.close(1), EBADF);
  // watch_next validates its spans, then reports nothing ready with out_id 0.
  const next = imports.runtime_fs!.watch_next as (outId: number, buf: number, len: number, out: number) => number;
  view().setUint32(64, UNTOUCHED, true);
  assert.equal(next(64, 512, 64, 128), EAGAIN);
  assert.equal(view().getUint32(64, true), 0, "watch_next clears out_id when nothing is ready");
  assert.deepEqual([next(PAGE - 2, 512, 64, 128), next(64, PAGE - 8, 64, 128), next(64, 512, 64, 64), next(520, 512, 64, 128)],
    [EFAULT, EFAULT, EINVAL, EINVAL]);

  // path_realpath (Waffle docs/host-abi.md): without a guest namespace a valid descriptor is
  // ENOTSUP; pointers, overlapping outputs and descriptors are checked first.
  const realpath = imports.runtime_fs!.path_realpath as (...args: number[]) => number;
  new Uint8Array(guestFs.memory.buffer).set(name, 256);
  assert.deepEqual([realpath(3, 256, name.length, 512, 64, 128), realpath(99, 256, name.length, 512, 64, 128),
    realpath(3, PAGE - 2, 8, 512, 64, 128), realpath(3, 256, name.length, 512, 64, 512)], [ENOTSUP, EBADF, EFAULT, EINVAL]);
  // The pathname is bytes, which need not be UTF-8; only a NUL is malformed.
  new Uint8Array(guestFs.memory.buffer).set([0xff], 256);
  assert.equal(realpath(3, 256, 1, 512, 64, 128), ENOTSUP);
  new Uint8Array(guestFs.memory.buffer).set([0x61, 0], 256);
  assert.equal(realpath(3, 256, 2, 512, 64, 128), EINVAL);

  // With the guest namespace it answers in one call: links followed, the guest path back.
  mkdirSync(join(scratch, "real/dir"), { recursive: true });
  writeFileSync(join(scratch, "real/dir/file.txt"), "x");
  symlinkSync("real/dir", join(scratch, "link"));
  const named = host({ "/": scratch });
  let namedInstance: WebAssembly.Instance | undefined;
  named.created.install(named.imports, () => namedInstance!);
  namedInstance = new WebAssembly.Instance(guest, named.imports);
  named.wasi.start(namedInstance as Parameters<typeof wasi.start>[0]);
  const namedMemory = (namedInstance.exports as unknown as WatchExports).memory;
  const resolveReal = (path: string, capacity = 64) => {
    const input = new TextEncoder().encode(path);
    new Uint8Array(namedMemory.buffer).set(input, 256);
    const errno = (named.imports.runtime_fs!.path_realpath as (...args: number[]) => number)(3, 256, input.length, 512, capacity, 128);
    const used = new DataView(namedMemory.buffer).getUint32(128, true);
    return [errno, new TextDecoder().decode(new Uint8Array(namedMemory.buffer, 512, errno === 0 ? used : 0)), used];
  };
  assert.deepEqual(resolveReal("link/file.txt"), [0, "/real/dir/file.txt", 18]);
  assert.deepEqual(resolveReal("link/file.txt", 4), [42, "", 18]);
  symlinkSync("real/dir/file.txt/", join(scratch, "slashed"));
  assert.deepEqual([resolveReal("link/missing")[0], resolveReal("real/dir/file.txt/")[0], resolveReal("/real")[0]], [44, 54, 63]);
  assert.deepEqual([resolveReal("real/dir/file.txt/.")[0], resolveReal("slashed")[0], resolveReal("link/.")[1]], [54, 54, "/real/dir"]);
  // Names and link targets are bytes: raw 0xff and literal U+FFFD name different files, a link
  // to one resolves to its exact bytes, and a dangling one is ENOENT, as Linux answers.
  const rawName = Buffer.concat([Buffer.from("raw"), Buffer.of(0xff), Buffer.from(".cjs")]);
  writeFileSync(Buffer.concat([Buffer.from(scratch + "/"), rawName]), "raw");
  writeFileSync(join(scratch, "raw\uFFFD.cjs"), "replacement");
  symlinkSync(rawName, join(scratch, "rawlink"));
  symlinkSync(Buffer.of(0xff), join(scratch, "gone"));
  const resolveBytes = (path: Uint8Array) => {
    new Uint8Array(namedMemory.buffer).set(path, 256);
    const errno = (named.imports.runtime_fs!.path_realpath as (...args: number[]) => number)(3, 256, path.length, 512, 64, 128);
    const used = new DataView(namedMemory.buffer).getUint32(128, true);
    return errno || Buffer.from(namedMemory.buffer, 512, used).toString("hex");
  };
  const hex = (path: Uint8Array) => Buffer.from(path).toString("hex");
  assert.deepEqual([resolveBytes(Buffer.from("rawlink")), resolveBytes(rawName), resolveBytes(Buffer.from("raw\uFFFD.cjs")), resolveBytes(Buffer.from("gone"))],
    [hex(Buffer.concat([Buffer.from("/"), rawName])), hex(Buffer.concat([Buffer.from("/"), rawName])), hex(Buffer.from("/raw\uFFFD.cjs")), 44]);

  // path_probe (Waffle docs/host-abi.md): checks a NUL-terminated candidate list in order.
  const probe = (paths: string[], kind: number, fd = 3) => {
    const input = new TextEncoder().encode(paths.map(path => path + "\0").join(""));
    new Uint8Array(namedMemory.buffer).set(input, 256);
    new DataView(namedMemory.buffer).setUint32(128, UNTOUCHED, true);
    const errno = (named.imports.runtime_fs!.path_probe as (...args: number[]) => number)(fd, 256, input.length, kind, 128);
    return [errno, new DataView(namedMemory.buffer).getUint32(128, true)];
  };
  assert.deepEqual(probe(["missing", "link/file.txt", "real/dir"], 1), [0, 1]);
  assert.deepEqual(probe(["real/dir/file.txt", "link"], 2), [0, 1]);
  assert.deepEqual(probe(["missing", "real/dir/file.txt/"], 1), [0, 0xffffffff]);
  assert.deepEqual(probe(["real/dir"], 2, 99), [EBADF, UNTOUCHED]);
  // Leading U+FEFF (UTF-8 BOM) is part of the filename, never stripped.
  writeFileSync(join(scratch, "module.js"), "x");
  assert.deepEqual(probe(["\uFEFFmodule.js"], 1), [0, 0xffffffff]);
  writeFileSync(join(scratch, "\uFEFFmodule.js"), "x");
  assert.deepEqual(probe(["\uFEFFmodule.js"], 1), [0, 0]);
  // More than 64 pathnames is rejected with EINVAL.
  assert.deepEqual(probe(Array.from({ length: 65 }, () => "missing"), 1), [EINVAL, UNTOUCHED]);

  // path_permissions_get (Waffle v4): flag bit 0 follows a final symlink; flag 0 inspects the link itself.
  const perms = (path: string, flags: number, fd = 3) => {
    const input = new TextEncoder().encode(path);
    new Uint8Array(namedMemory.buffer).set(input, 256);
    const errno = (named.imports.runtime_fs!.path_permissions_get as (...args: number[]) => number)(fd, 256, input.length, flags, 128);
    const v = new DataView(namedMemory.buffer);
    return [errno, v.getUint32(128, true), v.getUint32(132, true), v.getUint32(136, true), v.getUint32(140, true)];
  };
  assert.equal(perms("link", 0)[0], 0);
  assert.equal(perms("link", 0)[4], 0, "nofollow symlink reports accessSupported=0");
  assert.equal(perms("link/.", 0)[0], 0);
  assert.equal(perms("link/.", 0)[4], 7, "terminal /. follows symlink to directory");
  assert.equal(perms("real/dir/file.txt/.", 0)[0], 54, "terminal /. on regular file returns ENOTDIR");
  assert.equal(perms("link", 1)[0], 0);
  assert.equal(perms("link", 1)[4], 7, "followed directory symlink reports directory accessSupported=7");
  assert.equal(perms("link", 2)[0], ENOTSUP);

  // path_open_cooperative & fd_reopen_alias (Waffle v4): ordinary files, /dev/null, direct aliases, and rejections.
  const coop = named.imports.runtime_fs!.path_open_cooperative as (
    fd: number, dirflags: number, ptr: number, len: number, oflags: number,
    base: bigint, inheriting: bigint, fdflags: number, expected: bigint, out: number,
  ) => number;
  const reopen = named.imports.runtime_fs!.fd_reopen_alias as (
    fd: number, oflags: number, fdflags: number, base: bigint, out: number,
  ) => number;
  const openCoop = (path: string, expected: bigint, opts?: { fd?: number; dirflags?: number; oflags?: number; base?: bigint; fdflags?: number }) => {
    const input = new TextEncoder().encode(path);
    new Uint8Array(namedMemory.buffer).set(input, 256);
    const errno = coop(opts?.fd ?? 3, opts?.dirflags ?? 1, 256, input.length, opts?.oflags ?? 0, opts?.base ?? 0x3fff_ffffn, 0n, opts?.fdflags ?? 0, expected, 128);
    const v = new DataView(namedMemory.buffer);
    return [errno, v.getUint32(128, true), v.getUint32(132, true)];
  };
  const [fileErrno, fileKind, openedFileFd] = openCoop("real/dir/file.txt", -1n);
  assert.equal(fileErrno, 0);
  assert.equal(fileKind, 0);
  // Seek source file forward, reopen alias, and verify independent offset starting at 0.
  const namedWasi = named.imports.wasi_snapshot_preview1 as Record<string, (...args: (number | bigint)[]) => number>;
  assert.equal(namedWasi.fd_seek!(openedFileFd!, 1n, 0, 144), 0);
  assert.equal(reopen(openedFileFd!, 0, 0, 0x3fff_ffffn, 152), 0);
  const reopenedFileFd = new DataView(namedMemory.buffer).getUint32(152, true);
  assert.equal(namedWasi.fd_tell!(reopenedFileFd, 160), 0);
  assert.equal(new DataView(namedMemory.buffer).getBigUint64(160, true), 0n);
  assert.equal(namedWasi.fd_tell!(openedFileFd!, 160), 0);
  assert.equal(new DataView(namedMemory.buffer).getBigUint64(160, true), 1n);
  assert.equal(reopen(openedFileFd!, 1, 0, 2n, 152), EINVAL);
  assert.equal(reopen(openedFileFd!, 2, 0, 2n, 152), 54);
  assert.equal(reopen(3, 8, 0, 2n, 152), 31);
  // /dev/null virtual device: writes discard, reads return 0, seek returns ESPIPE, reopen intersects rights.
  const [nullErrno, nullKind, nullFd] = openCoop("/dev/null", -1n, { base: 0x820004an });
  assert.deepEqual([nullErrno, nullKind], [0, 0]);
  const nv = new DataView(namedMemory.buffer);
  new Uint8Array(namedMemory.buffer).set(new TextEncoder().encode("drop"), 320);
  nv.setUint32(300, 320, true);
  nv.setUint32(304, 4, true);
  assert.equal(namedWasi.fd_write!(nullFd!, 300, 1, 312), 0);
  assert.equal(nv.getUint32(312, true), 4);
  assert.equal(namedWasi.fd_read!(nullFd!, 300, 1, 312), 0);
  assert.equal(nv.getUint32(312, true), 0);
  assert.equal(namedWasi.fd_seek!(nullFd!, 0n, 1, 312), 70);
  assert.equal(reopen(nullFd!, 0, 0, 2n, 152), 0);
  assert.equal(openCoop("/dev/null", -1n, { oflags: 5 })[0], 20);
  assert.equal(openCoop("/dev/null", -1n, { oflags: 2 })[0], 54);
  // Direct aliases succeed only when matching expectedAlias and not reached indirectly.
  assert.deepEqual(openCoop("/dev/stdin", 0n), [0, 1, 0]);
  assert.deepEqual(openCoop("/dev/fd/1", 1n), [0, 1, 1]);
  assert.deepEqual(openCoop("/proc/self/fd/2", 2n), [0, 1, 2]);
  assert.equal(openCoop("/dev/stdin", 1n)[0], 76);
  assert.equal(openCoop("/dev/stdin", -1n)[0], 76);
  assert.equal(openCoop("real/../dev/stdin", 0n)[0], 76);
  symlinkSync("/dev/stdin", join(scratch, "stdin-link"));
  assert.equal(openCoop("stdin-link", 0n)[0], 76);
  assert.equal(openCoop("stdin-link", -1n)[0], 76);
  assert.equal(openCoop("/dev/fd/9999999999999", -1n)[0], 44);
  assert.equal(openCoop("/dev/stdin/", 0n)[0], 54);
  assert.equal(openCoop("/dev/stdin", 0n, { oflags: 1 })[0], EINVAL);
  assert.equal(openCoop("real/dir/file.txt", -1n, { fdflags: 16 })[0], ENOTSUP);
  assert.equal(openCoop("real/dir/file.txt", -1n, { fdflags: 32 })[0], EINVAL);

  // Cooperative open without FD_FILESTAT_GET still classifies directories and adopts regular files.
  const [noStatDirErr, , noStatDirFd] = openCoop("real/dir", -1n, { base: 1n << 18n });
  assert.equal(noStatDirErr, 0);
  assert.equal(perms("file.txt", 0, noStatDirFd!)[0], 0, "directory opened without O_DIRECTORY or FD_FILESTAT_GET stays a directory");
  assert.equal(namedWasi.fd_filestat_get!(noStatDirFd!, 352), 76, "internal stat right never leaks to guest");
  const [noStatFileErr, , noStatFileFd] = openCoop("real/dir/file.txt", -1n, { base: (1n << 1n) | (1n << 2n) | (1n << 5n) });
  assert.equal(noStatFileErr, 0);
  assert.equal(namedWasi.fd_seek!(noStatFileFd!, 1n, 0, 144), 0);
  assert.equal(reopen(noStatFileFd!, 0, 0, (1n << 1n) | (1n << 5n), 152), 0);
  const noStatReopened = new DataView(namedMemory.buffer).getUint32(152, true);
  assert.equal(namedWasi.fd_tell!(noStatReopened, 160), 0);
  assert.equal(new DataView(namedMemory.buffer).getBigUint64(160, true), 0n, "reopened file starts at independent offset 0");

  // Reopened directory aliases enforce restricted rights without mutating the source descriptor.
  assert.equal(reopen(3, 2, 0, 1n << 18n, 152), 0);
  const restrictedDir = new DataView(namedMemory.buffer).getUint32(152, true);
  assert.equal(namedWasi.fd_readdir!(restrictedDir, 512, 64, 0n, 160), 76);
  const relFile = new TextEncoder().encode("real/dir/file.txt");
  new Uint8Array(namedMemory.buffer).set(relFile, 256);
  assert.equal(namedWasi.path_open!(restrictedDir, 1, 256, relFile.length, 0, 2n, 0n, 0, 160), 76);
  assert.equal(namedWasi.fd_fdstat_get!(restrictedDir, 352), 0);
  assert.equal(new DataView(namedMemory.buffer).getBigUint64(360, true), 1n << 18n);
  assert.equal(new DataView(namedMemory.buffer).getBigUint64(368, true), 0n);
  assert.equal(namedWasi.fd_fdstat_set_rights!(restrictedDir, 0n, 0n), 0);
  assert.equal(perms("real/dir/file.txt", 0, restrictedDir)[0], 76);
  assert.equal(perms("real/dir/file.txt", 0, 3)[0], 0, "reducing alias rights leaves source directory intact");

  // Mixed poll_oneoff with /dev/null, an invalid fd, an expired absolute monotonic clock, and a native directory fd.
  assert.equal(namedWasi.clock_time_get!(1, 0n, 1936), 0);
  const expiredMono = nv.getBigUint64(1936, true) - 1_000_000n;
  const pollIn = 1024, pollOut = 1536, pollCountOut = 1920;
  new Uint8Array(namedMemory.buffer, pollIn, 192).fill(0);
  nv.setBigUint64(pollIn, 11n, true);
  nv.setUint8(pollIn + 8, 1);
  nv.setUint32(pollIn + 16, nullFd!, true);
  nv.setBigUint64(pollIn + 48, 22n, true);
  nv.setUint8(pollIn + 56, 1);
  nv.setUint32(pollIn + 64, 99, true);
  nv.setBigUint64(pollIn + 96, 33n, true);
  nv.setUint8(pollIn + 104, 0);
  nv.setUint32(pollIn + 112, 1, true);
  nv.setBigUint64(pollIn + 120, expiredMono, true);
  nv.setUint16(pollIn + 136, 1, true);
  nv.setBigUint64(pollIn + 144, 44n, true);
  nv.setUint8(pollIn + 152, 1);
  nv.setUint32(pollIn + 160, 3, true);
  assert.equal(namedWasi.poll_oneoff!(pollIn, pollOut, 4, pollCountOut), 0);
  assert.equal(nv.getUint32(pollCountOut, true), 4);
  assert.deepEqual([nv.getBigUint64(pollOut, true), nv.getUint16(pollOut + 8, true)], [11n, 0]);
  assert.deepEqual([nv.getBigUint64(pollOut + 32, true), nv.getUint16(pollOut + 40, true)], [22n, EBADF]);
  assert.deepEqual([nv.getBigUint64(pollOut + 64, true), nv.getUint16(pollOut + 72, true)], [33n, 0]);
  assert.deepEqual([nv.getBigUint64(pollOut + 96, true), nv.getUint16(pollOut + 104, true)], [44n, 0]);

  // Ordinary preview1 path_open of a directory without O_DIRECTORY stays a directory for child path_open and path_realpath.
  const dirName = new TextEncoder().encode("real/dir");
  new Uint8Array(namedMemory.buffer).set(dirName, 256);
  const dirRights = (1n << 13n) | (1n << 18n) | (1n << 21n);
  const fullChildRights = (1n << 0n) | (1n << 1n) | (1n << 2n) | (1n << 6n) | (1n << 21n);
  assert.equal(namedWasi.path_open!(3, 1, 256, dirName.length, 0, dirRights, fullChildRights, 0, 160), 0);
  const dirNoOdir = nv.getUint32(160, true);
  const childName = new TextEncoder().encode("file.txt");
  new Uint8Array(namedMemory.buffer).set(childName, 256);
  assert.equal(
    (named.imports.runtime_fs!.path_realpath as (...args: number[]) => number)(dirNoOdir, 256, childName.length, 512, 64, 128),
    0,
  );
  // Narrow a shared directory binding's inheriting rights to drop FD_SEEK (uvwasi's shared fd still has FD_SEEK).
  const dupDir = named.created.descriptors.dup(dirNoOdir);
  assert.equal(namedWasi.fd_fdstat_set_rights!(dupDir, dirRights, fullChildRights & ~(1n << 2n)), 0);
  assert.equal(namedWasi.path_open!(dupDir, 1, 256, childName.length, 0, 1n << 6n, 0n, 0, 164), 76);
  assert.equal(namedWasi.path_open!(dupDir, 1, 256, childName.length, 0, 1n << 0n, 0n, 0, 164), 76);
  assert.equal(namedWasi.path_open!(dupDir, 1, 256, childName.length, 0, 1n << 6n, 0n, 1, 164), 0);
  assert.equal(namedWasi.path_open!(dirNoOdir, 1, 256, childName.length, 0, 1n << 6n, 0n, 0, 164), 0);

  // Resize-only cooperative open (FD_FILESTAT_SET_SIZE without FD_WRITE) resizes and still rejects fd_write.
  writeFileSync(join(scratch, "resize.txt"), "hello");
  const [resizeErr, , resizeFd] = openCoop("resize.txt", -1n, { base: 1n << 22n });
  assert.equal(resizeErr, 0);
  assert.equal(namedWasi.fd_filestat_set_size!(resizeFd!, 2n), 0);
  assert.equal(namedWasi.fd_write!(resizeFd!, 300, 1, 312), 76);

  // A guest that fails before wasi.start() still releases its process host; the unstarted Node
  // WASI keeps its preopen, so release must not surface ERR_WASI_NOT_STARTED.
  const unstarted = host();
  unstarted.created.install(unstarted.imports, () => { throw new Error("never instantiated"); });
  owned.splice(owned.indexOf(unstarted.created), 1);
  unstarted.created.dispose();
  console.log("Node runtime_fs links, answers Waffle's unwatchable-filesystem errnos and releases unstarted hosts");
} catch (error) {
  // Report the check that failed even when releasing its hosts fails too.
  console.error(error);
  process.exitCode = 1;
} finally {
  try { for (const each of owned.toReversed()) each.dispose(); }
  finally { rmSync(scratch, { recursive: true, force: true }); }
}
