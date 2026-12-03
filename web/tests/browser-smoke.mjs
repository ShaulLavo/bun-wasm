// Headless, artifact-free browser gate. Run with `bun run test:browser` in web/.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { browserTestRun } from "./browser-test-run.ts";

const run = browserTestRun("Browser smoke");

try {
  // All generated files and the browser profile are task-owned and removed in finally.
  // Created synchronously, so no signal can arrive between creation and registration.
  const scratch = run.scratch = mkdtempSync(fileURLToPath(new URL("../node_modules/.browser-smoke-", import.meta.url)));
  // The page owns Waffle's real filesystem kernel worker and hands the smoke worker a connection.
  const bundle = await Bun.build({
    entrypoints: ["./browser-smoke-main.ts", "./browser-smoke-worker.ts", "../src/fs-worker.ts"].map(path => fileURLToPath(new URL(path, import.meta.url))),
    target: "browser", format: "esm", write: false, naming: "[name].js",
  });
  assert.equal(bundle.success, true, bundle.logs.map(String).join("\n"));
  const scripts = new Map(await Promise.all(bundle.outputs.map(async output => [`/${output.path.split("/").at(-1)}`, await output.text()])));
  const server = run.server = Bun.serve({
    hostname: "127.0.0.1", port: Number(process.env.SMOKE_PORT ?? 4179),
    fetch(request) {
      const path = new URL(request.url).pathname;
      const headers = {
        "Cross-Origin-Opener-Policy": "same-origin",
        "Cross-Origin-Embedder-Policy": "require-corp",
        "Content-Type": scripts.has(path) ? "text/javascript" : "text/html",
      };
      if (path === "/favicon.ico") return new Response(null, { status: 204, headers });
      if (scripts.has(path)) return new Response(scripts.get(path), { headers });
      if (path !== "/") return new Response("Not found", { status: 404, headers });
      return new Response('<!doctype html><title>Browser host smoke</title><script type="module" src="/browser-smoke-main.js"></script>', { headers });
    },
  });
  run.browserLaunch = chromium.launch({
    headless: true,
    handleSIGINT: false, handleSIGTERM: false,
    timeout: 30_000,
    executablePath: process.env.CHROMIUM_EXECUTABLE_PATH || undefined,
    downloadsPath: join(scratch, "downloads"),
    tracesDir: join(scratch, "traces"),
  });
  const browser = await run.browserLaunch;
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
  await page.goto(`http://127.0.0.1:${server.port}/`, { waitUntil: "load" });
  await page.waitForFunction(() => Reflect.get(globalThis, "smokeResult"), undefined, { timeout: 20_000 });
  const result = await page.evaluate(() => Reflect.get(globalThis, "smokeResult"));
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(result.checks, ["native memory views", "fallback memory views", "unbounded memory views"]);
  assert.deepEqual(errors, []);
  console.log(`Chromium ${browser.version()}: ${result.checks.join(", ")}; WASI stdout, memory growth, kernel file read, preopen confinement, descriptor rights, isolated worker passed`);
} finally {
  await run.finish();
}
