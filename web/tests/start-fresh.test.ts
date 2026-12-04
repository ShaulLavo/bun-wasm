import { expect, test } from "bun:test";
import { Errno, VfsErrnoError } from "waffle";
import type { WorkspaceRemovalResult } from "waffle/workspaces";
import { settleQueuedDeletion, unreadableWorkspace } from "../src/start-fresh";
import { removeWorkspace, type WorkspaceCatalog } from "../src/workspace-catalog";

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

/** A catalog whose `remove` answers with `outcome`, recording each call. */
function catalog(outcome: () => Promise<WorkspaceRemovalResult>, calls: string[] = []): WorkspaceCatalog & { calls: string[] } {
  const unused = async (): Promise<never> => { throw new Error("not used"); };
  return { calls, list: unused, create: unused, open: unused, remove: async (id: string) => { calls.push(`remove ${id}`); return outcome(); } };
}

test("Start fresh removes the workspace through Waffle's catalog by its id", async () => {
  const api = catalog(async () => ({ status: "deleted" }));
  expect(await removeWorkspace("id-1", api)).toBe("deleted");
  expect(api.calls).toEqual(["remove id-1"]);
});

test("a removal another connection queues briefly still completes", async () => {
  expect(await removeWorkspace("id-1", catalog(async () => ({ status: "queued", settled: new Promise<void>(resolve => setTimeout(resolve, 5)) })))).toBe("deleted");
});

test("a removal another connection keeps queued reports busy without stalling", async () => {
  expect(await removeWorkspace("id-1", catalog(async () => ({ status: "queued", settled: new Promise<void>(() => {}) })))).toBe("busy");
});

test("a workspace another tab holds is busy; one already gone counts as deleted; other errors pass through", async () => {
  expect(await removeWorkspace("id-1", catalog(async () => { throw new VfsErrnoError(Errno.EBUSY, "Workspace id-1 is open"); }))).toBe("busy");
  expect(await removeWorkspace("id-1", catalog(async () => { throw new VfsErrnoError(Errno.ENOENT, "Workspace id-1 not found"); }))).toBe("deleted");
  await expect(removeWorkspace("id-1", catalog(async () => { throw new DOMException("IndexedDB lost", "UnknownError"); }))).rejects.toThrow("IndexedDB lost");
});

test("settleQueuedDeletion suppresses a late rejection after reporting busy", async () => {
  const pending = Promise.withResolvers<"deleted">();
  expect(await settleQueuedDeletion(pending.promise, 10)).toBe("busy");
  pending.reject(new Error("late failure after detach"));
  await new Promise<void>(resolve => setTimeout(resolve, 10));
});
