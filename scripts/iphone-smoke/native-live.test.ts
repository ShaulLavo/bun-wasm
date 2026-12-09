import { expect, test } from "bun:test";
import { frameworks, type Box, type Framework } from "../goals-matrix/catalog";
import { object } from "../goals-matrix/evidence";
import { tabBatch, tabMoreMenu, tabOverview, tabPage } from "../goals-matrix/iphone-tab-fixture";
import { counter, ownerNote, previewTexts, runNativeLiveCase, sandboxCaseURL, sandboxTitle, serverText, type Node } from "./native-live";

const site = "https://bun.waffleos.dev/";
const limits = { phaseMs: 2000, installMs: 2000, cleanupMs: 2000, pollMs: 1 };

function framework(id: string): Framework {
  const found = frameworks.find(item => item.id === id);
  if (!found) throw new Error(`Missing ${id}`);
  return found;
}

/** `owner` is the preview bar's note once the server is up: this tab's engine, or another tab. */
type Page = { server: string[]; status?: string; render: boolean; count: number; owner?: string };

/** The sandbox page as Safari's accessibility tree shows it: status line, preview bar, preview frame. */
function sandboxPage(id: string, page: Page, step: number): Node[] {
  const up = step >= page.server.length - 1;
  const nodes: Node[] = [
    { kind: "webview", index: 1, parentIndex: 0, label: sandboxTitle, ref: "e1" },
    // The editor shows the template's source, heading text included; it must not count as rendered.
    { kind: "text", index: 2, parentIndex: 1, label: `>${framework(id).text}</`, ref: "e2" },
    { kind: "other", index: 3, parentIndex: 1, label: "Preview, region", ref: "e3" },
    { kind: "text", index: 4, parentIndex: 3, label: page.server[Math.min(step, page.server.length - 1)], ref: "e4" },
  ];
  if (up && page.owner) nodes.push({ kind: "text", index: 7, parentIndex: 3, label: page.owner, ref: "e7" });
  if (page.status) nodes.push({ kind: "other", index: 5, parentIndex: 1, label: "application status", ref: "e5" }, { kind: "text", index: 6, parentIndex: 5, label: page.status, ref: "e6" });
  if (!page.render || !up) return nodes;
  nodes.push({ kind: "other", index: 10, parentIndex: 3, label: "App preview", ref: "e10" }, { kind: "other", index: 11, parentIndex: 10, label: "App preview", ref: "e11" },
    { kind: "text", index: 12, parentIndex: 11, label: framework(id).text, ref: "e12" });
  if (id === "hono") nodes.push({ kind: "button", index: 13, parentIndex: 11, label: "Increment", ref: "e13", enabled: true }, { kind: "other", index: 14, parentIndex: 11, label: `${page.count}, application status`, ref: "e14" });
  else nodes.push({ kind: "button", index: 13, parentIndex: 11, label: `count is ${page.count}`, ref: "e13", enabled: true });
  return nodes;
}

/** A scripted Safari: tab overview, More menu, and pages for tabs opened with a URL. */
type FakeOptions = {
  tabs?: string[]; openedElsewhere?: string; insertAt?: number; title?: string;
  /** `open` fails, and Safari adds the tab only at the next overview read. */
  lateOpen?: boolean;
  /** `open` fails and Safari never adds the tab. */
  lostOpen?: boolean;
  /** `open` fails, and Safari adds the tab at the first read this long after it. */
  landAfterMs?: number;
  /** The first read this long after `open` fails once. */
  failReadAfterMs?: number;
  /** After `open`, the ordinary group never shows as selected. */
  unselectedAfterOpen?: boolean;
};
function fakeSafari(id: string, page: Page, options: FakeOptions = {}) {
  const tabs = (options.tabs ?? ["Unrelated"]).slice();
  const commands: string[][] = [];
  let overview = false, menu = false, step = 0, pending = false, opened = false, landAt = Infinity, failAt = Infinity;
  const overviewSnapshot = () => {
    if (menu) return tabMoreMenu();
    if (!overview) return tabPage();
    const snapshot = tabOverview(tabs);
    if (opened && options.unselectedAfterOpen) for (const node of snapshot.nodes) if (node.identifier === "CapsuleTabGroup") node.selected = false;
    return snapshot;
  };
  const addCaseTab = () => {
    tabs.splice(options.insertAt ?? tabs.length, 0, options.title ?? sandboxTitle);
    if (options.openedElsewhere) tabs.push(options.openedElsewhere);
  };
  function press(input: Record<string, unknown>) {
    const ref = input.ref;
    if (ref === "@e101" && !overview) { menu = true; return; }
    if (ref === "@e4" && menu) { menu = false; overview = true; return; }
    if (ref === "@e100") { overview = false; return; }
    if (ref === "@e99") return;
    const match = /^@e(\d+)$/.exec(String(ref));
    const index = match ? (Number(match[1]) - 2) / 2 : -1;
    if (!overview || !Number.isInteger(index) || index < 0 || index >= tabs.length) throw new Error(`Unexpected press ${String(ref)}`);
    tabs.splice(index, 1);
  }
  const command = async (args: string[]): Promise<string> => {
    commands.push(args);
    if (args[0] === "open" && args.length === 3) {
      opened = true;
      overview = false;
      if (options.failReadAfterMs !== undefined) failAt = Date.now() + options.failReadAfterMs;
      if (options.lostOpen) throw new Error("open failed");
      if (options.landAfterMs !== undefined) { landAt = Date.now() + options.landAfterMs; throw new Error("open interrupted"); }
      if (options.lateOpen) { pending = true; throw new Error("open interrupted"); }
      addCaseTab();
      return "Opened";
    }
    if (args[0] === "open") return "Opened";
    if (args[0] === "batch" && pending) { pending = false; addCaseTab(); }
    if (args[0] === "batch" && Date.now() >= landAt) { landAt = Infinity; addCaseTab(); }
    if (args[0] === "batch" && Date.now() >= failAt) { failAt = Infinity; throw new Error("transient read failure"); }
    if (args[0] === "batch") {
      const steps = (JSON.parse(args[2]!) as unknown[]).map(object);
      for (const row of steps) if (row.command === "press") press(object(row.input));
      return tabBatch(overviewSnapshot(), steps.map(row => String(row.command)));
    }
    if (args[0] === "snapshot") return JSON.stringify({ success: true, data: { appBundleId: "com.apple.mobilesafari", nodes: sandboxPage(id, page, step++) } });
    if (args[0] === "press" && args[1] === "@e13") { page.count++; return JSON.stringify({ success: true, data: { ref: "e13" } }); }
    throw new Error(`Unexpected command ${args.join(" ")}`);
  };
  return { command, tabs, commands, inOverview: () => overview || menu };
}

const box = (id: string, engine = "browser"): Box => ({ framework: id, browser: "iphone-safari", engine } as Box);
const flow = ["installing dependencies…", "starting dev server…", "localhost:5173/"];
const served = (engine: string): Page => ({ server: flow, render: true, count: 0, owner: ownerNote(engine) });

test.each(["hono", "vite-react"])("a %s case passes on status, preview text and a native tap, then closes only its own tab", async id => {
  const safari = fakeSafari(id, served("browser"), { tabs: [sandboxTitle, "Unrelated"] });
  const result = await runNativeLiveCase(safari.command, { box: box(id), framework: framework(id), url: sandboxCaseURL(site, framework(id), "browser") }, limits);
  expect(result.status, JSON.stringify(result.failures)).toBe("pass");
  expect(result.phases.map((phase): string[] => [phase.phase, phase.status])).toEqual(["startup", "install", "dev", "render", "click", "cleanup"].map(phase => [phase, "pass"]));
  expect(object(result.phases[4]!.status === "pass" ? result.phases[4]!.evidence : {})).toMatchObject({ trusted: true, after: id === "hono" ? "1" : "count is 1" });
  // A sandbox tab left by an earlier run keeps its place; only the case's newest tab closes.
  expect(safari.tabs).toEqual([sandboxTitle, "Unrelated"]);
  expect(safari.commands.find(args => args.length === 3 && args[0] === "open")).toEqual(["open", "com.apple.mobilesafari", `${site}?template=${id}&engine=browser`]);
});

test("the editor's copy of the heading never counts as a render", async () => {
  const safari = fakeSafari("hono", { ...served("browser"), render: false });
  const result = await runNativeLiveCase(safari.command, { box: box("hono"), framework: framework("hono"), url: site }, limits);
  expect(result.failures[0]?.phase).toBe("render");
  expect(result.phases.map(phase => phase.phase)).toEqual(["startup", "install", "dev", "render", "cleanup"]);
  expect(result.cleanup?.status).toBe("pass");
  expect(safari.tabs).toEqual(["Unrelated"]);
});

test("a sandbox error status stops the case and still closes its tab", async () => {
  const safari = fakeSafari("vite-react", { server: ["installing dependencies…"], status: "preview failed to load · press Restart", render: false, count: 0 });
  const result = await runNativeLiveCase(safari.command, { box: box("vite-react"), framework: framework("vite-react"), url: site }, limits);
  expect(result.failures[0]).toMatchObject({ phase: "startup", error: expect.stringContaining("preview failed to load") });
  expect(safari.tabs).toEqual(["Unrelated"]);
});

test("cleanup refuses to close anything when the newest tab is not the case's", async () => {
  const safari = fakeSafari("hono", served("browser"), { openedElsewhere: "Someone else" });
  const result = await runNativeLiveCase(safari.command, { box: box("hono"), framework: framework("hono"), url: site }, limits);
  expect(result.cleanup).toMatchObject({ status: "fail", error: expect.stringContaining("Cannot identify the case's Safari tab") });
  expect(result.status).toBe("fail");
  expect(safari.tabs).toEqual(["Unrelated", sandboxTitle, "Someone else"]);
});

test("snapshot readers stay inside the preview bar and the preview frame", () => {
  const nodes = sandboxPage("hono", served("browser"), 2);
  expect(serverText(nodes)).toBe("localhost:5173/");
  expect(previewTexts(nodes)).toContain("Hello from hono");
  expect(previewTexts(nodes)).not.toContain(">Hello from hono</");
  expect(counter(nodes, 0)?.text).toBe("0");
  expect(counter(nodes, 1)).toBeUndefined();
  expect(counter(sandboxPage("vite-react", { server: flow, render: true, count: 1 }, 2), 1)?.text).toBe("count is 1");
});

test("a QuickJS case showing the dev server of a retained Browser tab fails at dev", async () => {
  const safari = fakeSafari("vite-react", { ...served("quickjs"), owner: "served by another tab" }, { tabs: [sandboxTitle, "Unrelated"] });
  const result = await runNativeLiveCase(safari.command, { box: box("vite-react", "quickjs"), framework: framework("vite-react"), url: sandboxCaseURL(site, framework("vite-react"), "quickjs") }, limits);
  expect(result.failures[0]?.phase).toBe("dev");
  expect(safari.tabs).toEqual([sandboxTitle, "Unrelated"]);
});

test("a case passes only on the engine it asked for", async () => {
  const wrong = fakeSafari("vite-react", served("browser"));
  const result = await runNativeLiveCase(wrong.command, { box: box("vite-react", "quickjs"), framework: framework("vite-react"), url: site }, limits);
  expect(result.failures[0]?.phase).toBe("dev");
  const right = fakeSafari("vite-react", served("quickjs"));
  expect((await runNativeLiveCase(right.command, { box: box("vite-react", "quickjs"), framework: framework("vite-react"), url: site }, limits)).status).toBe("pass");
});

test("the case refuses to start when the newest tab already has the sandbox's title", async () => {
  const safari = fakeSafari("hono", served("browser"), { tabs: ["Unrelated", sandboxTitle] });
  const result = await runNativeLiveCase(safari.command, { box: box("hono"), framework: framework("hono"), url: site }, limits);
  expect(result.failures[0]).toMatchObject({ phase: "startup", error: expect.stringContaining("already") });
  expect(safari.commands.some(args => args.length === 3 && args[0] === "open")).toBe(false);
  expect(result.cleanup?.status).toBe("pass");
  expect(safari.tabs).toEqual(["Unrelated", sandboxTitle]);
  expect(safari.inOverview()).toBe(false);
});

test("a tab Safari did not add at the end is never closed, and the overview still closes", async () => {
  const safari = fakeSafari("hono", served("browser"), { tabs: ["Unrelated"], insertAt: 0 });
  const result = await runNativeLiveCase(safari.command, { box: box("hono"), framework: framework("hono"), url: site }, limits);
  expect(result.cleanup).toMatchObject({ status: "fail", error: expect.stringContaining("Cannot identify the case's Safari tab") });
  expect(safari.tabs).toEqual([sandboxTitle, "Unrelated"]);
  expect(safari.inOverview()).toBe(false);
});

test("a case tab whose page failed to load still closes", async () => {
  const safari = fakeSafari("hono", { server: ["installing dependencies…"], status: "startup failed · press Reload", render: false, count: 0 }, { tabs: [sandboxTitle, "Unrelated"], title: "Failed to open page" });
  const result = await runNativeLiveCase(safari.command, { box: box("hono"), framework: framework("hono"), url: site }, limits);
  expect(result.failures[0]?.phase).toBe("startup");
  expect(result.cleanup).toMatchObject({ status: "pass", evidence: { tabClosed: "Failed to open page" } });
  expect(safari.tabs).toEqual([sandboxTitle, "Unrelated"]);
});

test("cleanup waits for a tab whose interrupted open lands late, then closes it", async () => {
  const safari = fakeSafari("hono", served("browser"), { tabs: [sandboxTitle, "Unrelated"], lateOpen: true });
  const result = await runNativeLiveCase(safari.command, { box: box("hono"), framework: framework("hono"), url: site }, limits);
  expect(result.failures[0]?.phase).toBe("startup");
  expect(result.cleanup).toMatchObject({ status: "pass", evidence: { tabClosed: sandboxTitle } });
  expect(safari.tabs).toEqual([sandboxTitle, "Unrelated"]);
});

test("a tab group that cannot be selected at cleanup still leaves the overview", async () => {
  const safari = fakeSafari("hono", served("browser"), { unselectedAfterOpen: true });
  const result = await runNativeLiveCase(safari.command, { box: box("hono"), framework: framework("hono"), url: site }, limits);
  expect(result.cleanup?.status).toBe("fail");
  expect(safari.inOverview()).toBe(false);
});

test("the owner note counts only in the sandbox's bar, never inside the app's frame", async () => {
  const page = { ...served("quickjs"), owner: "served by another tab" };
  const nodes = sandboxPage("vite-react", page, 2);
  nodes.push({ kind: "text", index: 20, parentIndex: 11, label: ownerNote("quickjs"), ref: "e20" });
  expect(previewTexts(nodes)).toContain(ownerNote("quickjs"));
  const safari = fakeSafari("vite-react", page);
  const command = async (args: string[]) => args[0] === "snapshot" ? JSON.stringify({ success: true, data: { appBundleId: "com.apple.mobilesafari", nodes } }) : safari.command(args);
  const result = await runNativeLiveCase(command, { box: box("vite-react", "quickjs"), framework: framework("vite-react"), url: site }, limits);
  expect(result.failures[0]?.phase).toBe("dev");
});

test("a dispatched open that never adds a tab fails cleanup but still leaves the overview", async () => {
  const safari = fakeSafari("hono", served("browser"), { lostOpen: true });
  const result = await runNativeLiveCase(safari.command, { box: box("hono"), framework: framework("hono"), url: site }, { ...limits, pollMs: 50 });
  expect(result.cleanup).toMatchObject({ status: "fail", error: expect.stringContaining("never appeared") });
  expect(safari.tabs).toEqual(["Unrelated"]);
  expect(safari.inOverview()).toBe(false);
});

test("a tab that lands after cleanup stopped waiting is still closed when the next read shows it", async () => {
  // Cleanup waits a quarter of its 8 s (2 s), polling each second; the tab lands at 1.5 s, between the last poll and the recovery read.
  const safari = fakeSafari("hono", served("browser"), { landAfterMs: 1500 });
  const result = await runNativeLiveCase(safari.command, { box: box("hono"), framework: framework("hono"), url: site }, { ...limits, cleanupMs: 8000, pollMs: 1000 });
  expect(result.cleanup).toMatchObject({ status: "fail", error: expect.stringContaining("never appeared") });
  expect(safari.tabs).toEqual(["Unrelated"]);
  expect(safari.inOverview()).toBe(false);
});

test("a failed recovery read still leaves the overview", async () => {
  // The wait gives up at 2 s; the recovery read right after it fails once.
  const safari = fakeSafari("hono", served("browser"), { lostOpen: true, failReadAfterMs: 1500 });
  const result = await runNativeLiveCase(safari.command, { box: box("hono"), framework: framework("hono"), url: site }, { ...limits, cleanupMs: 8000, pollMs: 1000 });
  expect(result.cleanup?.status).toBe("fail");
  expect(safari.inOverview()).toBe(false);
});
