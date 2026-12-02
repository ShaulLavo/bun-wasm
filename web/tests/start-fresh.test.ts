import { expect, test } from "bun:test";
import { settleQueuedDeletion, startFresh, unreadableWorkspace } from "../src/start-fresh";

const vfsError = (code: string) => Object.assign(new Error(code), { name: "VfsError", code, vfs: "indexeddb" });

test("only a stored format Waffle cannot read offers Start fresh", () => {
  expect(unreadableWorkspace(vfsError("INVALID_VFS_FORMAT"), { status: "opening" })).toBe(true);
  expect(unreadableWorkspace(new Error("mkdirp failed", { cause: vfsError("INVALID_VFS_FORMAT") }), undefined)).toBe(true);
  expect(unreadableWorkspace(new Error("other"), { status: "failed", error: vfsError("INVALID_VFS_FORMAT") })).toBe(true);
});

test("failures a retry can fix keep the workspace and offer no Start fresh", () => {
  // A filesystem worker that did not load (a blocked fetch, a deploy, offline), a lost IndexedDB
  // connection, full storage, missing browser support: the same workspace opens on a retry.
  for (const error of [new Error("Failed to load worker script fs-worker.js"), new Error("Connection to Indexed Database server lost. Refresh the page to try again"),
    new DOMException("full", "QuotaExceededError"), vfsError("UNSUPPORTED_VFS"), new RangeError("Out of memory")])
    expect(unreadableWorkspace(error, { status: "failed", error })).toBe(false);
  expect(unreadableWorkspace(new Error("engine missing"), { status: "ready" })).toBe(false);
});

type RemoveUnreadableResult =
  | "deleted"
  | "missing"
  | "busy"
  | "readable"
  | { readonly status: "queued"; readonly settled: Promise<"deleted" | "missing"> };

function storage(removeUnreadable: () => Promise<RemoveUnreadableResult>) {
  const calls: string[] = [];
  return {
    calls,
    waffle: {
      removeUnreadable: async (selection: { mode: "fast"; name: string }) => {
        calls.push(`delete-unreadable ${selection.mode} ${selection.name}`);
        return removeUnreadable();
      },
    },
  };
}

test("Start fresh disposes the failed runtime, then atomically resets an unreadable fast workspace", async () => {
  const { calls, waffle } = storage(async () => "deleted");
  expect(await startFresh(async () => { calls.push("dispose"); }, "bun-wasm-sandbox-vanilla", waffle)).toBe("deleted");
  expect(calls).toEqual(["dispose", "delete-unreadable fast bun-wasm-sandbox-vanilla"]);
});

test("a workspace another tab recovered in the meantime or already removed is kept", async () => {
  const readable = storage(async () => "readable");
  expect(await startFresh(undefined, "bun-wasm-workspace", readable.waffle)).toBe("readable");
  expect(readable.calls).toEqual(["delete-unreadable fast bun-wasm-workspace"]);
  const missing = storage(async () => "missing");
  expect(await startFresh(undefined, "bun-wasm-workspace", missing.waffle)).toBe("missing");
  expect(missing.calls).toEqual(["delete-unreadable fast bun-wasm-workspace"]);
});

test("Start fresh passes through busy and storage check errors", async () => {
  const held = storage(async () => "busy");
  expect(await startFresh(undefined, "bun-wasm-workspace", held.waffle)).toBe("busy");
  expect(held.calls).toEqual(["delete-unreadable fast bun-wasm-workspace"]);
  const failing = storage(async () => { throw new Error("Connection to Indexed Database server lost"); });
  await expect(startFresh(undefined, "bun-wasm-workspace", failing.waffle)).rejects.toThrow("Connection to Indexed Database server lost");
  expect(failing.calls).toEqual(["delete-unreadable fast bun-wasm-workspace"]);
});

test("Start fresh still resets when disposal fails, and passes a busy result through", async () => {
  const { calls, waffle } = storage(async () => "busy");
  const warn = console.warn;
  console.warn = () => {};
  try {
    expect(await startFresh(async () => { calls.push("dispose"); throw new Error("worker gone"); }, "bun-wasm-workspace", waffle)).toBe("busy");
  } finally { console.warn = warn; }
  expect(calls).toEqual(["dispose", "delete-unreadable fast bun-wasm-workspace"]);
});

test("Start fresh settles queued unreadable deletion", async () => {
  const { calls, waffle } = storage(async () => ({
    status: "queued",
    settled: Promise.resolve("deleted"),
  }));
  expect(await startFresh(undefined, "bun-wasm-workspace", waffle)).toBe("deleted");
  expect(calls).toEqual(["delete-unreadable fast bun-wasm-workspace"]);
});

test("Start fresh reports busy without stalling when IndexedDB deletion stays queued", async () => {
  const pending = new Promise<"deleted">(() => {});
  const { calls, waffle } = storage(async () => ({ status: "queued", settled: pending }));
  expect(await startFresh(undefined, "bun-wasm-workspace", waffle, { queuedDeletionTimeoutMs: 25 })).toBe("busy");
  expect(calls).toEqual(["delete-unreadable fast bun-wasm-workspace"]);
});

test("settleQueuedDeletion aborts immediately on AbortSignal and suppresses late rejections after timeout", async () => {
  const controller = new AbortController();
  const pending = Promise.withResolvers<"deleted">();
  const wait = settleQueuedDeletion(pending.promise, 5_000, controller.signal);
  controller.abort(new Error("cancelled"));
  await expect(wait).rejects.toThrow("cancelled");
  pending.reject(new Error("late failure after detach"));
  await new Promise<void>((resolve) => setTimeout(resolve, 10));
});
