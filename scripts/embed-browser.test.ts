import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { gunzipSync } from "node:zlib";
import { Worker } from "node:worker_threads";
import { chromium, webkit, type Browser, type BrowserType, type Page } from "playwright";
import { buildBrowserEntries } from "./browser-build";
import { verifySite } from "./browser-guest-site";
import { packageFixture, tarEntry } from "../tests/install/registry.mjs";
import type { WatchdogMessage, WatchdogReply } from "./embed-browser-watchdog";

// Runs the embed guide's example (tests/embed/main.ts) in a real browser against the real guest.
// The limit only catches a hang.
const TEST_LIMIT_MS = 240_000;
/** Bun abandons a test at its limit, so a hang anywhere is reported this long before it. */
const REPORT_MARGIN_MS = 15_000;
setDefaultTimeout(TEST_LIMIT_MS);

const root = resolve(import.meta.dir, "..");
const browsers: Record<string, BrowserType> = { chromium, webkit };

/** CI passes the commit's browser-guest site; a local run uses dist/bun-browser.wasm. */
function guestBytes(): Uint8Array<ArrayBuffer> {
  const site = process.env.BUN_WASM_BROWSER_SITE;
  if (process.env.CI && !site) throw new Error("CI must provide the existing browser-guest site");
  if (!site) return new Uint8Array(readFileSync(process.env.BUN_WASM_TEST_BROWSER_WASM ?? join(root, "dist/bun-browser.wasm")));
  verifySite(resolve(site));
  return new Uint8Array(gunzipSync(readFileSync(join(site, "site/bun-browser.wasm.gz"))));
}

function pmBytes(): Uint8Array<ArrayBuffer> {
  const site = process.env.BUN_WASM_BROWSER_SITE;
  if (!site) return new Uint8Array(readFileSync(process.env.BUN_WASM_TEST_PM_WASM ?? join(root, "dist/bun-pm.wasm")));
  return new Uint8Array(gunzipSync(readFileSync(join(site, "site/bun-pm.wasm.gz"))));
}

/** The page imports only package exports. Its workers are the files those exports re-export. */
async function bundle(out: string): Promise<void> {
  await buildBrowserEntries([
    join(root, "tests/embed/main.ts"),
    join(root, "web/src/worker.ts"),
    join(root, "web/src/notification-worker.ts"),
    join(root, "web/src/fs-worker.ts"),
  ], out, { runtimeWorker: true });
  await Bun.write(join(out, "index.html"), '<!doctype html><script type="module" src="/main.js"></script>');
}

function serve(out: string, guest: Uint8Array<ArrayBuffer>, pm: Uint8Array<ArrayBuffer>) {
  const headers = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp", "Cache-Control": "no-store" };
  const pmSha256 = new Bun.CryptoHasher("sha256").update(pm).digest("hex");
  const asset = {
    kind: "single",
    core: { url: "/guest.wasm", bytes: guest.length, sha256: new Bun.CryptoHasher("sha256").update(guest).digest("hex") },
    pm: { url: "/bun-pm.wasm", bytes: pm.length, sha256: pmSha256 },
  };
  const verifiedPm = { url: "/verified/bun-pm.wasm", bytes: pm.length, sha256: pmSha256 };
  const rewrittenPkg = packageFixture("rewritten-pkg", "1.0.0");
  const reviewTool = packageFixture("review-tool", "1.0.0", { bin: { "review-tool": "bin.js" } }, undefined, [
    tarEntry("package/bin.js", "#!/usr/bin/env bun\nconsole.log('review-tool-ok');\n"),
  ]);
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const url = new URL(request.url);
    const { pathname } = url;
    if (pathname === "/guest.json") return Response.json(asset, { headers });
    if (pathname === "/verified-pm.json") return Response.json(verifiedPm, { headers });
    if (pathname === "/guest.wasm" || pathname === "/mirror/guest.wasm") {
      return new Response(guest, { headers: { ...headers, "Content-Type": "application/wasm" } });
    }
    if (pathname === "/bun-pm.wasm" || pathname === "/verified/bun-pm.wasm") {
      return new Response(pm, { headers: { ...headers, "Content-Type": "application/wasm" } });
    }
    if (pathname === "/missing.tgz") return new Response(null, { status: 404, headers });
    if (pathname === "/tarballs/rewritten.tgz") return new Response(rewrittenPkg.archive, { headers: { ...headers, "Content-Type": "application/gzip" } });
    if (pathname === "/registry/review-tool") {
      return Response.json({
        name: "review-tool",
        "dist-tags": { latest: "1.0.0" },
        versions: {
          "1.0.0": {
            ...reviewTool.manifest,
            dist: { tarball: `${url.origin}/registry/review-tool/-/review-tool-1.0.0.tgz`, integrity: reviewTool.integrity },
          },
        },
      }, { headers });
    }
    if (pathname === "/registry/review-tool/-/review-tool-1.0.0.tgz") {
      return new Response(reviewTool.archive, { headers: { ...headers, "Content-Type": "application/gzip" } });
    }
    const path = resolve(out, `.${pathname === "/" ? "/index.html" : pathname}`);
    if (!path.startsWith(out + sep) || !await Bun.file(path).exists()) return new Response(null, { status: 404, headers });
    return new Response(Bun.file(path), { headers });
  } });
  return server;
}

/**
 * Tracks the test's phase and the page's and its workers' latest console lines, including the
 * step markers tests/embed/main.ts logs. A watchdog thread holds them and prints them once: if the
 * test is still running near its limit, or when it fails. The watchdog does not rely on this
 * thread, which synchronous setup can block, or on Playwright, whose timeouts can stay pending
 * while a renderer is blocked.
 */
function progressReport(test: string, watchdog: Worker) {
  const id = crypto.randomUUID();
  const started = Date.now();
  let exited = false;
  watchdog.once("exit", () => {
    exited = true;
  });
  const send = (message: WatchdogMessage) => watchdog.postMessage(message);
  send({ kind: "start", id, test, at: started, reportAt: started + TEST_LIMIT_MS - REPORT_MARGIN_MS });
  return {
    enter(name: string) {
      send({ kind: "phase", name, at: Date.now() });
    },
    watch(page: Page) {
      const record = (source: string, text: string) => send({ kind: "line", text: `+${Date.now() - started}ms ${source}: ${text}` });
      page.on("console", message => {
        const worker = message.worker();
        record(worker ? `worker ${new URL(worker.url()).pathname}` : "page", message.text());
      });
      page.on("crash", () => record("page", "crashed"));
    },
    /** Resolves once this test's watchdog has printed the report, or had already, or has stopped. */
    async fail() {
      if (exited) return;
      const answered = Promise.withResolvers<void>();
      const onReply = (reply: WatchdogReply) => {
        if (reply.kind === "reported" && reply.id === id) answered.resolve();
      };
      watchdog.on("message", onReply);
      watchdog.once("exit", () => answered.resolve());
      send({ kind: "fail", id, at: Date.now() });
      await answered.promise;
      watchdog.off("message", onReply);
    },
  };
}

type ProgressReport = ReturnType<typeof progressReport>;

/**
 * The running test's watchdog. It starts before the test, outside the test's time limit, so its
 * startup cannot delay the report. Bun runs afterEach even for a test it timed out, whose finally
 * never runs, so a watchdog never outlives its test.
 */
let testWatchdog: Worker | undefined;
beforeEach(async () => {
  testWatchdog = new Worker(new URL("./embed-browser-watchdog.ts", import.meta.url));
  testWatchdog.unref();
  await once(testWatchdog, "message");
});
afterEach(async () => {
  await testWatchdog?.terminate();
  testWatchdog = undefined;
});

/** Runs the embed page in one browser, reporting each phase. A failure is reported before the browser closes. */
async function runEmbedPage(type: BrowserType, report: ProgressReport): Promise<void> {
  const scratch = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "bun-wasm-embed-"));
  let server: ReturnType<typeof serve> | undefined;
  let browser: Browser | undefined;
  try {
    report.enter("launch");
    browser = await type.launch({ headless: true });
    report.enter("reading and verifying the guest");
    const guest = guestBytes();
    const pm = pmBytes();
    report.enter("bundle");
    await bundle(scratch);
    server = serve(scratch, guest, pm);
    report.enter("newPage");
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    report.watch(page);
    report.enter("goto");
    await page.goto(`http://127.0.0.1:${server.port}/`);
    report.enter("the page's scenarios");
    await page.waitForFunction(() => Reflect.get(globalThis, "embedResult"), undefined, { timeout: 200_000 });
    report.enter("checking the result");
    const result = await page.evaluate(() => Reflect.get(globalThis, "embedResult"));
    expect(result.ok, result.error).toBe(true);
    expect(result.example.exitCode).toBe(0);
    expect(result.example.stdout).toMatch(/^\d+\.\d+\.\d+\n$/);
    expect(result.inspected).toEqual({ exitCode: 0, stdout: "{\n  a: 1,\n}\nfalse\n", stderr: "[ true ]\n", stopped: false });
    expect(result.terminal.exitCode).toBe(0);
    expect(result.terminal.stdout).toContain("\x1b[");
    expect(Bun.stripANSI(result.terminal.stdout)).toBe("true\n");
    expect(result.typescript).toEqual({ exitCode: 3, stdout: "hello from TypeScript\n", stderr: "to stderr\n", stopped: false });
    expect(result.tests.exitCode, result.tests.stderr).toBe(0);
    expect(result.tests.stderr).toContain("1 pass");
    expect(result.tests.stderr).toContain("0 fail");
    expect(result.install.exitCode, result.install.stderr).toBe(0);
    expect(result.tarballRewrite.exitCode, result.tarballRewrite.stderr).toBe(0);
    expect(result.tarballRewrite.rewrittenKinds).toContain("tarball");
    expect(result.tarballRewrite.installedName).toBe("rewritten-pkg");
    expect(result.customBunx.exitCode, result.customBunx.stderr).toBe(0);
    expect(result.customBunx.stdout.trim()).toBe("review-tool-ok");
    expect(result.bunxAlias.exitCode, result.bunxAlias.stderr).toBe(0);
    expect(result.bunxAlias.stdout.trim()).toBe("review-tool-ok");
    expect(result.bunfigBunx.exitCode, result.bunfigBunx.stderr).toBe(0);
    expect(result.bunfigBunx.stdout.trim()).toBe("review-tool-ok");
    expect(result.bunfigBunxRepeat.exitCode, result.bunfigBunxRepeat.stderr).toBe(0);
    expect(result.bunfigBunxRepeat.stdout.trim()).toBe("review-tool-ok");
    expect(result.mirrorCoreInstall.exitCode, result.mirrorCoreInstall.stderr).toBe(0);
    expect(result.stdin).toEqual({ exitCode: 0, stdout: "piped input\n", stderr: "", stopped: false, chunks: "piped input\n" });
    expect(result.killed.stopped).toBe(true);
    expect(result.killed.stdout).toBe("running\n");
    expect(result.killed.exitCode).toBe(137);
    expect(result.refused).toContain("Command output callbacks must return undefined synchronously");
    // No asset: the published default guest downloads and must match this host.
    expect(result.published.tests.exitCode, result.published.tests.stderr).toBe(0);
    expect(result.published.tests.stderr).toContain("1 pass");
    expect(result.published.install.exitCode, result.published.install.stderr).toBe(0);
    expect(errors).toEqual([]);
  } catch (error) {
    // Report now: closing a stuck browser can itself outlast the test's limit.
    await report.fail();
    throw error;
  } finally {
    report.enter("close");
    await browser?.close();
    server?.stop(true);
    rmSync(scratch, { recursive: true, force: true });
  }
}

for (const name of (process.env.BUN_WASM_TEST_BROWSERS ?? "chromium,webkit").split(",")) {
  test(`${name}: the embed guide's runBun example runs real Bun commands in a page`, async () => {
    const type = browsers[name];
    if (!type) throw new Error(`Unsupported browser ${name}`);
    if (!testWatchdog) throw new Error("The embed test's watchdog did not start");
    const report = progressReport(name, testWatchdog);
    try {
      await runEmbedPage(type, report);
    } catch (error) {
      // Covers failures outside the page run, such as scratch creation or closing the browser.
      await report.fail();
      throw error;
    }
  });
}
