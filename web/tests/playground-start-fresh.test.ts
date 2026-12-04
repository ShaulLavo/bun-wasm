import { afterEach, expect, spyOn, test } from "bun:test";
import { Errno, VfsError, VfsErrnoError } from "waffle";
import { method, models } from "./ui-model-helpers";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

const formatError = () => Object.assign(new Error("Workspace uses a storage format this Waffle no longer reads"), { name: "VfsError", code: "UNSUPPORTED_FORMAT" });

/** A playground whose filesystem failed to open with `error`; by default the stored format is unreadable. */
async function unreadablePlayground(search: string, answer: "deleted" | "busy" | "pending", error: Error = formatError()) {
  const page = await models();
  cleanups.push(page.cleanup);
  const healthy = { state: page.fixture.fs.state, mkdirp: page.fixture.fs.mkdirp };
  const opened: string[] = [];
  const create = page.boundary.onCreateRuntime;
  page.boundary.onCreateRuntime = options => { opened.push(options?.filesystem?.name ?? ""); return create(options); };
  Object.assign(page.fixture.fs, { state: { status: "failed", error }, mkdirp: async () => { throw error; } });
  page.boundary.deleteResult = answer;
  const playground = new page.Playground(search);
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try { await playground.start(); } finally { errors.mockRestore(); }
  page.runtime.dispose = async () => { page.storageEvents.push("dispose"); };
  /** The volume reads again, as a freshly created one does. */
  const repair = () => Object.assign(page.fixture.fs, healthy);
  return { page, playground, opened, repair };
}

test("Start fresh on a volume in a format Waffle cannot read removes it through the catalog, and the next startup opens a fresh one", async () => {
  const { page, playground, opened, repair } = await unreadablePlayground("", "deleted");
  expect(playground.failure).toBe("startup");
  expect(playground.unreadable).toBe(true);
  expect(playground.status.text).toContain("cannot be opened");
  expect(await page.renderPlayground(playground)).toContain(">Start fresh</button>");
  await playground.startFresh();
  // The runtime mounted the catalog id; Start fresh removes that workspace, never a computed database name.
  expect(opened).toEqual(["catalog-bun-wasm-workspace-1"]);
  expect(page.storageEvents.slice(page.storageEvents.indexOf("dispose"))).toEqual(["dispose", "remove-workspace catalog-bun-wasm-workspace-1"]);
  expect(page.boundary.location.reloads).toBe(1);

  // The reload: a new page opens a new catalog workspace and starts.
  repair();
  const next = new page.Playground("");
  method<() => void>(next, "terminalOpened")();
  await next.start();
  expect(opened).toEqual(["catalog-bun-wasm-workspace-1", "catalog-bun-wasm-workspace-2"]);
  expect(next.failure).toBeUndefined();
  expect(next.unreadable).toBe(false);
  expect(next.status.kind).toBe("ok");
});

test("a playground filesystem that failed for a reason a retry can fix offers no Start fresh", async () => {
  const { page, playground } = await unreadablePlayground("", "deleted", new Error("Connection to Indexed Database server lost. Refresh the page to try again"));
  expect(playground.failure).toBe("startup");
  expect(playground.unreadable).toBe(false);
  expect(await page.renderPlayground(playground)).not.toContain("Start fresh");
  await playground.startFresh();
  expect(page.storageEvents.some(event => event.startsWith("remove-workspace"))).toBe(false);
});

test("playground Start fresh on an old database another tab holds open deletes nothing and asks to close that tab", async () => {
  const { page, playground } = await unreadablePlayground("", "busy");
  await playground.startFresh();
  expect(page.storageEvents).toContain("remove-workspace catalog-bun-wasm-workspace-1");
  expect(page.boundary.location.reloads).toBe(0);
  expect(playground.status.text).toContain("open in another tab");
  expect(playground.startingFresh).toBe(false);
});

test("a removal another connection keeps pending says so, offers Reload instead of Start fresh, and the next startup gets a new workspace", async () => {
  const { page, playground, opened, repair } = await unreadablePlayground("", "pending");
  await playground.startFresh();
  expect(page.boundary.location.reloads).toBe(0);
  expect(playground.status.text).toContain("Removal pending");
  expect(playground.status.text).not.toContain("open in another tab");
  expect(playground.startingFresh).toBe(false);
  // Pressing Start fresh again would find this tab's own removal holding the workspace.
  const html = await page.renderPlayground(playground);
  expect(html).not.toContain("Start fresh");
  expect(html).toContain(">Reload</button>");
  repair();
  const next = new page.Playground("");
  method<() => void>(next, "terminalOpened")();
  await next.start();
  expect(opened).toEqual(["catalog-bun-wasm-workspace-1", "catalog-bun-wasm-workspace-2"]);
  expect(next.failure).toBeUndefined();
});

test("a startup failure with a readable workspace offers no Start fresh", async () => {
  const page = await models();
  cleanups.push(page.cleanup);
  const playground = new page.Playground("?mode=memory");
  Object.assign(page.fixture.fs, { mkdirp: async () => { throw Object.assign(new Error("format"), { name: "VfsError", code: "INVALID_VFS_FORMAT" }); } });
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try { await playground.start(); } finally { errors.mockRestore(); }
  expect(playground.failure).toBe("startup");
  expect(playground.unreadable).toBe(false);
  expect(await page.renderPlayground(playground)).not.toContain("Start fresh");
});

test("a playground workspace another tab owns stops startup with the busy message and no Start fresh", async () => {
  const busy = new VfsError("WORKSPACE_BUSY", "indexeddb", "Workspace is open in another tab");
  const { page, playground } = await unreadablePlayground("", "deleted", busy);
  expect(playground.failure).toBe("startup");
  expect(playground.unreadable).toBe(false);
  expect(playground.status.text).toContain("This workspace is open in another tab. Close it there, then reload.");
  const markup = await page.renderPlayground(playground);
  expect(markup).not.toContain("Start fresh");
  expect(markup).toContain(">Reload</button>");
});

/** A playground whose first `failures` filesystem opens fail ENOENT, as a removed workspace does. */
async function removedBeforeOpen(failures: number) {
  const page = await models();
  cleanups.push(page.cleanup);
  const opened: string[] = [];
  const create = page.boundary.onCreateRuntime;
  page.boundary.onCreateRuntime = options => { opened.push(options?.filesystem?.name ?? ""); return create(options); };
  const { mkdirp } = page.fixture.fs;
  let left = failures;
  Object.assign(page.fixture.fs, {
    async mkdirp(path: string) {
      if (left === 0) return mkdirp.call(page.fixture.fs, path);
      left--;
      // Another tab removed the workspace after this tab looked it up.
      page.boundary.catalogIds.clear();
      throw new VfsErrnoError(Errno.ENOENT, "Workspace was removed");
    },
  });
  const playground = new page.Playground("");
  method<() => void>(playground, "terminalOpened")();
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try { await playground.start(); } finally { errors.mockRestore(); }
  return { playground, opened };
}

test("a workspace another tab removed between this tab's lookup and its open is looked up once more", async () => {
  const { playground, opened } = await removedBeforeOpen(1);
  expect(opened).toEqual(["catalog-bun-wasm-workspace-1", "catalog-bun-wasm-workspace-2"]);
  expect(playground.failure).toBeUndefined();
  expect(playground.status.kind).toBe("ok");
});

test("the second lookup is the last: a workspace removed again fails startup", async () => {
  const { playground, opened } = await removedBeforeOpen(2);
  expect(opened).toEqual(["catalog-bun-wasm-workspace-1", "catalog-bun-wasm-workspace-2"]);
  expect(playground.failure).toBe("startup");
  expect(playground.unreadable).toBe(false);
});
