import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(process.argv[2]!);
const report = process.env.RELOAD_OUTPUT ?? import.meta.dir;
const playwright = process.env.RELOAD_PLAYWRIGHT ?? "/work/projects/bun-wasm/node_modules/playwright";
const original = readFileSync(root + "/scripts/goals-matrix/iphone-browser.test.ts", "utf8");
const imports = original.slice(0, original.indexOf("function counterResponse"));
const ready = original.slice(original.indexOf("async function waitReady"), original.indexOf('test("the observer'));
let body = original.slice(original.indexOf("function reloadingHtml"));
const replacements: [string, string][] = [
  ['const bus = new IphoneBus("/__goals_iphone/" + "d".repeat(64));', 'const bus = instrumentBus(new IphoneBus("/__goals_iphone/" + "d".repeat(64)));'],
  ['const restore = observeIphoneOrigins(bus, control.url.origin);', 'own("control", () => control.stop(true));\n  const restore = observeIphoneOrigins(bus, control.url.origin);\n  own("restore", restore);'],
  ['const origins = new LoopbackPreviewOrigins();', 'const origins = new LoopbackPreviewOrigins();\n  own("origins", () => origins.close());'],
  ['ownerOrigin = owner.url.origin;', 'own("owner", () => owner.stop(true));\n  record("servers", { owner: owner.url.href, control: control.url.href });\n  ownerOrigin = owner.url.origin;'],
  ['browser = await engine.launch({ headless: true });', 'mark("launch:" + engine.name());\n    browser = trackBrowser(await engine.launch({ headless: true }));\n    mark("bind");'],
  ['const page = await browser.newPage();', 'mark("new-page");\n    const page = trackPage(await browser.newPage());\n    mark("goto");'],
  ['await waitReady(bus, "host");', 'mark("host-ready");\n    await waitReady(bus, "host");\n    mark("present-preview");'],
  ['await waitReady(bus, "preview");', 'mark("preview-ready");\n    await waitReady(bus, "preview");\n    mark("queue-read");'],
  ['await delivered;', 'mark("delivery-ack");\n    await delivered;\n    mark("revision-change");'],
  ['expect(await pending).toBe("revision 2");', 'mark("pending-result");\n    const raw = await pending;\n    record("qualification:raw", { raw, before, after: bus.state("preview") });\n    expect(raw).toBe("revision 2");'],
  ['observedPoll.mockRestore();', 'mark("finally");\n    observedPoll.mockRestore();'],
];
for (const [from, to] of replacements) {
  if (!body.includes(from)) throw new Error("Missing diagnostic anchor: " + from);
  body = body.replace(from, to);
}
const rewrittenImports = imports.replaceAll('from "playwright"', 'from ' + JSON.stringify(playwright)).replace(/from "(\.\.?\/[^\"]+)"/g, (_match, path: string) => 'from ' + JSON.stringify(resolve(root, "scripts/goals-matrix", path)));
const preceding = process.argv.includes("--full") ? original.slice(original.indexOf("function counterResponse"), original.indexOf("function reloadingHtml")).replace('new URL("../../web/src/sw.ts", import.meta.url)', 'new URL(' + JSON.stringify("file://" + root + "/web/src/sw.ts") + ')') : ready;
writeFileSync(report + "/actual-case.test.ts", rewrittenImports + '\nimport { record, mark, own, instrumentBus, trackBrowser, trackPage } from "./diagnostics";\n' + preceding + body);
writeFileSync(report + "/source.json", JSON.stringify({ root, testedMerge: "e1129d04a9e3afb522213b492c5a254228dd4418", sha256: new Bun.CryptoHasher("sha256").update(original).digest("hex"), replacements }, null, 2));
