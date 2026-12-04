import { expect, test } from "bun:test";
import { Errno, VfsErrnoError } from "waffle";
import type { WorkspaceRemovalResult } from "waffle/workspaces";
import { START_FRESH_BUSY, START_FRESH_PENDING, startFresh, unreadableWorkspace } from "../src/start-fresh";
import { removeWorkspace, settleQueuedDeletion, type WorkspaceCatalog } from "../src/workspace-catalog";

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
  expect(await removeWorkspace("id-1", api)).toEqual({ status: "deleted" });
  expect(api.calls).toEqual(["remove id-1"]);
});

test("a removal another connection queues briefly still completes", async () => {
  expect(await removeWorkspace("id-1", catalog(async () => ({ status: "queued", settled: new Promise<void>(resolve => setTimeout(resolve, 5)) })))).toEqual({ status: "deleted" });
});

test("a removal another connection keeps queued is pending, not busy, does not stall, and carries its deletion", async () => {
  const deletion = Promise.withResolvers<void>();
  const outcome = await removeWorkspace("id-1", catalog(async () => ({ status: "queued", settled: deletion.promise })));
  expect(outcome.status).toBe("pending");
  if (outcome.status !== "pending") return;
  let settled = false;
  void outcome.settled.then(() => { settled = true; });
  deletion.resolve();
  await outcome.settled;
  expect(settled).toBe(true);
});

test("a workspace another tab holds is busy; one already gone counts as deleted; other errors pass through", async () => {
  expect(await removeWorkspace("id-1", catalog(async () => { throw new VfsErrnoError(Errno.EBUSY, "Workspace id-1 is open"); }))).toEqual({ status: "busy" });
  expect(await removeWorkspace("id-1", catalog(async () => { throw new VfsErrnoError(Errno.ENOENT, "Workspace id-1 not found"); }))).toEqual({ status: "deleted" });
  await expect(removeWorkspace("id-1", catalog(async () => { throw new DOMException("IndexedDB lost", "UnknownError"); }))).rejects.toThrow("IndexedDB lost");
});

/** Runs Start fresh with a stand-in page location; resolves its message and the reload count. */
async function startFreshOutcome(dispose: () => Promise<unknown>, id: string | undefined, api: WorkspaceCatalog) {
  const previous = Reflect.get(globalThis, "location");
  let reloads = 0;
  Reflect.set(globalThis, "location", { reload() { reloads++; } });
  try { return { message: (await startFresh(dispose, id, api))?.message, reloads }; }
  finally { Reflect.set(globalThis, "location", previous); }
}

test("Start fresh disposes the failed runtime, removes its catalog workspace, then reloads", async () => {
  const api = catalog(async () => ({ status: "deleted" }));
  const outcome = await startFreshOutcome(async () => { api.calls.push("dispose"); }, "id-1", api);
  expect(api.calls).toEqual(["dispose", "remove id-1"]);
  expect(outcome).toEqual({ message: undefined, reloads: 1 });
});

test("Start fresh still removes when disposal fails, and a page with no stored workspace only reloads", async () => {
  const warn = console.warn;
  console.warn = () => {};
  const api = catalog(async () => ({ status: "deleted" }));
  try {
    expect(await startFreshOutcome(async () => { throw new Error("worker gone"); }, "id-1", api)).toEqual({ message: undefined, reloads: 1 });
  } finally { console.warn = warn; }
  expect(await startFreshOutcome(async () => {}, undefined, api)).toEqual({ message: undefined, reloads: 1 });
  expect(api.calls).toEqual(["remove id-1"]);
});

test("a workspace another tab holds, a pending removal, or a failed removal keeps the page and says why", async () => {
  expect(await startFreshOutcome(async () => {}, "id-1", catalog(async () => { throw new VfsErrnoError(Errno.EBUSY, "Workspace id-1 is open"); }))).toEqual({ message: START_FRESH_BUSY, reloads: 0 });
  // Waffle already removed the entry; the page says so and does not reload into a blocked deletion.
  expect(await startFreshOutcome(async () => {}, "id-1", catalog(async () => ({ status: "queued", settled: new Promise<void>(() => {}) })))).toEqual({ message: START_FRESH_PENDING, reloads: 0 });
  const deletion = Promise.withResolvers<void>();
  const pending = await startFresh(async () => {}, "id-1", catalog(async () => ({ status: "queued", settled: deletion.promise })));
  expect(pending?.removal).toBe(deletion.promise);
  const failed = await startFreshOutcome(async () => {}, "id-1", catalog(async () => { throw new DOMException("IndexedDB lost", "UnknownError"); }));
  expect(failed.reloads).toBe(0);
  expect(failed.message).toContain("Start fresh failed.");
  expect(failed.message).toContain("IndexedDB lost");
});

test("settleQueuedDeletion suppresses a late rejection after reporting busy", async () => {
  const pending = Promise.withResolvers<"deleted">();
  expect(await settleQueuedDeletion(pending.promise, 10)).toBe("busy");
  pending.reject(new Error("late failure after detach"));
  await new Promise<void>(resolve => setTimeout(resolve, 10));
});
