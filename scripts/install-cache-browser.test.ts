import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, webkit } from "playwright";

// Tests here start real browsers. The limit only catches a hang.
setDefaultTimeout(120_000);

type InstallCacheModule = typeof import("../web/src/net/install-cache.ts");

const TARBALL = "application/vnd.bun.install-tarball";
const ENTRY = resolve(import.meta.dir, "../web/src/net/install-cache.ts");

async function buildBundle(): Promise<string> {
  const result = await Bun.build({
    entrypoints: [ENTRY],
    format: "esm",
    target: "browser",
  });
  if (!result.success) {
    throw new Error(result.logs.map(log => log.message).join("\n"));
  }
  const output = result.outputs[0];
  if (!output) throw new Error("install-cache browser bundle produced no output");
  return output.text();
}

const bundlePromise = buildBundle();

for (const engine of [chromium, webkit]) {
  test(`${engine.name()}: installFetch skips cold cache.match, serializes puts, and hits warm tarballs across reload`, async () => {
    const bundle = await bundlePromise;
    let offline = false;
    let tarballRequests = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/") {
          return new Response("<!doctype html><title>install-cache test</title>", {
            headers: {
              "content-type": "text/html; charset=utf-8",
              "set-cookie": "session=fixture-cookie; Path=/",
            },
          });
        }
        if (url.pathname === "/install-cache.js") {
          return new Response(bundle, {
            headers: { "content-type": "text/javascript; charset=utf-8" },
          });
        }
        if (url.pathname === "/cookie-tarball.tgz") {
          const cookie = request.headers.get("cookie") ?? "";
          if (!cookie.includes("session=fixture-cookie")) {
            return new Response("unauthorized", { status: 401 });
          }
          return new Response("cookie-protected-tarball", {
            headers: { "content-type": "application/octet-stream" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    const tarballServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const corsHeaders = {
          "access-control-allow-origin": "*",
          "access-control-allow-headers": "accept, cache-control",
          "access-control-allow-methods": "GET, OPTIONS",
        };
        if (request.method === "OPTIONS") {
          return new Response(null, { status: 204, headers: corsHeaders });
        }
        const url = new URL(request.url);
        if (url.pathname.startsWith("/tarballs/")) {
          tarballRequests++;
          if (offline) return new Response("offline", { status: 503, headers: corsHeaders });
          return new Response(`tarball-payload:${url.pathname}`, {
            headers: {
              ...corsHeaders,
              "content-type": "application/octet-stream",
              "cache-control": "no-cache",
            },
          });
        }
        return new Response("not found", { status: 404, headers: corsHeaders });
      },
    });
    const profile = mkdtempSync(join(tmpdir(), `bun-wasm-install-cache-${engine.name()}-`));
    const context = await engine.launchPersistentContext(profile, { headless: true });
    try {
      const page = context.pages()[0] ?? await context.newPage();
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      const base = `http://127.0.0.1:${server.port}`;
      const tarballBase = `http://127.0.0.1:${tarballServer.port}`;

      await page.goto(`${base}/`);
      // Same-origin cookie-authenticated direct download keeps cookies and bypasses shared Cache Storage.
      const cookieResult = await page.evaluate(async ({ baseUrl, accept }) => {
        const mod = await import(`${baseUrl}/install-cache.js`) as InstallCacheModule;
        const response = await mod.installFetch(`${baseUrl}/cookie-tarball.tgz`, { method: "GET", headers: { accept } });
        const text = await response.text();
        const cached = await caches.has("bun-wasm-install-v2");
        return { status: response.status, text, cached };
      }, { baseUrl: base, accept: TARBALL });
      expect(cookieResult).toEqual({ status: 200, text: "cookie-protected-tarball", cached: false });

      const cold = await page.evaluate(async ({ baseUrl, tarballUrl, accept }) => {
        const stats = { opens: 0, keys: 0, matches: 0, puts: 0, activePuts: 0, peakPuts: 0 };
        const originalOpen = CacheStorage.prototype.open;
        const originalKeys = Cache.prototype.keys;
        const originalMatch = Cache.prototype.match;
        const originalPut = Cache.prototype.put;
        CacheStorage.prototype.open = function (name) {
          if (name === "bun-wasm-install-v2") stats.opens++;
          return originalOpen.call(this, name);
        };
        Cache.prototype.keys = function (...args) {
          stats.keys++;
          return originalKeys.apply(this, args);
        };
        Cache.prototype.match = function (...args) {
          stats.matches++;
          return originalMatch.apply(this, args);
        };
        Cache.prototype.put = function (...args) {
          stats.puts++;
          stats.activePuts++;
          stats.peakPuts = Math.max(stats.peakPuts, stats.activePuts);
          return Promise.resolve(originalPut.apply(this, args)).finally(() => {
            stats.activePuts--;
          });
        };

        const moduleUrl = `${baseUrl}/install-cache.js`;
        const mod = await import(moduleUrl) as InstallCacheModule;
        const count = 20;
        const urls = Array.from({ length: count }, (_, index) => `${tarballUrl}/tarballs/pkg-${index}.tgz`);
        const bodies = await Promise.all(urls.map(async url => {
          const response = await mod.installFetch(url, { method: "GET", headers: { accept } });
          return response.text();
        }));
        const coldMatches = stats.matches;
        const coldOpens = stats.opens;
        const coldKeys = stats.keys;

        // Wait for the serialized background put queue to persist every tarball.
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline) {
          const cache = await originalOpen.call(caches, "bun-wasm-install-v2");
          const stored = await originalKeys.call(cache);
          if (stored.length === count) break;
          await new Promise(resolveDelay => setTimeout(resolveDelay, 20));
        }
        const finalCount = (await originalKeys.call(await originalOpen.call(caches, "bun-wasm-install-v2"))).length;
        return {
          bodies,
          coldMatches,
          coldOpens,
          coldKeys,
          puts: stats.puts,
          peakPuts: stats.peakPuts,
          finalCount,
        };
      }, { baseUrl: base, tarballUrl: tarballBase, accept: TARBALL });

      expect(cold.bodies).toEqual(Array.from({ length: 20 }, (_, index) => `tarball-payload:/tarballs/pkg-${index}.tgz`));
      expect(cold.coldOpens).toBe(1);
      expect(cold.coldKeys).toBe(1);
      expect(cold.coldMatches).toBe(0);
      expect(cold.puts).toBe(20);
      expect(cold.peakPuts).toBe(1);
      expect(cold.finalCount).toBe(20);
      expect(tarballRequests).toBe(20);

      // Warm hits in the same session with the origin returning 503.
      offline = true;
      const sameSessionWarm = await page.evaluate(async ({ baseUrl, tarballUrl, accept }) => {
        const moduleUrl = `${baseUrl}/install-cache.js`;
        const mod = await import(moduleUrl) as InstallCacheModule;
        const urls = Array.from({ length: 20 }, (_, index) => `${tarballUrl}/tarballs/pkg-${index}.tgz`);
        return Promise.all(urls.map(async url => {
          const response = await mod.installFetch(url, { method: "GET", headers: { accept } });
          return response.text();
        }));
      }, { baseUrl: base, tarballUrl: tarballBase, accept: TARBALL });
      expect(sameSessionWarm).toEqual(cold.bodies);
      expect(tarballRequests).toBe(20);

      // Warm hits after a full page reload (fresh JS heap, warm native CacheStorage).
      await page.reload();
      const reloadedWarm = await page.evaluate(async ({ baseUrl, tarballUrl, accept }) => {
        let keys = 0;
        let matches = 0;
        const originalKeys = Cache.prototype.keys;
        const originalMatch = Cache.prototype.match;
        Cache.prototype.keys = function (...args) {
          keys++;
          return originalKeys.apply(this, args);
        };
        Cache.prototype.match = function (...args) {
          matches++;
          return originalMatch.apply(this, args);
        };
        const moduleUrl = `${baseUrl}/install-cache.js`;
        const mod = await import(moduleUrl) as InstallCacheModule;
        const urls = Array.from({ length: 20 }, (_, index) => (
          index === 0
            ? `${tarballUrl}/tarballs/nested/../pkg-0.tgz`
            : `${tarballUrl}/tarballs/pkg-${index}.tgz`
        ));
        const bodies = await Promise.all(urls.map(async url => {
          const response = await mod.installFetch(url, { method: "GET", headers: { accept } });
          return response.text();
        }));
        const cleared = await mod.clearInstallCache();
        const existsAfterClear = await caches.has("bun-wasm-install-v2");
        return { bodies, keys, matches, cleared, existsAfterClear };
      }, { baseUrl: base, tarballUrl: tarballBase, accept: TARBALL });

      expect(reloadedWarm.bodies).toEqual(cold.bodies);
      expect(reloadedWarm.keys).toBe(1);
      expect(reloadedWarm.matches).toBe(20);
      expect(reloadedWarm.cleared).toBe(true);
      expect(reloadedWarm.existsAfterClear).toBe(false);
      expect(tarballRequests).toBe(20);

      // After clearInstallCache, a fresh cold miss skips cache.match again.
      offline = false;
      const postClear = await page.evaluate(async ({ baseUrl, tarballUrl, accept }) => {
        let matches = 0;
        const originalMatch = Cache.prototype.match;
        Cache.prototype.match = function (...args) {
          matches++;
          return originalMatch.apply(this, args);
        };
        const moduleUrl = `${baseUrl}/install-cache.js`;
        const mod = await import(moduleUrl) as InstallCacheModule;
        const text = await (await mod.installFetch(`${tarballUrl}/tarballs/pkg-0.tgz`, { method: "GET", headers: { accept } })).text();
        return { text, matches };
      }, { baseUrl: base, tarballUrl: tarballBase, accept: TARBALL });
      expect(postClear).toEqual({ text: "tarball-payload:/tarballs/pkg-0.tgz", matches: 0 });
      expect(tarballRequests).toBe(21);

      // Cross-tab recovery: wait for pkg-0.tgz to persist, open a second tab that holds a live
      // Cache handle, clear from tab 1, and verify tab 2 immediately drops its handle without
      // reading stale bytes or waiting for the idle timer.
      await page.evaluate(async () => {
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline) {
          const cache = await caches.open("bun-wasm-install-v2");
          if ((await cache.keys()).length > 0) return;
          await new Promise(resolveDelay => setTimeout(resolveDelay, 20));
        }
      });
      const page2 = await context.newPage();
      page2.on("pageerror", error => errors.push(error.message));
      await page2.goto(`${base}/`);
      const tab2Warm = await page2.evaluate(async ({ baseUrl, tarballUrl, accept }) => {
        const mod = await import(`${baseUrl}/install-cache.js`) as InstallCacheModule;
        const response = await mod.installFetch(`${tarballUrl}/tarballs/pkg-0.tgz`, { method: "GET", headers: { accept } });
        return response.text();
      }, { baseUrl: base, tarballUrl: tarballBase, accept: TARBALL });
      expect(tab2Warm).toBe("tarball-payload:/tarballs/pkg-0.tgz");
      expect(tarballRequests).toBe(21);

      // Tab 1 clears the install cache; tab 2 must not serve stale cached data when offline.
      expect(await page.evaluate(async ({ baseUrl }) => {
        const mod = await import(`${baseUrl}/install-cache.js`) as InstallCacheModule;
        return mod.clearInstallCache();
      }, { baseUrl: base })).toBe(true);
      offline = true;
      const tab2AfterClear = await page2.evaluate(async ({ baseUrl, tarballUrl, accept }) => {
        // Yield a turn so BroadcastChannel invalidation delivers before the next fetch.
        await new Promise(resolveDelay => setTimeout(resolveDelay, 50));
        const mod = await import(`${baseUrl}/install-cache.js`) as InstallCacheModule;
        const response = await mod.installFetch(`${tarballUrl}/tarballs/pkg-0.tgz`, { method: "GET", headers: { accept } });
        return response.status;
      }, { baseUrl: base, tarballUrl: tarballBase, accept: TARBALL });
      expect(tab2AfterClear).toBe(503);
      expect(tarballRequests).toBe(22);
      await page2.close();
      expect(errors).toEqual([]);
    } finally {
      await context.close().catch(() => {});
      rmSync(profile, { recursive: true, force: true });
      await server.stop(true);
      await tarballServer.stop(true);
    }
  }, 60_000);
}
