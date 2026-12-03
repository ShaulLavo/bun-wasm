import { afterEach, expect, spyOn, test } from "bun:test";
import { VfsError } from "waffle";
import { models } from "./ui-model-helpers";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

const formatError = () => Object.assign(new Error("Workspace uses a storage format this Waffle no longer reads"), { name: "VfsError", code: "UNSUPPORTED_FORMAT" });

/** A playground whose filesystem failed to open with `error`; by default the stored format is unreadable. */
async function unreadablePlayground(search: string, answer: "deleted" | "busy", error: Error = formatError()) {
  const page = await models();
  cleanups.push(page.cleanup);
  Object.assign(page.fixture.fs, { state: { status: "failed", error }, mkdirp: async () => { throw error; } });
  page.boundary.deleteResult = answer;
  const playground = new page.Playground(search);
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try { await playground.start(); } finally { errors.mockRestore(); }
  page.runtime.dispose = async () => { page.storageEvents.push("dispose"); };
  return { page, playground };
}

test("a playground workspace that cannot be opened offers Start fresh, which deletes only it and reloads", async () => {
  const { page, playground } = await unreadablePlayground("?template=vite-react", "deleted");
  expect(playground.failure).toBe("startup");
  expect(playground.unreadable).toBe(true);
  expect(playground.status.text).toContain("cannot be opened");
  expect(await page.renderPlayground(playground)).toContain(">Start fresh</button>");
  await playground.startFresh();
  expect(page.storageEvents.slice(page.storageEvents.indexOf("dispose"))).toEqual(["dispose", "delete-unreadable bun-wasm-workspace-vite-react"]);
  expect(page.boundary.location.reloads).toBe(1);
});

test("a playground filesystem that failed for a reason a retry can fix offers no Start fresh", async () => {
  const { page, playground } = await unreadablePlayground("", "deleted", new Error("Connection to Indexed Database server lost. Refresh the page to try again"));
  expect(playground.failure).toBe("startup");
  expect(playground.unreadable).toBe(false);
  expect(await page.renderPlayground(playground)).not.toContain("Start fresh");
  await playground.startFresh();
  expect(page.storageEvents.some(event => event.startsWith("delete"))).toBe(false);
});

test("playground Start fresh on an old database another tab holds open deletes nothing and asks to close that tab", async () => {
  const { page, playground } = await unreadablePlayground("", "busy");
  await playground.startFresh();
  expect(page.storageEvents).toContain("delete-unreadable bun-wasm-workspace");
  expect(page.boundary.location.reloads).toBe(0);
  expect(playground.status.text).toContain("open in another tab");
  expect(playground.startingFresh).toBe(false);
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
