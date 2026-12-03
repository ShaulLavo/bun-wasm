import { afterEach, expect, test } from "bun:test";
import { deferred, filesystemFixture, models } from "../web/tests/ui-model-helpers";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
});

test("Sandbox Editor reconciles clean buffers, keeps dirty ones, holds conflicted saves for an explicit save, and coalesces flushes", async () => {
  const fixture = filesystemFixture();
  const page = await models(fixture);
  cleanups.push(page.cleanup);

  const files = new Map<string, string>([
    ["src/App.tsx", "export default 'v1';"],
    ["src/Other.ts", "export const n = 1;"],
  ]);
  let blockSave: ReturnType<typeof deferred<void>> | null = null;

  const editor = new page.SandboxEditor({
    app: "/home/user/app",
    async readFile(path: string) { return files.get(path) ?? null; },
    async listFiles() { return Array.from(files.keys()).sort(); },
    async save(path, text) {
      const gate = blockSave;
      blockSave = null;
      if (gate) await gate.promise;
      files.set(path, text);
    },
    async checkpoint() {},
    isResetting: () => false,
    changed() {},
  });

  await editor.open("src/App.tsx");
  expect(editor.path).toBe("src/App.tsx");
  expect(editor.view.state.doc.toString()).toBe("export default 'v1';");

  // An external change replaces a clean buffer.
  files.set("src/App.tsx", "export default 'v2-guest';");
  await editor.syncPaths(["src/App.tsx"]);
  expect(editor.view.state.doc.toString()).toBe("export default 'v2-guest';");
  expect(editor.conflicted.has("src/App.tsx")).toBe(false);

  // A dirty buffer keeps its text when the file changes underneath it.
  editor.setText("export default 'dirty-local';");
  files.set("src/App.tsx", "export default 'v3-guest';");
  await editor.syncFromFs();
  expect(editor.view.state.doc.toString()).toBe("export default 'dirty-local';");

  // After a failed reset, open buffers are conflicted: autosave skips them until an explicit save.
  editor.markAllOpenConflicted();
  expect(editor.conflicted.has("src/App.tsx")).toBe(true);
  await editor.flush("src/App.tsx");
  expect(files.get("src/App.tsx")).toBe("export default 'v3-guest';");
  await editor.flush("src/App.tsx", { resolveConflict: true });
  expect(editor.conflicted.has("src/App.tsx")).toBe(false);
  expect(files.get("src/App.tsx")).toBe("export default 'dirty-local';");

  // Duplicate flush coalescing while a save is already in flight.
  const gate = deferred<void>();
  blockSave = gate;
  editor.setText("export default 'coalesced';");
  const f1 = editor.flush("src/App.tsx");
  const f2 = editor.flush("src/App.tsx");
  gate.resolve();
  await Promise.all([f1, f2]);
  expect(files.get("src/App.tsx")).toBe("export default 'coalesced';");

  // discard() clears the open path and every conflict.
  editor.markAllOpenConflicted();
  editor.discard();
  expect(editor.path).toBe("");
  expect(editor.conflicted.size).toBe(0);
});

test("Sandbox Editor invalidates pending loads cleanly and falls back when active clean file is deleted", async () => {
  const fixture = filesystemFixture();
  const page = await models(fixture);
  cleanups.push(page.cleanup);

  const files = new Map<string, string>([
    ["src/App.tsx", "export default 'app';"],
    ["src/Fallback.ts", "export const fallback = true;"],
  ]);
  const slowRead = deferred<string>();
  let useSlow = true;

  const editor = new page.SandboxEditor({
    app: "/home/user/app",
    async readFile(path: string) {
      if (path === "src/App.tsx" && useSlow) {
        useSlow = false;
        return slowRead.promise;
      }
      return files.get(path) ?? null;
    },
    async listFiles() {
      return Array.from(files.keys()).sort();
    },
    async save(path, text) { files.set(path, text); },
    async checkpoint() {},
    isResetting: () => false,
    changed() {},
  });

  const openPending = editor.open("src/App.tsx");
  editor.invalidatePendingLoads();
  files.set("src/App.tsx", "export default 'refreshed-after-invalidation';");
  slowRead.resolve("export default 'stale';");
  await openPending;
  // Invalidated load must NOT adopt stale bytes; a subsequent open loads the fresh content.
  expect(editor.view.state.doc.toString()).not.toBe("export default 'stale';");
  await editor.open("src/App.tsx");
  expect(editor.view.state.doc.toString()).toBe("export default 'refreshed-after-invalidation';");

  // Active clean file deletion switches cleanly to remaining file, then empty when 0 remain.
  files.delete("src/App.tsx");
  await editor.syncPaths(["src/App.tsx"]);
  expect(editor.path).toBe("src/Fallback.ts");

  files.delete("src/Fallback.ts");
  await editor.syncFromFs();
  expect(editor.path).toBe("");
});

test("Sandbox Editor flushAll exits cleanly when autosave pauses mid-save and navigation lock blocks edits", async () => {
  const fixture = filesystemFixture();
  const page = await models(fixture);
  cleanups.push(page.cleanup);

  const files = new Map<string, string>([["src/App.tsx", "export default 'v1';"]]);
  const saveGate = deferred<void>();
  let saveCalls = 0;

  const editor = new page.SandboxEditor({
    app: "/home/user/app",
    async readFile(path: string) { return files.get(path) ?? null; },
    async save(path, text) {
      saveCalls++;
      if (saveCalls === 1) await saveGate.promise;
      files.set(path, text);
    },
    async checkpoint() {},
    isResetting: () => false,
    changed() {},
  });

  await editor.open("src/App.tsx");
  editor.setText("export default 'first';");
  const flushing = editor.flushAll();

  // While the first save is in flight, a newer edit arrives and a reset pauses autosave.
  editor.setText("export default 'second';");
  editor.suspendAutosaveForReset();
  saveGate.resolve();

  await flushing;
  expect(saveCalls).toBe(1);
  expect(editor.hasUnsavedChanges()).toBe(true);

  // Navigation lock blocks edits via both setText and userEvent transactions until unlocked.
  editor.setNavigationLock(true);
  expect(editor.view.state.readOnly).toBe(true);
  editor.setText("export default 'blocked';");
  editor.view.dispatch({ changes: { from: 0, to: 1, insert: "X" }, userEvent: "input.type" });
  expect(editor.view.state.doc.toString()).toBe("export default 'second';");

  editor.setNavigationLock(false);
  expect(editor.view.state.readOnly).toBe(false);
  editor.setText("export default 'after-unlock';");
  expect(editor.view.state.doc.toString()).toBe("export default 'after-unlock';");
});
