import { storageReportPath } from "../sandbox/tests/storage-browser";
import { describe, expect, test } from "bun:test";
import { createTestKernelFilesystem } from "../tests/helpers/kernel-filesystem";
import { templates } from "../sandbox/src/template-catalog";
import { templateFiles } from "../sandbox/template-files";
import { evictIdle, type EvictionDependencies } from "../sandbox/src/workspace-eviction";
import { Errno, VfsErrnoError } from "waffle";
import { childPath } from "../sandbox/src/workspace-catalog";
import { retryableLoad } from "../web/src/workspace-catalog";
import { evictionOrder, IDLE_INSTALLS_KEPT, isStorageFull, regenerableOutputs, StorageRecovery, workspaceName } from "../sandbox/src/workspace-policy";
import { restoreSource } from "../sandbox/src/workspace-restore";
import { APP, excludedRoots, parseSnapshot, PreservationRefused, readSource, retainedPath, RESTORE_MARKER, SEED_MARKER, SOURCE_LIMIT_BYTES, SOURCE_LIMIT_ENTRIES, type SourceMetadata, type SourceReader, type SourceSnapshot } from "../sandbox/src/workspace-source";

const encode = (text: string) => new TextEncoder().encode(text);
function metadata(path: string, kind: SourceMetadata["kind"] = "file", size = 0): SourceMetadata {
  return { path, kind, size, nlink: 1, mode: kind === "dir" ? 0o755 : 0o644, mtime: 1 };
}

function reader(entries: readonly SourceMetadata[], files: ReadonlyMap<string, Uint8Array> = new Map()) {
  const reads: string[] = [];
  let closed = false;
  const source: SourceReader = {
    walk: () => ({ next: async () => ({ entries: entries.concat([metadata(SEED_MARKER, "dir")]), done: true }), close: async () => { closed = true; } }),
    readFile: async (path, options) => { options.signal.throwIfAborted(); reads.push(path); return files.get(path); },
  };
  return { source, reads, closed: () => closed };
}

describe("whole stored user tree", () => {
  test("every shipped template path overrides exclusions", async () => {
    for (const template of templates) {
      const files = await templateFiles(`${import.meta.dir}/../sandbox/${template.directory}`);
      const ignored = excludedRoots(regenerableOutputs(template.id), new Set(Object.keys(files)));
      for (const path of Object.keys(files)) expect(retainedPath(`${APP}/${path}`, ignored)).toBe(true);
    }
  });

  test("only exact regenerable roots are excluded", () => {
    const ignored = excludedRoots([".next"], new Set([".next/owned.txt"]));
    for (const path of [".env", ".config/settings.json", "src/.private/data", "build/notes", "dist/data", ".next/owned.txt", "node_modules-old/data", "src/node_modules/user.ts"]) expect(retainedPath(`${APP}/${path}`, ignored)).toBe(true);
    expect(retainedPath("/home/user/data.json", ignored)).toBe(true);
    expect(retainedPath(`${APP}/node_modules/pkg/index.js`, ignored)).toBe(false);
    expect(retainedPath("/home/user/.bun/install/cache/bun-wasm/pkg", ignored)).toBe(false);
    expect(retainedPath("/home/user/.bun/install/cache/user-data", ignored)).toBe(true);
  });

  test("binary bytes, empty directories, outside-app files and template deletions are explicit", async () => {
    const files = new Map([[`${APP}/.env`, encode("secret=local")], ["/data.bin", new Uint8Array([0, 255, 128])]]);
    const entries = [metadata("/", "dir"), metadata(`${APP}/empty`, "dir")].concat(Array.from(files, ([path, data]) => metadata(path, "file", data.length)));
    const fixture = reader(entries, files);
    const snapshot = await readSource(fixture.source, "vanilla", []);
    expect(parseSnapshot(structuredClone(snapshot))).toEqual(snapshot);
    expect(snapshot.entries.map(entry => entry.path)).not.toContain(`${APP}/deleted-template.ts`);
    expect(snapshot.bytes).toBe(15);
    expect(fixture.closed()).toBe(true);
  });

  test("all sizes are checked before any file read", async () => {
    const fixture = reader([metadata("/small", "file", 1), metadata("/huge", "file", SOURCE_LIMIT_BYTES + 1)]);
    await expect(readSource(fixture.source, "vanilla", [])).rejects.toBeInstanceOf(PreservationRefused);
    expect(fixture.reads).toEqual([]);
    expect(fixture.closed()).toBe(true);
  });

  test("entry count, unsupported metadata, failed reads and cancellation refuse the entire snapshot", async () => {
    const cases = [
      Array.from({ length: SOURCE_LIMIT_ENTRIES + 1 }, (_, i) => metadata(`/dir${i}`, "dir")),
      [metadata("/link", "symlink")], [metadata("/socket", "other")],
      [{ ...metadata("/hard"), nlink: 2 }], [{ ...metadata("/mode"), mode: 0o400 }],
      [metadata("/missing", "file", 4)], [metadata("/bad/../path")],
    ];
    for (const entries of cases) {
      const fixture = reader(entries);
      await expect(readSource(fixture.source, "vanilla", [])).rejects.toBeInstanceOf(PreservationRefused);
      expect(fixture.closed()).toBe(true);
    }
    const fixture = reader([]);
    await expect(readSource(fixture.source, "vanilla", [], AbortSignal.abort("cancelled"))).rejects.toBe("cancelled");
    expect(fixture.closed()).toBe(true);
  });

  test("a missing completed-seed marker refuses eviction", async () => {
    const source: SourceReader = { walk: () => ({ next: async () => ({ entries: [metadata("/", "dir")], done: true }), close: async () => {} }), readFile: async () => undefined };
    await expect(readSource(source, "vanilla", [])).rejects.toThrow("template initialization is incomplete");
  });

  test("the five-second read deadline cancels the cursor and retains the workspace", async () => {
    let closed = false;
    const source: SourceReader = {
      walk: (_, options) => ({
        next: () => new Promise((_, reject) => options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true })),
        close: async () => { closed = true; },
      }),
      readFile: async () => undefined,
    };
    const started = performance.now();
    await expect(readSource(source, "vanilla", [])).rejects.toHaveProperty("name", "TimeoutError");
    expect(performance.now() - started).toBeGreaterThanOrEqual(4900);
    expect(closed).toBe(true);
  }, 8000);
});

test("LRU only intersects actual stored names with the catalog", () => {
  expect(IDLE_INSTALLS_KEPT).toBe(1);
  expect(evictionOrder([{ template: "a", lastOpened: 10 }], [workspaceName("a"), workspaceName("b"), workspaceName("current"), workspaceName("unknown")], ["a", "b", "current"], "current")).toEqual(["b", "a"]);
});

function evictionFixture() {
  const events: string[] = [];
  const snapshots = new Map<string, SourceSnapshot>();
  const fixture = reader([metadata("/", "dir")]);
  const deps: EvictionDependencies = {
    stored: async () => ["old", "new", "active"].map(workspaceName),
    openIdle: async name => name === workspaceName("active") ? "busy" : { ...fixture.source, delete: async () => { events.push(`delete:${name}`); }, close: async () => { events.push(`close:${name}`); } },
    policy: async () => ({ outputs: [], templatePaths: new Set<string>() }),
    clearDownloadCache: async () => { events.push("clear-cache"); return true; },
    index: {
      records: async () => [{ template: "old", lastOpened: 1 }, { template: "new", lastOpened: 2 }],
      opened: async () => {}, reset: async () => {}, restored: async () => true,
      source: async template => snapshots.get(template),
      preserve: async snapshot => { snapshots.set(snapshot.template, snapshot); events.push(`preserve:${snapshot.template}`); },
    },
  };
  return { deps, events, snapshots };
}

test("one newest eligible idle install remains; active workspace is protected", async () => {
  const { deps, events } = evictionFixture();
  const report = await evictIdle(deps, ["old", "new", "active"], "current", 1);
  expect(report.evicted).toEqual(["old"]);
  expect(report.busy).toEqual(["active"]);
  expect(events.indexOf("preserve:old")).toBeLessThan(events.indexOf(`delete:${workspaceName("old")}`));
  expect(events).not.toContain(`delete:${workspaceName("new")}`);
});

test("preserve failure retries once after cache deletion and never deletes an unpreserved tree", async () => {
  const { deps, events } = evictionFixture();
  deps.index.preserve = async () => { events.push("preserve-failed"); throw new DOMException("full", "QuotaExceededError"); };
  const report = await evictIdle(deps, ["old", "new"], "current", 0);
  expect(report.kept).toHaveLength(2);
  expect(events.filter(event => event === "clear-cache")).toHaveLength(1);
  expect(events.filter(event => event.startsWith("delete:"))).toEqual([]);
  expect(events.filter(event => event.startsWith("close:"))).toHaveLength(2);
});

test("native deletion failure retains its backup and actual failure", async () => {
  const { deps, snapshots } = evictionFixture();
  const failure = new Error("blocked native deletion");
  const openIdle = deps.openIdle;
  const report = await evictIdle({ ...deps, openIdle: async (name, signal) => {
    const handle = await openIdle(name, signal);
    return typeof handle === "string" ? handle : { ...handle, delete: async () => { throw failure; } };
  } }, ["old"], "current", 0);
  expect(report.evicted).toEqual([]);
  expect(report.kept[0]?.error).toBe(failure);
  expect(snapshots.has("old")).toBe(true);
});

test("Waffle's POSIX ENOSPC is storage-full; its other errnos and a WASI 28 are not", () => {
  expect(isStorageFull(new VfsErrnoError(Errno.ENOSPC, "IndexedDB quota exceeded"))).toBe(true);
  expect(isStorageFull(new Error("save failed", { cause: new VfsErrnoError(Errno.ENOSPC, "IndexedDB quota exceeded") }))).toBe(true);
  expect(isStorageFull(new VfsErrnoError(Errno.EIO, "disk failed"))).toBe(false);
  // Errno 28 is EINVAL in WASI, so only Waffle's own error class carries ENOSPC by number.
  expect(isStorageFull(Object.assign(new Error("invalid argument"), { errno: 28 }))).toBe(false);
});

test("snapshots keep the plain permission modes they recorded; restore writes kernel defaults", () => {
  const data = encode("saved before the kernel VFS");
  const stored = { id: crypto.randomUUID(), template: "vanilla", takenAt: 1, bytes: data.length, entries: [
    { kind: "dir", path: APP, mode: 0o700, mtime: 1 }, { kind: "file", path: `${APP}/index.ts`, mode: 0o600, mtime: 1, data },
  ] };
  expect(parseSnapshot(structuredClone(stored)).entries.map(entry => entry.mode)).toEqual([0o700, 0o600]);
  for (const mode of [0o4755, 0o1000, 2 ** 32 + 0o644, -1, 1.5, "644"]) {
    expect(() => parseSnapshot({ ...stored, entries: [{ ...stored.entries[1]!, mode }] })).toThrow(PreservationRefused);
  }
});

test("a failed catalog load is retried; a successful one is shared", async () => {
  let loads = 0;
  const load = retryableLoad(async () => { if (++loads === 1) throw new Error("chunk failed"); return { loads }; });
  await expect(load()).rejects.toThrow("chunk failed");
  const loaded = await load();
  expect(loaded).toEqual({ loads: 2 });
  expect(await load()).toBe(loaded);
  expect(loads).toBe(2);
});

test("stored names decode losslessly or refuse the snapshot", () => {
  const bom = Uint8Array.of(0xef, 0xbb, 0xbf, ...encode("node_modules"));
  const path = childPath(APP, bom);
  expect(path).toBe(`${APP}/\uFEFFnode_modules`);
  expect(encode(path.slice(APP.length + 1))).toEqual(bom);
  expect(retainedPath(path, excludedRoots([], new Set()))).toBe(true);
  expect(childPath("/", encode("home"))).toBe("/home");
  expect(() => childPath(APP, Uint8Array.of(0x66, 0xff))).toThrow(PreservationRefused);
});

test("quota detection includes bounded installer output and cyclic causes", () => {
  for (const text of ["filesystem errno 51", "QuotaExceededError: Filesystem worker failed: QuotaExceededError", "error: ENOSPC"]) expect(isStorageFull(new Error("install failed", { cause: text }))).toBe(true);
  const cycle = { cause: undefined as unknown };
  cycle.cause = cycle;
  expect(isStorageFull(cycle)).toBe(false);
  expect(isStorageFull(new Error("network error"))).toBe(false);
});

test("concurrent reports share one reclaim; a retry reopens the faulted mount first", async () => {
  let finish!: (freed: boolean) => void;
  let reclaims = 0;
  const recovery = new StorageRecovery(() => { reclaims++; return new Promise<boolean>(resolve => { finish = resolve; }); });
  const full = new Error("errno 51");
  const a = recovery.recover(full);
  const b = recovery.recover(full);
  expect(a).toBe(b);
  expect(reclaims).toBe(1);
  finish(true);
  expect(await a).toBe(true);
  const events: string[] = [];
  let mount = 0;
  const retried = recovery.retry(async () => {
    events.push(`write on mount ${mount}`);
    if (mount === 0) throw full;
    return "saved";
  }, async () => { events.push("reopen"); mount++; });
  await Promise.resolve();
  finish(true);
  expect(await retried).toBe("saved");
  expect(events).toEqual(["write on mount 0", "reopen", "write on mount 1"]);
});

test("a reclaim that frees nothing shows the quota error without reopening or retrying", async () => {
  const recovery = new StorageRecovery(async () => false);
  const full = Object.assign(new Error("No space left on device"), { name: "VfsErrnoError", errno: 28 });
  const events: string[] = [];
  const refused = await rejection(recovery.retry(async () => { events.push("write"); throw full; }, async () => { events.push("reopen"); }));
  expect(refused).toBe(full);
  expect(events).toEqual(["write"]);
});

test("a failed reopen or a non-quota retry failure still shows the quota error", async () => {
  const full = new DOMException("The quota has been exceeded.", "QuotaExceededError");
  const reopenFailed = new StorageRecovery(async () => true);
  expect(await rejection(reopenFailed.retry(async () => { throw full; }, async () => { throw new Error("retire timed out"); }))).toBe(full);
  let writes = 0;
  const otherFailure = await rejection(reopenFailed.retry(async () => {
    if (++writes === 1) throw full;
    throw new Error("worker gone");
  }, async () => {}));
  expect(otherFailure).toBe(full);
  expect(await rejection(reopenFailed.retry(async () => { throw new Error("not quota"); }, async () => {}))).toEqual(new Error("not quota"));
});

/** The error a promise rejects with. `expect(promise).rejects` never settled on these kernel-backed restores. */
function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(() => { throw new Error("expected a rejection"); }, (error: unknown) => error);
}

/** Restore over Waffle's real kernel filesystem, whose root also holds the runtime's mounts. */
function restoreFixture() {
  const kernel = createTestKernelFilesystem();
  const events: string[] = [];
  const control = { failWrite: "", failFlush: false };
  const fs: Parameters<typeof restoreSource>[0] = {
    lookup: path => kernel.lookup(path), readFile: path => kernel.readFile(path),
    mkdirp: path => kernel.mkdirp(path), remove: path => kernel.remove(path),
    writeFile: async (path, data) => {
      if (path === control.failWrite) throw new Error("interrupted restore");
      await kernel.writeFile(path, data);
      events.push(`write:${path}`);
    },
    flush: async () => { events.push("flush"); if (control.failFlush) throw new Error("errno 51"); },
  };
  return { kernel, fs, events, control, [Symbol.asyncDispose]: () => kernel.dispose() };
}

test("whole-tree restore retries interruption without resurrecting deleted template files", async () => {
  const fixture = reader([metadata("/", "dir"), metadata("/home", "dir"), metadata("/home/user", "dir"), metadata(APP, "dir"), metadata(`${APP}/empty`, "dir"), metadata(`${APP}/.env`, "file", 3), metadata("/outside", "file", 2)], new Map([[`${APP}/.env`, encode("env")], ["/outside", new Uint8Array([0, 255])]]));
  const source = await readSource(fixture.source, "vanilla", []);
  const { deps, snapshots } = evictionFixture();
  snapshots.set("vanilla", source);
  await using fixtureFs = restoreFixture();
  const { kernel, fs, events, control } = fixtureFs;
  await kernel.mkdirp(APP);
  await kernel.writeFile(`${APP}/old-deleted.ts`, encode("old template"));
  control.failWrite = "/outside";
  expect(String(await rejection(restoreSource(fs, kernel.mounts, deps.index, "vanilla")))).toContain("interrupted restore");
  expect(await kernel.lookup(SEED_MARKER)).toBeUndefined();
  expect(snapshots.get("vanilla")).toBe(source);
  control.failWrite = "";
  let acknowledged = false;
  deps.index.restored = async (_, id) => { expect(id).toBe(source.id); expect(events.at(-1)).toBe("flush"); acknowledged = true; snapshots.delete("vanilla"); return true; };
  await restoreSource(fs, kernel.mounts, deps.index, "vanilla");
  expect(acknowledged).toBe(true);
  expect(await kernel.lookup(`${APP}/old-deleted.ts`)).toBeUndefined();
  expect((await kernel.lookup(`${APP}/empty`))?.kind).toBe("dir");
  expect(await kernel.readFile("/outside")).toEqual(new Uint8Array([0, 255]));
  expect(await kernel.readFile(`${APP}/.env`)).toEqual(encode("env"));
  // The wipe spares the runtime's mounts, which the workspace never stored.
  for (const mount of ["/dev", "/proc", "/tmp"]) expect((await kernel.lookup(mount))?.kind).toBe("dir");
});

test("marker must name the snapshot; failed flush retains source and a later matching ack is safe", async () => {
  const source = await readSource(reader([metadata("/", "dir")]).source, "vanilla", []);
  const { deps, snapshots } = evictionFixture();
  snapshots.set("vanilla", source);
  await using fixtureFs = restoreFixture();
  const { kernel, fs, control } = fixtureFs;
  control.failFlush = true;
  let acks = 0;
  deps.index.restored = async () => { acks++; return true; };
  expect(String(await rejection(restoreSource(fs, kernel.mounts, deps.index, "vanilla")))).toContain("errno 51");
  expect(acks).toBe(0);
  expect(await kernel.lookup(SEED_MARKER)).toBeDefined();
  await kernel.writeFile(RESTORE_MARKER, encode("another snapshot"));
  await restoreSource(fs, kernel.mounts, deps.index, "vanilla");
  expect(acks).toBe(0);
  await kernel.writeFile(RESTORE_MARKER, encode(source.id));
  control.failFlush = false;
  await restoreSource(fs, kernel.mounts, deps.index, "vanilla");
  expect(acks).toBe(1);
});


test("storage diagnostics use the CI report directory and preserve explicit local output selection", () => {
  expect(storageReportPath({})).toBeUndefined();
  expect(storageReportPath({ BUN_WASM_BROWSER_REPORT_DIR: "/work/tmp/reports" })).toBe("/work/tmp/reports/sandbox-storage.json");
  expect(storageReportPath({ BUN_WASM_BROWSER_REPORT_DIR: "/work/tmp/reports", BUN_WASM_STORAGE_REPORT: "/work/tmp/local.json" })).toBe("/work/tmp/local.json");
  expect(storageReportPath({ BUN_WASM_BROWSER_REPORT_DIR: "/work/tmp/reports", BUN_WASM_STORAGE_REPORT: "" })).toBe("");
});
