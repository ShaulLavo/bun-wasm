// Driver: builds the page, serves it cross-origin isolated, runs guest cases in headless Chromium.
// bun web/tests/wisp-qual/run.ts --wasm ABS --lab ABS --pg-modules ABS --output ABS [case...]
import { mkdtemp, readdir, rm, writeFile, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { chromium } from "playwright";
import { buildBrowserEntries } from "../../../scripts/browser-build.ts";

const args = new Map<string, string>(); const cases: string[] = [];
for (let i = 2; i < process.argv.length; i++) { const a = process.argv[i]!; if (a.startsWith("--")) args.set(a, process.argv[++i]!); else cases.push(a); }
const root = resolve(import.meta.dir, "../../..");
const wasm = args.get("--wasm")!, lab = args.get("--lab")!, pgModules = args.get("--pg-modules")!, output = args.get("--output")!;
const port = 43901;
const origin = `http://127.0.0.1:${port}`;
const headers = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp", "Cache-Control": "no-store" };
async function walk(dir: string, prefix = ""): Promise<string[]> { let r: string[] = []; for (const e of await readdir(join(dir, prefix), { withFileTypes: true })) { const p = join(prefix, e.name); if (e.isDirectory()) r = r.concat(await walk(dir, p)); else if (e.isFile()) r.push(p); } return r; }
const scratch = await mkdtemp("/work/tmp/wisp-qual-page-");
let server: ReturnType<typeof Bun.serve> | undefined; let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
try {
  await mkdir(output, { recursive: true });
  await buildBrowserEntries([join(root, "web/tests/wisp-qual/page.ts"), join(root, "web/src/worker.ts"), join(root, "web/src/fs-worker.ts"), join(root, "web/src/notification-worker.ts")], scratch, { runtimeWorker: true });
  await writeFile(join(scratch, "index.html"), '<!doctype html><title>Wisp qualification</title><script type="module" src="/page.js"></script>');
  const sha256 = createHash("sha256").update(new Uint8Array(await Bun.file(wasm).arrayBuffer())).digest("hex");
  const asset = { kind: "single", core: { url: `${origin}/guest.wasm`, sha256, bytes: Bun.file(wasm).size } };
  const password = (await Bun.file(join(lab, "conf/password")).text()).trim();
  const pgSeeds = (await walk(pgModules)).map((p) => [`node_modules/${p}`, join(pgModules, p)] as const);
  const seedMap = new Map<string, string>([["ca.pem", join(lab, "certs/ca.crt")], ["guest-pg.ts", join(root, "web/tests/wisp-qual/guest-pg.ts")], ["guest-net.ts", join(root, "web/tests/wisp-qual/guest-net.ts")], ...pgSeeds]);
  const configs: Record<string, object> = {
    pg: { script: "guest-pg.ts", seeds: ["ca.pem", "guest-pg.ts", ...pgSeeds.map(([k]) => k)], deadlineMs: 240_000 },
    "pg-wide": { script: "guest-pg.ts", seeds: ["ca.pem", "guest-pg.ts", ...pgSeeds.map(([k]) => k)], deadlineMs: 240_000, receiveBytes: 64 * 1024 * 1024 },
    net: { script: "guest-net.ts", seeds: ["ca.pem", "guest-net.ts"], deadlineMs: 400_000 },
    "net-wide": { script: "guest-net.ts", seeds: ["ca.pem", "guest-net.ts"], deadlineMs: 400_000, receiveBytes: 64 * 1024 * 1024 },
  };
  const files = new Map((await walk(scratch)).map((p) => [`/${p}`, join(scratch, p)]));
  files.set("/", join(scratch, "index.html")); files.set("/guest.wasm", wasm);
  server = Bun.serve({ hostname: "127.0.0.1", port, fetch(req) {
    const path = new URL(req.url).pathname;
    if (path.startsWith("/config/")) { const c = configs[path.slice(8)]; return c ? Response.json({ ...c, asset, wispUrl: "ws://127.0.0.1:47101/wisp/", wispPassword: password, pgPassword: password }, { headers }) : new Response(null, { status: 404 }); }
    const file = path.startsWith("/seed/") ? seedMap.get(path.slice(6)) : files.get(path);
    return file ? new Response(Bun.file(file), { headers }) : new Response(null, { status: 404 });
  } });
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  const consoleLines: string[] = []; page.on("console", (m) => { if (consoleLines.length < 400) consoleLines.push(`${m.type()}: ${m.text()}`.slice(0, 400)); });
  await page.goto(origin);
  await page.waitForFunction(() => !!Reflect.get(globalThis, "wispQual"), null, { timeout: 60_000 });
  const ua = await page.evaluate(() => navigator.userAgent);
  for (const name of cases) {
    const t0 = Date.now();
    const result = await page.evaluate((n) => Reflect.get(globalThis, "wispQual").runCase(n), name);
    const redacted = JSON.stringify({ case: name, userAgent: ua, guestSha256: sha256, wallMs: Date.now() - t0, ...result }, null, 2).split(password).join("[redacted]");
    await writeFile(join(output, `${name}.json`), redacted + "\n");
    console.log(`${name}: ${redacted.length} bytes -> ${join(output, `${name}.json`)}`);
  }
  await writeFile(join(output, "console.txt"), consoleLines.join("\n").split(password).join("[redacted]"));
} finally {
  await browser?.close().catch(() => {});
  server?.stop(true);
  await rm(scratch, { recursive: true, force: true });
}
