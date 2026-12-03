import { expect, test } from "bun:test";
import { settleQueuedDeletion, startFresh, unreadableWorkspace } from "../src/start-fresh";

const vfsError = (code: string) => Object.assign(new Error(code), { name: "VfsError", code, vfs: "indexeddb" });

test("only a stored format Waffle cannot read offers Start fresh", () => {
  expect(unreadableWorkspace(vfsError("UNSUPPORTED_FORMAT"), { status: "opening" })).toBe(true);
  expect(unreadableWorkspace(new Error("mkdirp failed", { cause: vfsError("UNSUPPORTED_FORMAT") }), undefined)).toBe(true);
  expect(unreadableWorkspace(new Error("other"), { status: "failed", error: vfsError("UNSUPPORTED_FORMAT") })).toBe(true);
});

test("failures a retry can fix keep the workspace and offer no Start fresh", () => {
  // A filesystem worker that did not load (a blocked fetch, a deploy, offline), a lost IndexedDB
  // connection, full storage, a busy workspace, invalid settings: the same workspace opens on a retry.
  for (const error of [new Error("Failed to load worker script fs-worker.js"), new Error("Connection to Indexed Database server lost. Refresh the page to try again"),
    new DOMException("full", "QuotaExceededError"), vfsError("WORKSPACE_BUSY"), vfsError("INVALID_VFS_SETTINGS"), new RangeError("Out of memory")])
    expect(unreadableWorkspace(error, { status: "failed", error })).toBe(false);
  expect(unreadableWorkspace(new Error("engine missing"), { status: "ready" })).toBe(false);
});

type Outcome = "success" | "blocked" | "blocked-then-success" | "error";

/** An IndexedDB factory whose deletion request ends as `outcome`, recording each call. */
function databases(outcome: Outcome, calls: string[] = []) {
  return {
    calls,
    deleteDatabase(name: string) {
      calls.push(`delete ${name}`);
      const request = { error: null as DOMException | null } as unknown as IDBOpenDBRequest;
      queueMicrotask(() => {
        const fire = (handler: string) => (request as any)[handler]?.({ target: request });
        if (outcome === "error") { Object.assign(request, { error: new DOMException("IndexedDB lost", "UnknownError") }); fire("onerror"); return; }
        if (outcome === "success") { fire("onsuccess"); return; }
        fire("onblocked");
        if (outcome === "blocked-then-success") setTimeout(() => fire("onsuccess"), 5);
      });
      return request;
    },
  };
}

test("Start fresh disposes the failed runtime, then deletes the old-format database by its name", async () => {
  const factory = databases("success");
  expect(await startFresh(async () => { factory.calls.push("dispose"); }, "bun-wasm-sandbox-vanilla", { databases: factory })).toBe("deleted");
  expect(factory.calls).toEqual(["dispose", "delete bun-wasm-sandbox-vanilla"]);
});

test("Start fresh still deletes when disposal fails", async () => {
  const factory = databases("success");
  const warn = console.warn;
  console.warn = () => {};
  try {
    expect(await startFresh(async () => { factory.calls.push("dispose"); throw new Error("worker gone"); }, "bun-wasm-workspace", { databases: factory })).toBe("deleted");
  } finally { console.warn = warn; }
  expect(factory.calls).toEqual(["dispose", "delete bun-wasm-workspace"]);
});

test("a deletion another tab blocks briefly still completes", async () => {
  const factory = databases("blocked-then-success");
  expect(await startFresh(undefined, "bun-wasm-workspace", { databases: factory, queuedDeletionTimeoutMs: 5_000 })).toBe("deleted");
});

test("a deletion another tab keeps blocking reports busy without stalling", async () => {
  const factory = databases("blocked");
  expect(await startFresh(undefined, "bun-wasm-workspace", { databases: factory, queuedDeletionTimeoutMs: 25 })).toBe("busy");
  expect(factory.calls).toEqual(["delete bun-wasm-workspace"]);
});

test("Start fresh passes a storage error through", async () => {
  await expect(startFresh(undefined, "bun-wasm-workspace", { databases: databases("error") })).rejects.toThrow("IndexedDB lost");
});

test("settleQueuedDeletion suppresses a late rejection after reporting busy", async () => {
  const pending = Promise.withResolvers<"deleted">();
  expect(await settleQueuedDeletion(pending.promise, 10)).toBe("busy");
  pending.reject(new Error("late failure after detach"));
  await new Promise<void>(resolve => setTimeout(resolve, 10));
});
