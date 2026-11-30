import { browserType } from "./browser-type.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRegistry, packageFixture, tarEntry } from "../../tests/install/registry.mjs";
import { ready, run, session, writeFile } from "./playground.mjs";
import { navigateTestPage } from "./navigate-test-page.ts";

const task = session("bun-wasm-installer-links-");
let registry: Awaited<ReturnType<typeof createRegistry>> | undefined;
const failures: string[] = [];

async function check(browserName: string, engine: string, url: string) {
  const browser = await task.launch(browserType(browserName));
  const context = await browser.newContext();
  const page = await context.newPage();
  const external: string[] = [];
  await context.route("**/*", route => {
    const url = new URL(route.request().url());
    const host = url.protocol === "blob:" ? new URL(url.pathname).hostname : url.hostname;
    if (host === "127.0.0.1" || host === "localhost") return route.continue();
    external.push(route.request().url());
    return route.abort();
  });
  async function command(text: string) {
    const result = await run(page, text);
    assert.equal(result.code, 0, `${text}\n${result.output}`);
    return result.output;
  }
  try {
    await navigateTestPage(page, `${url}?engine=${engine}&prompt=off`);
    assert.match(await ready(page), /ready/);
    await writeFile(page, "/home/user/package.json", JSON.stringify({ name: "page-bin-fixture", scripts: { dev: 'fixture-tool "two words"', explicit: "./fixture-tool.ts", runtime: "bun fixture-tool" } }));
    await writeFile(page, "/home/user/bunfig.toml", `[install]\nregistry = ${JSON.stringify(registry!.base)}\n`);
    await command("bun add is-odd");
    await writeFile(page, "/home/user/check-links.ts", 'import fs from "node:fs"; for (const bin of ["cli", "fixture-tool"]) console.log("link", bin, fs.existsSync("node_modules/.bin/" + bin));');
    for (const install of ["bun add @fixture/cli", "bun install --frozen-lockfile"]) {
      const checkInstallerCase = async () => {
      const output = await command(install);
      const warnings = output.split("\n").filter(line => line.includes("bin link skipped:"));
      const links = await command("bun run check-links.ts");
      let skipped = 0;
      for (const bin of ["cli", "fixture-tool"]) {
        const linked = links.includes(`link ${bin} true`);
        const matching = warnings.filter(line => line.includes(`@fixture/cli (${bin})`) && line.includes("bin link skipped: this filesystem does not support symbolic links"));
        assert.equal(matching.length, linked ? 0 : 1, output);
        if (!linked) skipped++;
      }
      assert.equal(warnings.length, skipped, output);

      };
      await checkInstallerCase();
    }
    await writeFile(page, "/home/user/check-lock.ts", 'import fs from "node:fs"; console.log("lock:", fs.readFileSync("bun.lock", "utf8").includes("@fixture/cli@1.0.0"));');
    assert.match(await command("bun run check-lock.ts"), /lock: true/);
    await command("rm -r node_modules/.bin");
    for (const [text, args] of [
      ["bun run fixture-tool direct", "direct"],
      ["bun run dev tail", "two words|tail"],
      ["bunx --no-install @fixture/cli local", "local"],
      ["bun x --no-install @fixture/cli local-x", "local-x"],
    ] as const) {
      const output = await command(text);
      assert.ok(output.includes(`page-cli ${args}`), output);
      assert.ok(output.includes("/home/user/node_modules/@fixture/cli/cli.ts"), output);
    }
    // Cached bun x runs in the browser must use abstract Unix leases and never register TCP preview listeners.
    await page.evaluate(() => {
      const pg = (globalThis as unknown as { playground: { previews: { registerListener: (...args: unknown[]) => unknown } } }).playground;
      const recorded: unknown[] = [];
      (globalThis as unknown as { __bunxRegisteredPorts?: unknown[] }).__bunxRegisteredPorts = recorded;
      const original = pg.previews.registerListener.bind(pg.previews);
      pg.previews.registerListener = (...args: unknown[]) => {
        recorded.push(args[0]);
        return original(...args);
      };
    });
    const coldX = await command("bun x @fixture/cli@1.0.0 cold-x");
    assert.ok(coldX.includes("page-cli cold-x"), coldX);
    const warmX = await command("bun x --no-install @fixture/cli@1.0.0 warm-x");
    assert.ok(warmX.includes("page-cli warm-x"), warmX);
    const registeredPorts = await page.evaluate(
      () => (globalThis as unknown as { __bunxRegisteredPorts?: unknown[] }).__bunxRegisteredPorts ?? [],
    );
    assert.deepEqual(registeredPorts, [], "bun x cache locks and leases must not register preview TCP listeners");
    await writeFile(page, "/home/user/fixture-tool.ts", '#!/usr/bin/env bun\nconsole.log("page-source");');
    for (const [index, target] of [42, "", "../escape.ts", "/escape.ts"].entries()) {
      await writeFile(page, `/home/user/node_modules/z-bad-${index}/package.json`, JSON.stringify({ name: `z-bad-${index}`, bin: { "fixture-tool": target } }));
    }
    const bare = await command("bun run dev");
    assert.match(bare, /page-cli two words/);
    assert.doesNotMatch(bare, /page-source|warn:|Package bin|Invalid package bin/);
    for (const text of ["bun run fixture-tool", "bun run explicit", "bun run runtime"]) assert.match(await command(text), /page-source/);
    await command("rm bun.lock");
    await writeFile(page, "/home/user/node_modules/.bin", "not a directory");
    const failed = await run(page, "bun install");
    assert.equal(failed.code, 1, failed.output);
    assert.doesNotMatch(failed.output, /bin link skipped:/);
    await writeFile(page, "/home/user/check-failure.ts", 'import fs from "node:fs"; console.log("lock absent:", !fs.existsSync("bun.lock"));');
    assert.match(await command("bun run check-failure.ts"), /lock absent: true/);
    assert.deepEqual(external, [], "test attempted an external request");
    console.log(`ok ${browserName}/${engine}: bin warnings, lock, bun run, script, bunx, fatal non-link error`);
  } finally {
    await browser.close();
  }
}

async function createMutableHoldRegistry() {
  const packages = ["1.0.0", "2.0.0", "3.0.0"].map(ver =>
    packageFixture("rv-hold-cli", ver, { bin: { "rv-hold-cli": "cli.js" } }, `module.exports = ${JSON.stringify(ver)};\n`, [
      tarEntry("package/payload.txt", `payload:${ver}\n`),
      tarEntry("package/cli.js", [
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        "const [goPath, readyPath] = process.argv.slice(2);",
        "if (readyPath) fs.writeFileSync(readyPath, 'ready');",
        'const printPayload = () => console.log(fs.readFileSync(path.join(__dirname, "payload.txt"), "utf8").trim());',
        "if (!goPath) { printPayload(); } else {",
        "  const timer = setInterval(() => { if (fs.existsSync(goPath)) { clearInterval(timer); printPayload(); } }, 25);",
        "}",
      ].join("\n")),
    ]),
  );
  let latest = "1.0.0";
  let base = "";
  const cors = { "access-control-allow-origin": "*", "cache-control": "no-store" };
  const server = createServer((req, res) => {
    const archive = packages.find(p => `/tarballs/${p.manifest.name}-${p.manifest.version}.tgz` === req.url);
    if (archive) {
      res.writeHead(200, cors);
      res.end(archive.archive);
      return;
    }
    if (req.url !== "/rv-hold-cli") {
      res.writeHead(404, cors);
      res.end();
      return;
    }
    const versions = Object.fromEntries(packages.map(p => [
      p.manifest.version,
      { ...p.manifest, dist: { tarball: `${base}/tarballs/${p.manifest.name}-${p.manifest.version}.tgz`, integrity: p.integrity } },
    ]));
    res.writeHead(200, { ...cors, "content-type": "application/json" });
    res.end(JSON.stringify({ name: "rv-hold-cli", "dist-tags": { latest }, versions }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  return {
    base,
    setLatest(ver: string) { latest = ver; },
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

async function checkCrossTabLease(browserName: string, engine: string, peerEngine: string, url: string) {
  const holdReg = await createMutableHoldRegistry();
  const browser = await task.launch(browserType(browserName));
  try {
    const context = await browser.newContext();
    const tab1 = await context.newPage();
    const tab2 = await context.newPage();
    await navigateTestPage(tab1, `${url}?engine=${engine}&prompt=off`);
    assert.match(await ready(tab1), /ready/);
    await writeFile(tab1, "/home/user/bunfig.toml", `[install]\nregistry = ${JSON.stringify(holdReg.base)}\n`);
    await navigateTestPage(tab2, `${url}?engine=${peerEngine}&prompt=off`);
    assert.match(await ready(tab2), /ready/);

    const runTab2 = async (cmd: string) => {
      const result = await run(tab2, cmd);
      assert.equal(result.code, 0, `${cmd}\n${result.output}`);
      return result.output;
    };
    const waitReady = async (label: string) => {
      const deadline = Date.now() + 60_000;
      while (true) {
        if ((await run(tab2, "test -f /home/user/ready.txt")).code === 0) return;
        assert.ok(Date.now() < deadline, `timed out waiting for ${label}`);
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    };
    const cacheEnv = "BUN_INSTALL_CACHE_DIR=/home/user/bunx-cross-tab-cache";
    await runTab2("mkdir -p /tmp && rm -rf /home/user/bunx-cross-tab-cache /home/user/ready.txt /home/user/go.txt");
    const tab1Hold = run(tab1, `${cacheEnv} bun x rv-hold-cli@latest /home/user/go.txt /home/user/ready.txt`);
    await waitReady("tab1 rv-hold-cli@latest to start");
    holdReg.setLatest("2.0.0");
    assert.match(await runTab2(`${cacheEnv} bun x rv-hold-cli@latest`), /payload:2\.0\.0/);
    holdReg.setLatest("3.0.0");
    assert.match(await runTab2(`${cacheEnv} bun x rv-hold-cli@latest`), /payload:3\.0\.0/);
    await runTab2("echo go > /home/user/go.txt");
    const heldResult = await tab1Hold;
    assert.equal(heldResult.code, 0, `tab1 hold failed\n${heldResult.output}`);
    assert.match(heldResult.output, /payload:1\.0\.0/);

    // Abruptly closing a holding tab with Web Locks must allow subsequent refreshes to reclaim
    // its lease and enforce the 2-entry cache retention limit with zero leftover snapshots.
    await runTab2("rm -f /home/user/ready.txt /home/user/go.txt");
    const closedTabHold = run(tab1, `${cacheEnv} bun x --no-install rv-hold-cli@latest /home/user/go.txt /home/user/ready.txt`).catch(() => null);
    await waitReady("closed-tab tab1 rv-hold-cli@latest to start");
    await tab1.close();
    await closedTabHold;
    holdReg.setLatest("1.0.0");
    assert.match(await runTab2(`${cacheEnv} bun x rv-hold-cli@latest`), /payload:1\.0\.0/);
    holdReg.setLatest("2.0.0");
    assert.match(await runTab2(`${cacheEnv} bun x rv-hold-cli@latest`), /payload:2\.0\.0/);

    // When Web Locks are unavailable, both warm and refresh bun x paths must fail closed
    // without publishing extra ready-* entries, unowned leases, or orphaned snapshots.
    const tab3 = await context.newPage();
    await navigateTestPage(tab3, `${url}?engine=${engine}&prompt=off`);
    assert.match(await ready(tab3), /ready/);
    await tab3.evaluate(() => {
      Object.defineProperty(navigator, "locks", { configurable: true, value: undefined });
    });
    const noLocksWarm = await run(tab3, `${cacheEnv} bun x --no-install rv-hold-cli@latest`);
    assert.equal(noLocksWarm.code, 1, `expected fail-closed warm exit without Web Locks\n${noLocksWarm.output}`);
    holdReg.setLatest("3.0.0");
    const noLocksRefresh = await run(tab3, `${cacheEnv} bun x rv-hold-cli@latest`);
    assert.equal(noLocksRefresh.code, 1, `expected fail-closed refresh exit without Web Locks\n${noLocksRefresh.output}`);
    await tab3.close();

    await writeFile(tab2, "/home/user/check-retained.ts", [
      'import fs from "node:fs";',
      'const root = "/home/user/bunx-cross-tab-cache/bunx";',
      "const buckets = fs.readdirSync(root);",
      'const bucket = `${root}/${buckets[0]}`;',
      'const ready = fs.readdirSync(bucket).filter(name => name.startsWith("ready-"));',
      'const leases = fs.existsSync(`${bucket}/.leases`) ? fs.readdirSync(`${bucket}/.leases`) : [];',
      'const topSnapshots = fs.existsSync("/tmp") ? fs.readdirSync("/tmp").filter(name => name.startsWith(".bunx-snapshot")) : [];',
      'const nestedSnapshots = topSnapshots.flatMap(name => { const p = `/tmp/${name}`; return fs.statSync(p).isDirectory() ? fs.readdirSync(p) : []; });',
      'console.log("retained:", buckets.length, ready.length, leases.length, topSnapshots.length + nestedSnapshots.length);',
    ].join("\n"));
    assert.match(await runTab2("bun run /home/user/check-retained.ts"), /retained: 1 2 0 0/);
    console.log(`ok ${browserName}/${engine}: cross-tab bunx lease`);
  } finally {
    await browser.close();
    await holdReg.close();
  }
}

try {
  const cli = packageFixture("@fixture/cli", "1.0.0", { bin: { cli: "cli.ts", "fixture-tool": "cli.ts" } }, undefined, [
    tarEntry("package/cli.ts", 'console.log("page-cli", process.argv.slice(2).join("|")); console.log("entry", process.argv[1], import.meta.main, import.meta.dir);'),
  ]);
  registry = await createRegistry([cli]);
  const url = await task.serve();
  const browsers = process.argv.slice(2).length ? process.argv.slice(2) : ["chromium", "webkit"];
  const engines = (process.env.ENGINES ?? "browser,quickjs,jsc").split(",");
  let total = 0;
  for (const browser of browsers) {
    const checkInstallerCase = async () => {
    for (const engine of engines) {
      total++;
      try { await check(browser, engine, url); }
      catch (error) { failures.push(`${browser}/${engine}`); console.error(`FAIL ${browser}/${engine}`, error); }
      total++;
      const peerEngine = engine === "browser" && engines.includes("quickjs") ? "quickjs" : engine;
      try { await checkCrossTabLease(browser, engine, peerEngine, url); }
      catch (error) { failures.push(`${browser}/${engine}/cross-tab-lease`); console.error(`FAIL ${browser}/${engine}/cross-tab-lease`, error); }
    }

    };
    await checkInstallerCase();
  }
  console.log(`${total - failures.length} passed, ${failures.length} failed`);
} finally {
  await registry?.close();
  await task.cleanup();
}
process.exitCode = failures.length ? 1 : 0;
