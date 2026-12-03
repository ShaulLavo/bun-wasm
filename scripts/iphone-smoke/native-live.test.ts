import { expect, test } from "bun:test";
import { frameworks, type Box, type Framework } from "../goals-matrix/catalog";
import { object } from "../goals-matrix/evidence";
import { tabBatch, tabMoreMenu, tabOverview, tabPage } from "../goals-matrix/iphone-tab-fixture";
import { counter, previewTexts, runNativeLiveCase, sandboxCaseURL, sandboxTitle, serverText, type Node } from "./native-live";

const site = "https://bun.shaulavo.dev/";
const limits = { phaseMs: 2000, installMs: 2000, cleanupMs: 2000, pollMs: 1 };

function framework(id: string): Framework {
  const found = frameworks.find(item => item.id === id);
  if (!found) throw new Error(`Missing ${id}`);
  return found;
}

type Page = { server: string[]; status?: string; render: boolean; count: number };

/** The sandbox page as Safari's accessibility tree shows it: status line, preview bar, preview frame. */
function sandboxPage(id: string, page: Page, step: number): Node[] {
  const nodes: Node[] = [
    { kind: "webview", index: 1, parentIndex: 0, label: sandboxTitle, ref: "e1" },
    // The editor shows the template's source, heading text included; it must not count as rendered.
    { kind: "text", index: 2, parentIndex: 1, label: `>${framework(id).text}</`, ref: "e2" },
    { kind: "other", index: 3, parentIndex: 1, label: "Preview, region", ref: "e3" },
    { kind: "text", index: 4, parentIndex: 3, label: page.server[Math.min(step, page.server.length - 1)], ref: "e4" },
  ];
  if (page.status) nodes.push({ kind: "other", index: 5, parentIndex: 1, label: "application status", ref: "e5" }, { kind: "text", index: 6, parentIndex: 5, label: page.status, ref: "e6" });
  if (!page.render || step < page.server.length - 1) return nodes;
  nodes.push({ kind: "other", index: 10, parentIndex: 3, label: "App preview", ref: "e10" }, { kind: "other", index: 11, parentIndex: 10, label: "App preview", ref: "e11" },
    { kind: "text", index: 12, parentIndex: 11, label: framework(id).text, ref: "e12" });
  if (id === "hono") nodes.push({ kind: "button", index: 13, parentIndex: 11, label: "Increment", ref: "e13", enabled: true }, { kind: "other", index: 14, parentIndex: 11, label: `${page.count}, application status`, ref: "e14" });
  else nodes.push({ kind: "button", index: 13, parentIndex: 11, label: `count is ${page.count}`, ref: "e13", enabled: true });
  return nodes;
}

/** A scripted Safari: tab overview, More menu, and pages for tabs opened with a URL. */
function fakeSafari(id: string, page: Page, options: { tabs?: string[]; openedElsewhere?: string } = {}) {
  const tabs = (options.tabs ?? ["Unrelated"]).slice();
  const commands: string[][] = [];
  let overview = false, menu = false, step = 0;
  const overviewSnapshot = () => {
    if (menu) return tabMoreMenu();
    return overview ? tabOverview(tabs) : tabPage();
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
      tabs.push(sandboxTitle);
      if (options.openedElsewhere) tabs.push(options.openedElsewhere);
      overview = false;
      return "Opened";
    }
    if (args[0] === "open") return "Opened";
    if (args[0] === "batch") {
      const steps = (JSON.parse(args[2]!) as unknown[]).map(object);
      for (const row of steps) if (row.command === "press") press(object(row.input));
      return tabBatch(overviewSnapshot(), steps.map(row => String(row.command)));
    }
    if (args[0] === "snapshot") return JSON.stringify({ success: true, data: { appBundleId: "com.apple.mobilesafari", nodes: sandboxPage(id, page, step++) } });
    if (args[0] === "press" && args[1] === "@e13") { page.count++; return JSON.stringify({ success: true, data: { ref: "e13" } }); }
    throw new Error(`Unexpected command ${args.join(" ")}`);
  };
  return { command, tabs, commands };
}

const box = (id: string, engine = "browser"): Box => ({ framework: id, browser: "iphone-safari", engine } as Box);
const flow = ["installing dependencies…", "starting dev server…", "localhost:5173/"];

test.each(["hono", "vite-react"])("a %s case passes on status, preview text and a native tap, then closes only its own tab", async id => {
  const safari = fakeSafari(id, { server: flow, render: true, count: 0 }, { tabs: [sandboxTitle, "Unrelated"] });
  const result = await runNativeLiveCase(safari.command, { box: box(id), framework: framework(id), url: sandboxCaseURL(site, framework(id), "browser") }, limits);
  expect(result.status, JSON.stringify(result.failures)).toBe("pass");
  expect(result.phases.map((phase): string[] => [phase.phase, phase.status])).toEqual(["startup", "install", "dev", "render", "click", "cleanup"].map(phase => [phase, "pass"]));
  expect(object(result.phases[4]!.status === "pass" ? result.phases[4]!.evidence : {})).toMatchObject({ trusted: true, after: id === "hono" ? "1" : "count is 1" });
  // A sandbox tab left by an earlier run keeps its place; only the case's newest tab closes.
  expect(safari.tabs).toEqual([sandboxTitle, "Unrelated"]);
  expect(safari.commands.find(args => args.length === 3 && args[0] === "open")).toEqual(["open", "com.apple.mobilesafari", `${site}?template=${id}&engine=browser`]);
});

test("the editor's copy of the heading never counts as a render", async () => {
  const safari = fakeSafari("hono", { server: flow, render: false, count: 0 });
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
  const safari = fakeSafari("hono", { server: flow, render: true, count: 0 }, { openedElsewhere: "Someone else" });
  const result = await runNativeLiveCase(safari.command, { box: box("hono"), framework: framework("hono"), url: site }, limits);
  expect(result.cleanup).toMatchObject({ status: "fail", error: expect.stringContaining("Cannot identify the case's Safari tab") });
  expect(result.status).toBe("fail");
  expect(safari.tabs).toEqual(["Unrelated", sandboxTitle, "Someone else"]);
});

test("snapshot readers stay inside the preview bar and the preview frame", () => {
  const nodes = sandboxPage("hono", { server: flow, render: true, count: 0 }, 2);
  expect(serverText(nodes)).toBe("localhost:5173/");
  expect(previewTexts(nodes)).toContain("Hello from hono");
  expect(previewTexts(nodes)).not.toContain(">Hello from hono</");
  expect(counter(nodes, 0)?.text).toBe("0");
  expect(counter(nodes, 1)).toBeUndefined();
  expect(counter(sandboxPage("vite-react", { server: flow, render: true, count: 1 }, 2), 1)?.text).toBe("count is 1");
});
