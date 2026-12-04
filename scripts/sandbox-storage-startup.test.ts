import { expect, test } from "bun:test";
import { method, models, turn } from "../web/tests/ui-model-helpers";

const sources = { "package.json": JSON.stringify({ scripts: { dev: "vite", build: "vite build" } }), "src/App.tsx": "app" };

const formatError = () => Object.assign(new Error("Workspace uses a storage format this Waffle no longer reads"), { name: "VfsError", code: "UNSUPPORTED_FORMAT" });

/** A sandbox whose filesystem failed to open with `error`; by default the stored format is unreadable. */
async function unreadableSandbox(answer: "deleted" | "busy" | "pending", error: Error = formatError()) {
  const page = await models(undefined, sources);
  const fs = page.runtime.filesystem;
  Object.assign(fs, { state: { status: "failed", error }, mkdirp: async () => { throw error; } });
  page.boundary.deleteResult = answer;
  const sandbox = new page.Sandbox("?mode=fast");
  sandbox.start();
  await turn();
  page.runtime.dispose = async () => { page.storageEvents.push("dispose"); };
  method<() => void>(sandbox, "terminalOpened")();
  await turn();
  return { page, sandbox };
}

test("a workspace that cannot be opened offers Start fresh, which removes only its catalog workspace and reloads", async () => {
  const { page, sandbox } = await unreadableSandbox("deleted");
  try {
    expect(sandbox.failure).toBe("storage");
    expect(sandbox.unreadable).toBe(true);
    expect(sandbox.status.text).toContain("cannot be opened");
    const html = await page.renderSandbox(sandbox);
    expect(html).toContain(">Start fresh</button>");
    expect(html).not.toContain(">Reset template</button>");
    await sandbox.startFresh();
    const name = `catalog-${sandbox.template}`;
    // Teardown closes the source index before the catalog removes the workspace.
    expect(page.storageEvents.slice(page.storageEvents.indexOf("dispose"))).toEqual(["dispose", "close", `remove-workspace ${name}`]);
    expect(page.boundary.location.reloads).toBe(1);
  } finally { await page.cleanup(); }
});

test("an unreadable format found along the error's cause chain still offers Start fresh", async () => {
  const wrapped = new Error("Filesystem worker failed", { cause: formatError() });
  const { page, sandbox } = await unreadableSandbox("deleted", wrapped);
  try {
    expect(sandbox.failure).toBe("storage");
    expect(sandbox.unreadable).toBe(true);
    expect(sandbox.status.text).toContain("cannot be opened");
  } finally { await page.cleanup(); }
});

test("a filesystem that failed for a reason a retry can fix keeps the workspace and offers no Start fresh", async () => {
  const { page, sandbox } = await unreadableSandbox("deleted", new Error("Failed to load worker script fs-worker.js"));
  try {
    expect(sandbox.failure).toBe("storage");
    expect(sandbox.unreadable).toBe(false);
    expect(sandbox.status.text).toContain("workspace was kept");
    const html = await page.renderSandbox(sandbox);
    expect(html).not.toContain("Start fresh");
    expect(html).toContain(">Retry</button>");
    await sandbox.startFresh();
    expect(page.storageEvents.some(event => event.startsWith("delete"))).toBe(false);
  } finally { await page.cleanup(); }
});

test("Start fresh on a workspace another tab holds deletes nothing and asks to close that tab", async () => {
  const { page, sandbox } = await unreadableSandbox("busy");
  try {
    await sandbox.startFresh();
    expect(page.boundary.location.reloads).toBe(0);
    expect(sandbox.status.text).toContain("open in another tab");
    expect(sandbox.resetting).toBe(false);
    expect(await page.renderSandbox(sandbox)).toContain(">Start fresh</button>");
    // Its runtime is gone, so Retry opens the workspace again in a new page.
    sandbox.restart();
    expect(page.boundary.location.reloads).toBe(1);
    expect(page.storageEvents.filter(event => event === "runtime")).toHaveLength(1);
  } finally { await page.cleanup(); }
});

test("Start fresh whose removal waits on another tab's connection keeps Retry unavailable until the deletion settles", async () => {
  const { page, sandbox } = await unreadableSandbox("pending");
  try {
    await sandbox.startFresh();
    expect(page.storageEvents).toContain(`remove-workspace catalog-${sandbox.template}`);
    expect(page.boundary.location.reloads).toBe(0);
    expect(sandbox.status.text).toContain("Removal pending");
    expect(sandbox.resetting).toBe(false);
    const html = await page.renderSandbox(sandbox);
    expect(html).not.toContain("Start fresh");
    expect(html).toMatch(/<button id="restart"[^>]*disabled[^>]*>Retry<\/button>/);
    // A fresh page now would leave the old storage behind in WebKit, so Retry waits.
    sandbox.restart();
    expect(page.boundary.location.reloads).toBe(0);
    page.boundary.pendingDeletion.resolve();
    await turn();
    expect(sandbox.status.text).toContain("The old workspace was removed");
    expect(await page.renderSandbox(sandbox)).not.toMatch(/<button id="restart"[^>]*disabled/);
    // Retry reloads into a fresh workspace.
    sandbox.restart();
    expect(page.boundary.location.reloads).toBe(1);
  } finally { await page.cleanup(); }
});

test("a pending removal whose deletion fails says so and offers Retry again", async () => {
  const { page, sandbox } = await unreadableSandbox("pending");
  try {
    await sandbox.startFresh();
    page.boundary.pendingDeletion.reject(new Error("deletion blocked"));
    await turn();
    expect(sandbox.status.text).toContain("Removing the old workspace's storage failed");
    expect(sandbox.status.text).toContain("deletion blocked");
    sandbox.restart();
    expect(page.boundary.location.reloads).toBe(1);
  } finally { await page.cleanup(); }
});

async function failedStartupFixture() {
  const page = await models(undefined, sources);
  const error = new Error("QuotaExceededError: filesystem startup failed");
  page.fixture.fs.mkdirp = async () => { throw error; };
  Object.assign(page.fixture.fs, { state: { status: "failed", error } });
  const sandbox = new page.Sandbox("?mode=fast");
  try {
    sandbox.start();
    await turn();
    method<() => void>(sandbox, "terminalOpened")();
    await turn();
    return { page, sandbox };
  } catch (error) { await page.cleanup(); throw error; }
}

test("Retry reloads only a failed filesystem before any editor document exists", async () => {
  const { page, sandbox } = await failedStartupFixture();
  try {
    expect(sandbox.failure).toBe("storage");
    expect(sandbox.editor?.path).toBe("");
    expect(sandbox.status.text).toContain("Retry reloads this page");
    expect(page.storageEvents).toContain("recover");
    sandbox.restart();
    await turn();
    expect(page.boundary.location.reloads).toBe(1);
    expect(page.storageEvents.filter(event => event === "runtime")).toHaveLength(1);
  } finally { await page.cleanup(); }
});

test("terminal startup Retry keeps any editor text in the current page", async () => {
  const { page, sandbox } = await failedStartupFixture();
  try {
    const editor = sandbox.editor!;
    editor.setText("keep this text even before the first document opens");
    sandbox.restart();
    await turn();
    expect(page.boundary.location.reloads).toBe(0);
    expect(sandbox.editor).toBe(editor);
    expect(editor.view.state.doc.toString()).toContain("keep this text");
    expect(page.storageEvents.filter(event => event === "runtime")).toHaveLength(1);
  } finally { sandbox.editor?.discard(); await page.cleanup(); }
});

test("an engine download that finished with an error can be retried", async () => {
  let attempts = 0;
  const page = await models(undefined, sources, async () => {
    if (++attempts === 1) throw new Error("temporary download failure");
    return { module: new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])), size: 8, build: null };
  });
  const sandbox = new page.Sandbox("?mode=fast");
  try {
    await method<() => Promise<void>>(sandbox, "loadEngine")();
    await method<() => Promise<void>>(sandbox, "loadEngine")();
    expect(attempts).toBe(2);
    expect(page.loads).toHaveLength(2);
  } finally { await page.cleanup(); }
});

test("startup rejection cannot turn ownership loss into a storage retry", async () => {
  const page = await models(undefined, sources);
  page.fixture.fs.mkdirp = async () => {
    page.fixture.fs.ownershipLost = true;
    page.fixture.fs.onOwnershipLost?.();
    throw new Error("filesystem worker stopped");
  };
  const sandbox = new page.Sandbox("?mode=fast");
  try {
    sandbox.start();
    await turn();
    method<() => void>(sandbox, "terminalOpened")();
    await turn();
    expect(sandbox.failure).toBe("startup");
    expect(sandbox.status.text).toContain("no longer has the workspace open");
    expect(await page.renderSandbox(sandbox)).toContain(">Reload</button>");
    sandbox.restart();
    expect(page.boundary.location.reloads).toBe(1);
  } finally { await page.cleanup(); }
});

test("a workspace another tab owns stops startup with the busy message and Reload", async () => {
  const page = await models(undefined, sources);
  // The page's own Waffle class: scripts/ and web/ install separate copies, so a root import fails `instanceof`.
  const busy = new page.boundary.VfsError("WORKSPACE_BUSY", "indexeddb", "Workspace is open in another tab");
  page.fixture.fs.mkdirp = async () => { throw busy; };
  Object.assign(page.fixture.fs, { state: { status: "failed", error: busy } });
  const sandbox = new page.Sandbox("?mode=fast");
  try {
    sandbox.start();
    await turn();
    method<() => void>(sandbox, "terminalOpened")();
    await turn();
    expect(sandbox.failure).toBe("startup");
    expect(sandbox.unreadable).toBe(false);
    expect(sandbox.status.text).toContain("This workspace is open in another tab. Close it there, then reload.");
    expect(sandbox.serverState).toEqual({ state: "down", text: "workspace open in another tab · press Reload" });
    expect(page.storageEvents).not.toContain("recover");
  } finally { await page.cleanup(); }
});
