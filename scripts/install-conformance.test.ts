import { test } from "bun:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { createGzip } from "node:zlib";
import { installFixtureTargets, runInstallFixtureGuest, runInstallFixtureGuestStreams, type InstallFixtureTarget } from "./install-fixture-command";
import { createRegistry, packageFixture, tarEntry } from "../tests/install/registry.mjs";

const root = resolve(import.meta.dir, "..");

async function runPm(
  target: InstallFixtureTarget,
  directory: string,
  args: string[],
  envExtra: Record<string, string> = {},
  expected = 0,
  extraDirs: string[] = [],
): Promise<string> {
  return runInstallFixtureGuest(target, directory, args, {
    env: envExtra,
    expected,
    cacheDir: "/cache",
    extraDirs,
  });
}

function readVersion(filePath: string): string {
  const manifest = JSON.parse(readFileSync(filePath, "utf8")) as { version: string };
  return manifest.version;
}

async function workspaceIsolatedOverridesAndCatalogs(target: InstallFixtureTarget) {
  const directory = mkdtempSync(join(tmpdir(), "bun-wasm-conformance-ws-"));
  const registry = await createRegistry();
  try {
    mkdirSync(join(directory, "packages/lib"), { recursive: true });
    mkdirSync(join(directory, "packages/app"), { recursive: true });
    writeFileSync(join(directory, "package.json"), JSON.stringify({
      name: "conformance-workspace",
      dependencies: { "is-number": "7.0.0" },
      overrides: { "is-number": "$is-number" },
      workspaces: {
        packages: ["packages/*"],
        catalog: { "is-odd": "3.0.1" },
        catalogs: { extras: { versioned: "2.0.0" } },
      },
    }, null, 2));
    writeFileSync(join(directory, "packages/lib/package.json"), JSON.stringify({
      name: "@fixture/lib",
      version: "1.0.0",
      dependencies: { "is-odd": "catalog:" },
    }, null, 2));
    writeFileSync(join(directory, "packages/app/package.json"), JSON.stringify({
      name: "@fixture/app",
      version: "1.0.0",
      dependencies: {
        "@fixture/lib": "workspace:*",
        versioned: "catalog:extras",
        "is-number": "^1.0.0",
      },
    }, null, 2));

    await runPm(target, directory, ["install"], { NPM_CONFIG_REGISTRY: registry.base });
    assert.equal(readVersion(join(directory, "node_modules/is-number/package.json")), "7.0.0");
    assert.equal(readVersion(join(directory, "packages/app/node_modules/@fixture/lib/package.json")), "1.0.0");
    assert.equal(readVersion(join(directory, "packages/app/node_modules/versioned/package.json")), "2.0.0");
    assert.equal(readVersion(join(directory, "packages/app/node_modules/is-number/package.json")), "7.0.0");
    assert.equal(readVersion(join(directory, "packages/lib/node_modules/is-odd/package.json")), "3.0.1");

    const lock = readFileSync(join(directory, "bun.lock"), "utf8");
    rmSync(join(directory, "node_modules"), { recursive: true, force: true });
    rmSync(join(directory, "packages/app/node_modules"), { recursive: true, force: true });
    rmSync(join(directory, "packages/lib/node_modules"), { recursive: true, force: true });
    registry.setOffline(true);
    await runPm(target, directory, ["install", "--frozen-lockfile"], { NPM_CONFIG_REGISTRY: registry.base });
    assert.equal(readFileSync(join(directory, "bun.lock"), "utf8"), lock);
    assert.equal(readVersion(join(directory, "packages/app/node_modules/versioned/package.json")), "2.0.0");
  } finally {
    await registry.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

async function npmrcRedirectAliasesAndLocalFiles(target: InstallFixtureTarget) {
  const directory = mkdtempSync(join(tmpdir(), "bun-wasm-conformance-net-"));
  const registry = await createRegistry();
  const privatePkg = packageFixture("@private/secret-mod", "1.2.3");
  const releasePkg = packageFixture("gh-release", "2.0.0");
  let privateBase = "";
  let privateAuthSeen = false;
  const privateServer = createServer((req, res) => {
    const url = req.url ?? "/";
    if (url === "/releases/download/v2.0.0/gh-release.tgz") {
      res.writeHead(302, { location: `${privateBase}/cdn/gh-release.tgz` });
      res.end();
      return;
    }
    if (url === "/cdn/gh-release.tgz") {
      res.end(releasePkg.archive);
      return;
    }
    if (req.headers.authorization !== "Bearer conformance-token") {
      res.writeHead(401).end("unauthorized");
      return;
    }
    privateAuthSeen = true;
    if (url === "/tarballs/secret-mod-1.2.3.tgz") {
      res.end(privatePkg.archive);
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({
      name: "@private/secret-mod",
      "dist-tags": { latest: "1.2.3" },
      versions: {
        "1.2.3": {
          ...privatePkg.manifest,
          dist: { tarball: `${privateBase}/tarballs/secret-mod-1.2.3.tgz`, integrity: privatePkg.integrity },
        },
      },
    }));
  });
  try {
    await new Promise<void>(resolveListen => privateServer.listen(0, "127.0.0.1", resolveListen));
    const address = privateServer.address();
    assert.ok(address && typeof address === "object");
    privateBase = `http://127.0.0.1:${address.port}`;

    mkdirSync(join(directory, "local-lib"), { recursive: true });
    writeFileSync(join(directory, "local-lib/package.json"), JSON.stringify({ name: "local-lib", version: "0.1.0" }));
    writeFileSync(join(directory, ".npmrc"), [
      `registry=${registry.base}`,
      `@private:registry=${privateBase}`,
      `//127.0.0.1:${address.port}/:_authToken=conformance-token`,
      "",
    ].join("\n"));
    writeFileSync(join(directory, "package.json"), JSON.stringify({
      name: "conformance-net",
      dependencies: {
        "@private/secret-mod": "1.2.3",
        "gh-release": `${privateBase}/releases/download/v2.0.0/gh-release.tgz`,
        "local-lib": "file:./local-lib",
        "aliased-num": "npm:is-number@7.0.0",
      },
    }, null, 2));

    await runPm(target, directory, ["install"]);
    assert.equal(privateAuthSeen, true, ".npmrc scoped Bearer auth was not sent");
    assert.equal(readVersion(join(directory, "node_modules/@private/secret-mod/package.json")), "1.2.3");
    assert.equal(readVersion(join(directory, "node_modules/gh-release/package.json")), "2.0.0");
    assert.equal(readVersion(join(directory, "node_modules/local-lib/package.json")), "0.1.0");
    assert.equal(readVersion(join(directory, "node_modules/aliased-num/package.json")), "7.0.0");

    await runPm(target, directory, ["install", "--frozen-lockfile"]);
  } finally {
    privateServer.closeAllConnections();
    await new Promise<void>(resolveClose => privateServer.close(() => resolveClose()));
    await registry.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

async function lifecycleBinsAndPmSubcommands(target: InstallFixtureTarget) {
  const directory = mkdtempSync(join(tmpdir(), "bun-wasm-conformance-pm-"));
  const withScript = packageFixture("scripted-pkg", "1.0.0", {
    bin: { "hello-cli": "cli.js" },
    scripts: { postinstall: "bun -e \"require('node:fs').writeFileSync('postinstall.txt', 'postinstall-ok\\n')\"" },
  }, undefined, [
    tarEntry("package/cli.js", "#!/usr/bin/env bun\nconsole.log('hello-cli');\n"),
  ]);
  const registry = await createRegistry([withScript]);
  try {
    writeFileSync(join(directory, "package.json"), JSON.stringify({
      name: "conformance-pm",
      dependencies: { "scripted-pkg": "1.0.0", "is-odd": "3.0.1" },
      trustedDependencies: ["scripted-pkg"],
    }, null, 2));

    await runPm(target, directory, ["install"], { NPM_CONFIG_REGISTRY: registry.base });
    assert.equal(existsSync(join(directory, "node_modules/.bin/hello-cli")), true, "bin link missing");
    assert.equal(
      readFileSync(join(directory, "node_modules/scripted-pkg/postinstall.txt"), "utf8").trim(),
      "postinstall-ok",
      "trusted postinstall script did not run",
    );

    const lsOut = await runPm(target, directory, ["pm", "ls"], { NPM_CONFIG_REGISTRY: registry.base });
    assert.match(lsOut, /scripted-pkg@1\.0\.0/);
    assert.match(lsOut, /is-odd@3\.0\.1/);

    const binOut = await runPm(target, directory, ["pm", "bin"], { NPM_CONFIG_REGISTRY: registry.base });
    assert.match(binOut, /node_modules\/\.bin/);

    const whyOut = await runPm(target, directory, ["why", "is-number"], { NPM_CONFIG_REGISTRY: registry.base });
    assert.match(whyOut, /is-odd@3\.0\.1/);

    await runPm(target, directory, ["pm", "hash"], { NPM_CONFIG_REGISTRY: registry.base });
    await runPm(target, directory, ["dedupe"], { NPM_CONFIG_REGISTRY: registry.base });
    await runPm(target, directory, ["prune"], { NPM_CONFIG_REGISTRY: registry.base });
  } finally {
    await registry.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

async function nextSwcWasmAndEphemeralCacheCleanup(target: InstallFixtureTarget) {
  const directory = mkdtempSync(join(tmpdir(), "bun-wasm-conformance-next-"));
  const nextPkg = packageFixture("next", "16.4.3", {
    optionalDependencies: {
      "@next/swc-linux-x64-gnu": "16.4.3",
      "@next/swc-darwin-arm64": "16.4.3",
    },
  });
  const nextSwcWasm = packageFixture("@next/swc-wasm-nodejs", "16.4.3", {});
  const registry = await createRegistry([nextPkg, nextSwcWasm]);
  const guestTmp = join(directory, "tmp");
  mkdirSync(guestTmp, { recursive: true });
  try {
    writeFileSync(join(directory, "package.json"), JSON.stringify({
      name: "conformance-next-swc",
      dependencies: { next: "16.4.3" },
    }, null, 2));

    await runPm(target, directory, ["install"], { NPM_CONFIG_REGISTRY: registry.base });
    assert.equal(readVersion(join(directory, "node_modules/next/package.json")), "16.4.3");
    assert.equal(
      readVersion(join(directory, "node_modules/@next/swc-wasm-nodejs/package.json")),
      "16.4.3",
      "Next 16 install must also materialize matching @next/swc-wasm-nodejs",
    );

    // Mutate package.json so --frozen-lockfile exits 1, and confirm BUN_WASM_INSTALL_CACHE=off
    // removes its ephemeral cache directory on early exit.
    writeFileSync(join(directory, "package.json"), JSON.stringify({
      name: "conformance-next-swc",
      dependencies: { next: "16.4.3", "is-odd": "3.0.1" },
    }, null, 2));
    await runPm(target, directory, ["install", "--frozen-lockfile"], {
      NPM_CONFIG_REGISTRY: registry.base,
      BUN_WASM_INSTALL_CACHE: "off",
      TMPDIR: "/tmp",
    }, 1);
    const leftovers = readdirSync(guestTmp).filter(name => name.startsWith("bun-wasm-early-pm-"));
    assert.deepEqual(leftovers, [], `ephemeral nocache dir leaked after failed install: ${leftovers.join(", ")}`);
  } finally {
    await registry.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

async function nativeLockfileReconcilesWasmSubstitutions(target: InstallFixtureTarget) {
  const directory = mkdtempSync(join(tmpdir(), "bun-wasm-conformance-native-lock-"));
  const nextPkg = packageFixture("next", "16.4.3", {
    optionalDependencies: {
      "@next/swc-linux-x64-gnu": "16.4.3",
      "@next/swc-darwin-arm64": "16.4.3",
    },
  });
  const nextSwcNative = packageFixture("@next/swc-linux-x64-gnu", "16.4.3", {});
  const nextSwcDarwin = packageFixture("@next/swc-darwin-arm64", "16.4.3", {});
  const nextSwcWasm = packageFixture("@next/swc-wasm-nodejs", "16.4.3", {});
  // `createRegistry` already includes `esbuild@0.25.12` and `esbuild-wasm@0.25.12`.
  const registry = await createRegistry([
    nextPkg,
    nextSwcNative,
    nextSwcDarwin,
    nextSwcWasm,
  ]);
  try {
    writeFileSync(join(directory, "package.json"), JSON.stringify({
      name: "conformance-native-lock",
      dependencies: { esbuild: "0.25.12", next: "16.4.3" },
    }, null, 2));

    // Generate a real native bun.lock using host Bun (no node_modules, native esbuild, no @next/swc-wasm-nodejs).
    const native = await new Promise<{ status: number | null; stderr: string }>((resolveExit, rejectExit) => {
      const child = spawn(process.execPath, ["install", "--lockfile-only"], {
        cwd: directory,
        env: {
          ...process.env,
          NPM_CONFIG_REGISTRY: registry.base,
          BUN_INSTALL_CACHE_DIR: join(directory, "native-cache"),
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", chunk => { stderr += chunk; });
      child.on("error", rejectExit);
      child.on("close", status => resolveExit({ status, stderr }));
    });
    assert.equal(native.status, 0, `native bun install --lockfile-only failed: ${native.stderr}`);
    rmSync(join(directory, "native-cache"), { recursive: true, force: true });
    rmSync(join(directory, "node_modules"), { recursive: true, force: true });

    const beforeLock = readFileSync(join(directory, "bun.lock"), "utf8");
    assert.ok(!beforeLock.includes("esbuild-wasm"), "native bun.lock unexpectedly contained esbuild-wasm");
    assert.ok(!beforeLock.includes("@next/swc-wasm-nodejs"), "native bun.lock unexpectedly contained @next/swc-wasm-nodejs");

    // Frozen install (`bun ci`) must refuse an incompatible native lockfile instead of installing native binaries.
    await runPm(target, directory, ["ci"], { NPM_CONFIG_REGISTRY: registry.base }, 1);
    assert.equal(existsSync(join(directory, "node_modules/esbuild")), false, "bun ci must not install native esbuild");

    await runPm(target, directory, ["install"], { NPM_CONFIG_REGISTRY: registry.base });

    const installedEsbuild = JSON.parse(readFileSync(join(directory, "node_modules/esbuild/package.json"), "utf8"));
    assert.equal(installedEsbuild.name, "esbuild-wasm", "native lockfile replay did not substitute esbuild-wasm");
    assert.equal(installedEsbuild.version, "0.25.12");
    assert.equal(
      readVersion(join(directory, "node_modules/@next/swc-wasm-nodejs/package.json")),
      "16.4.3",
      "native lockfile replay did not add @next/swc-wasm-nodejs",
    );

    // Replaying the updated lockfile with --frozen-lockfile must now succeed without mutations.
    await runPm(target, directory, ["install", "--frozen-lockfile"], { NPM_CONFIG_REGISTRY: registry.base });
  } finally {
    await registry.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

function tarHeader(name: string, size: number): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, "utf8");
  header.write("0000644\0", 100, "ascii");
  header.write("0000000\0", 108, "ascii");
  header.write("0000000\0", 116, "ascii");
  header.write(`${size.toString(8).padStart(11, "0")}\0`, 124, "ascii");
  header.write("00000000000\0", 136, "ascii");
  header.write("        ", 148, "ascii");
  header[156] = 0x30;
  header.write("ustar\0", 257, "ascii");
  header.write("00", 263, "ascii");
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
  return header;
}

let cachedOversizedTgz: Promise<Buffer> | undefined;
function oversizedTarball(): Promise<Buffer> {
  if (cachedOversizedTgz) return cachedOversizedTgz;
  cachedOversizedTgz = new Promise<Buffer>((resolveBuf, reject) => {
    const gzip = createGzip({ level: 1 });
    const chunks: Buffer[] = [];
    gzip.on("data", chunk => chunks.push(chunk as Buffer));
    gzip.on("error", reject);
    gzip.on("end", () => resolveBuf(Buffer.concat(chunks)));
    const pkgJson = Buffer.from(JSON.stringify({ name: "oversized-pkg", version: "1.0.0" }));
    gzip.write(tarHeader("package/package.json", pkgJson.length));
    gzip.write(pkgJson);
    const pad = (512 - (pkgJson.length % 512)) % 512;
    if (pad > 0) gzip.write(Buffer.alloc(pad));
    const bigSize = 257 * 1024 * 1024;
    gzip.write(tarHeader("package/big.bin", bigSize));
    const zeroMb = Buffer.alloc(1024 * 1024);
    for (let i = 0; i < 257; i++) gzip.write(zeroMb);
    gzip.end(Buffer.alloc(1024));
  });
  return cachedOversizedTgz;
}

async function unusedReleaseAndExpandedLimit(target: InstallFixtureTarget, directory: string) {
  const cleanDep = packageFixture("repro-dep", "2.0.0", {});
  const bigTgz = await oversizedTarball();
  const bigIntegrity = `sha512-${createHash("sha512").update(bigTgz).digest("base64")}`;
  let baseUrl = "";
  const server = createServer((req, res) => {
    if (req.url === "/repro-dep") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        name: "repro-dep",
        "dist-tags": { latest: "2.0.0" },
        versions: {
          "1.0.0": {
            name: "repro-dep",
            version: "1.0.0",
            dist: { tarball: `${baseUrl}/tarballs/repro-dep-1.0.0.tgz?download=1`, integrity: cleanDep.integrity },
          },
          "2.0.0": {
            name: "repro-dep",
            version: "2.0.0",
            dist: { tarball: `${baseUrl}/tarballs/repro-dep-2.0.0.tgz`, integrity: cleanDep.integrity },
          },
        },
      }));
      return;
    }
    if (req.url === "/tarballs/repro-dep-2.0.0.tgz") {
      res.writeHead(200, { "content-type": "application/gzip" });
      res.end(cleanDep.archive);
      return;
    }
    if (req.url === "/oversized-pkg") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        name: "oversized-pkg",
        "dist-tags": { latest: "1.0.0" },
        versions: {
          "1.0.0": {
            name: "oversized-pkg",
            version: "1.0.0",
            dist: { tarball: `${baseUrl}/tarballs/oversized-pkg-1.0.0.tgz`, integrity: bigIntegrity },
          },
        },
      }));
      return;
    }
    if (req.url === "/tarballs/oversized-pkg-1.0.0.tgz") {
      res.writeHead(200, { "content-type": "application/gzip" });
      res.end(bigTgz);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>(resolveReady => server.listen(0, "127.0.0.1", resolveReady));
  const addr = server.address();
  assert(addr && typeof addr === "object");
  baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    // Unused 1.0.0 with `?download=1` must not block installing clean pinned 2.0.0.
    const cleanDir = join(directory, "unused-query-release");
    mkdirSync(cleanDir, { recursive: true });
    writeFileSync(join(cleanDir, "package.json"), JSON.stringify({
      name: "conformance-unused-query",
      dependencies: { "repro-dep": "2.0.0" },
    }, null, 2));
    await runPm(target, cleanDir, ["install"], { NPM_CONFIG_REGISTRY: baseUrl });
    assert.equal(readVersion(join(cleanDir, "node_modules/repro-dep/package.json")), "2.0.0");

    // Archive whose expanded files exceed 256 MiB must fail and leave no installed package.
    const oversizedDir = join(directory, "oversized-extract");
    mkdirSync(oversizedDir, { recursive: true });
    writeFileSync(join(oversizedDir, "package.json"), JSON.stringify({
      name: "conformance-oversized-extract",
      dependencies: { "oversized-pkg": "1.0.0" },
    }, null, 2));
    await runPm(target, oversizedDir, ["install"], { NPM_CONFIG_REGISTRY: baseUrl }, 1);
    assert.equal(existsSync(join(oversizedDir, "node_modules/oversized-pkg")), false);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolveClose => server.close(() => resolveClose()));
  }
}

async function frozenMissingLockfileAndRollupLatest(target: InstallFixtureTarget) {
  const directory = mkdtempSync(join(tmpdir(), "bun-wasm-conformance-rollup-ci-"));
  const rollup4 = packageFixture("rollup", "4.0.0", {});
  const rollupWasm4 = packageFixture("@rollup/wasm-node", "4.0.0", {});
  const esbuild10 = packageFixture("esbuild", "1.0.0", {});
  const esbuildWasm11 = packageFixture("esbuild-wasm", "1.1.0", {});
  const lightning10 = packageFixture("lightningcss", "1.0.0", {});
  const lightningWasm10 = packageFixture("lightningcss-wasm", "1.0.0", {});
  const lightningWasm11 = packageFixture("lightningcss-wasm", "1.1.0", {});
  const registry = await createRegistry([
    rollup4,
    rollupWasm4,
    esbuild10,
    esbuildWasm11,
    lightning10,
    lightningWasm10,
    lightningWasm11,
  ]);
  const rollup3Only = await createRegistry([packageFixture("rollup", "3.29.5", {})]);
  try {
    writeFileSync(join(directory, "package.json"), JSON.stringify({
      name: "conformance-ci-missing",
      dependencies: { "is-number": "7.0.0" },
    }, null, 2));
    // `bun ci` with no lockfile must fail rather than creating/installing from scratch.
    await runPm(target, directory, ["ci"], { NPM_CONFIG_REGISTRY: registry.base }, 1);
    assert.equal(existsSync(join(directory, "node_modules/is-number")), false);

    // `bun install --production` on a fresh project with no lockfile must succeed and omit devDependencies.
    const prodDir = join(directory, "fresh-production");
    mkdirSync(join(prodDir, "prod"), { recursive: true });
    mkdirSync(join(prodDir, "dev"), { recursive: true });
    writeFileSync(join(prodDir, "prod/package.json"), JSON.stringify({ name: "prod", version: "1.0.0" }));
    writeFileSync(join(prodDir, "dev/package.json"), JSON.stringify({ name: "dev", version: "1.0.0" }));
    writeFileSync(join(prodDir, "package.json"), JSON.stringify({
      name: "conformance-fresh-prod",
      dependencies: { prod: "file:./prod" },
      devDependencies: { dev: "file:./dev" },
    }, null, 2));
    await runPm(target, prodDir, ["install", "--production"], { NPM_CONFIG_REGISTRY: registry.base });
    assert.equal(existsSync(join(prodDir, "node_modules/prod/package.json")), true);
    assert.equal(existsSync(join(prodDir, "node_modules/dev")), false);

    // Equivalent Rollup union ranges (`^4 || ^3` vs `^3 || ^4`) resolve first and apply major-4 substitution only to resolved major 4.
    for (const [label, range] of [["first-4", "^4 || ^3"], ["first-3", "^3 || ^4"]] as const) {
      const r3Dir = join(directory, `rollup3-${label}`);
      mkdirSync(r3Dir, { recursive: true });
      writeFileSync(join(r3Dir, "package.json"), JSON.stringify({
        name: `conformance-rollup3-${label}`,
        dependencies: { rollup: range },
      }, null, 2));
      await runPm(target, r3Dir, ["install"], { NPM_CONFIG_REGISTRY: rollup3Only.base });
      const installed = JSON.parse(readFileSync(join(r3Dir, "node_modules/rollup/package.json"), "utf8"));
      assert.equal(installed.name, "rollup", `${label} must stay rollup@3.29.5`);
      assert.equal(installed.version, "3.29.5");
    }

    // `rollup@4.0.0` and `rollup@latest` substitute `@rollup/wasm-node@4.0.0` BEFORE downloading
    // rollup's native tarball (verified by serving 404 for `/tarballs/rollup-4.0.0.tgz`).
    let proxyBase = "";
    const noNativeProxy = createServer((req, res) => {
      if (req.url === "/tarballs/rollup-4.0.0.tgz") {
        res.writeHead(404).end("native rollup tarball unavailable");
        return;
      }
      void fetch(`${registry.base}${req.url ?? "/"}`).then(async upstream => {
        const body = Buffer.from(await upstream.arrayBuffer());
        const rewritten = (req.url ?? "").startsWith("/tarballs/")
          ? body
          : Buffer.from(body.toString("utf8").replaceAll(registry.base, proxyBase));
        res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/octet-stream" });
        res.end(rewritten);
      });
    });
    await new Promise<void>(resolveReady => noNativeProxy.listen(0, "127.0.0.1", resolveReady));
    const proxyAddress = noNativeProxy.address();
    assert(proxyAddress && typeof proxyAddress === "object");
    proxyBase = `http://127.0.0.1:${proxyAddress.port}`;
    try {
      const noNativeDir = join(directory, "rollup-no-native-tarball");
      mkdirSync(noNativeDir, { recursive: true });
      writeFileSync(join(noNativeDir, "package.json"), JSON.stringify({
        name: "conformance-rollup-no-native-tarball",
        dependencies: { rollup: "4.0.0" },
      }, null, 2));
      await runPm(target, noNativeDir, ["install"], { NPM_CONFIG_REGISTRY: proxyBase });
      const installedNoNative = JSON.parse(readFileSync(join(noNativeDir, "node_modules/rollup/package.json"), "utf8"));
      assert.equal(installedNoNative.name, "@rollup/wasm-node");
      assert.equal(installedNoNative.version, "4.0.0");
      assert.equal(registry.requests.some(item => item.path === "/tarballs/rollup-4.0.0.tgz"), false);
    } finally {
      noNativeProxy.closeAllConnections();
      await new Promise<void>(resolveClose => noNativeProxy.close(() => resolveClose()));
    }

    writeFileSync(join(directory, "package.json"), JSON.stringify({
      name: "conformance-rollup-latest",
      dependencies: { rollup: "latest" },
    }, null, 2));
    await runPm(target, directory, ["install"], { NPM_CONFIG_REGISTRY: registry.base });
    const installedRollup = JSON.parse(readFileSync(join(directory, "node_modules/rollup/package.json"), "utf8"));
    assert.equal(installedRollup.name, "@rollup/wasm-node", "rollup@latest must substitute @rollup/wasm-node");
    assert.equal(installedRollup.version, "4.0.0");

    // Wasm substitutions must resolve the original package first and require an exact-version companion:
    // `esbuild@^1.0.0` (only 1.0.0 published) must NOT install divergent `esbuild-wasm@1.1.0`.
    const esbuildDivergentDir = join(directory, "esbuild-divergent");
    mkdirSync(esbuildDivergentDir, { recursive: true });
    writeFileSync(join(esbuildDivergentDir, "package.json"), JSON.stringify({
      name: "conformance-esbuild-divergent",
      dependencies: { esbuild: "^1.0.0" },
    }, null, 2));
    await runPm(target, esbuildDivergentDir, ["install"], { NPM_CONFIG_REGISTRY: registry.base }, 1);
    assert.equal(existsSync(join(esbuildDivergentDir, "node_modules/esbuild")), false);

    // `lightningcss@latest` (1.0.0) must select exact `lightningcss-wasm@1.0.0` even when `lightningcss-wasm@latest` is 1.1.0.
    const lightningTagDir = join(directory, "lightningcss-tag");
    mkdirSync(lightningTagDir, { recursive: true });
    writeFileSync(join(lightningTagDir, "package.json"), JSON.stringify({
      name: "conformance-lightningcss-tag",
      dependencies: { lightningcss: "latest" },
    }, null, 2));
    await runPm(target, lightningTagDir, ["install"], { NPM_CONFIG_REGISTRY: registry.base });
    const installedLightning = JSON.parse(readFileSync(join(lightningTagDir, "node_modules/lightningcss/package.json"), "utf8"));
    assert.equal(installedLightning.name, "lightningcss-wasm");
    assert.equal(installedLightning.version, "1.0.0");

    await unusedReleaseAndExpandedLimit(target, directory);
  } finally {
    await rollup3Only.close();
    await registry.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

async function defaultNativeLauncherRootPostinstall(target: InstallFixtureTarget) {
  const directory = mkdtempSync(join(tmpdir(), "bun-wasm-conformance-root-postinstall-"));
  const cli = packageFixture(
    "fixture-cli",
    "1.0.0",
    { bin: { "fixture-cli": "bin.js" } },
    "module.exports = 1;\n",
    [tarEntry("package/bin.js", 'console.log("fixture-cli-ran");\n')],
  );
  const registry = await createRegistry([cli]);
  const launcher = process.env.BUN_WASM_LAUNCHER ?? join(process.env.CARGO_TARGET_DIR ?? join(root, "target"), "release/bun-wasm");
  const runLauncher = async (prefix: string[], args: string[], extraEnv?: Record<string, string>) => {
    const child = spawn(
      launcher,
      ["--wasm", target.wasm].concat(prefix, ["--"], args),
      { cwd: directory, env: extraEnv ? { ...process.env, ...extraEnv } : undefined, stdio: ["ignore", "pipe", "pipe"] },
    );
    let output = "";
    child.stdout.on("data", bytes => { output += bytes; });
    child.stderr.on("data", bytes => { output += bytes; });
    const code = await new Promise<number | null>((resolveExit, reject) => {
      child.once("error", reject);
      child.once("close", resolveExit);
    });
    assert.equal(code, 0, `${target.engine} launcher bun ${args.join(" ")}\n${output}`);
    return output;
  };
  try {
    // Running install twice with postinstall (including `cd`, builtin redirection, shared parent/child stdout & stdin offsets, rename-and-replace inode preservation, and append) and BUN_WASM_INSTALL_CACHE=off must succeed on both hosts and not leak node-gyp tempdirs.
    mkdirSync(join(directory, "tmp"), { recursive: true });
    mkdirSync(join(directory, "cd-sub"), { recursive: true });
    writeFileSync(join(directory, "cd-sub/lines.txt"), "first\nsecond\n");
    writeFileSync(join(directory, "cd-sub/move.cjs"), 'const fs = require("node:fs");\nfs.renameSync("replaced.txt", "moved.txt");\nfs.writeFileSync("replaced.txt", "untouched");\n');
    writeFileSync(join(directory, "cd-sub/write.cjs"), 'require("node:fs").writeSync(1, "B");\n');
    writeFileSync(join(directory, "cd-sub/delayed-handoff.sh"), [
      "set -e",
      "printf 'original\\n' > delayed.txt",
      "exec 3>>delayed.txt",
      "bun -e 'const f = require(\"fs\"); f.renameSync(\"delayed.txt\", \"delayed-orig.txt\"); f.writeFileSync(\"delayed.txt\", \"replacement\\n\")' 3>&-",
      "bun -e 'console.log(\"child\")' >&3",
      "",
    ].join("\n"));
    writeFileSync(join(directory, "package.json"), JSON.stringify({
      name: "conformance-root-postinstall",
      scripts: {
        postinstall: [
          "echo ran > marker",
          "cd cd-sub",
          "{ printf A; bun -e 'process.stdout.write(\"B\")'; printf C; } > shared-out.txt",
          "{ printf A; bun move.cjs; bun write.cjs; printf C; } > replaced.txt",
          "sh ./delayed-handoff.sh",
          "{ read line1; bun -e 'process.stdout.write(require(\"fs\").readFileSync(0, \"utf8\").trim())'; } < lines.txt > shared-in.txt",
          "bun -e \"console.log(42)\" > output.txt",
          "bun -e \"console.log(require('fs').readFileSync(0, 'utf8').trim() + '-ok')\" < output.txt >> output.txt",
        ].join(" && "),
      },
    }, null, 2));
    await runPm(target, directory, ["install"], { BUN_WASM_INSTALL_CACHE: "off" });
    await runPm(target, directory, ["install"], { BUN_WASM_INSTALL_CACHE: "off" });
    assert.equal(readFileSync(join(directory, "marker"), "utf8").trim(), "ran");
    assert.equal(readFileSync(join(directory, "cd-sub/shared-out.txt"), "utf8"), "ABC");
    assert.equal(readFileSync(join(directory, "cd-sub/moved.txt"), "utf8"), "ABC");
    assert.equal(readFileSync(join(directory, "cd-sub/replaced.txt"), "utf8"), "untouched");
    assert.equal(readFileSync(join(directory, "cd-sub/delayed-orig.txt"), "utf8"), "original\nchild\n");
    assert.equal(readFileSync(join(directory, "cd-sub/delayed.txt"), "utf8"), "replacement\n");
    assert.equal(readFileSync(join(directory, "cd-sub/shared-in.txt"), "utf8"), "second");
    assert.equal(readFileSync(join(directory, "cd-sub/output.txt"), "utf8").trim(), "42\n42-ok");
    const leaked = readdirSync(join(directory, "tmp")).filter(entry => entry.includes("node-gyp"));
    assert.deepEqual(leaked, [], `leaked node-gyp tempdirs in /tmp: ${leaked.join(", ")}`);
    rmSync(join(directory, "marker"), { force: true });
    rmSync(join(directory, "cd-sub/shared-out.txt"), { force: true });
    rmSync(join(directory, "cd-sub/moved.txt"), { force: true });
    rmSync(join(directory, "cd-sub/replaced.txt"), { force: true });
    rmSync(join(directory, "cd-sub/delayed-orig.txt"), { force: true });
    rmSync(join(directory, "cd-sub/delayed.txt"), { force: true });
    rmSync(join(directory, "cd-sub/shared-in.txt"), { force: true });
    rmSync(join(directory, "cd-sub/output.txt"), { force: true });

    // `bun x` with `BUN_OPTIONS=--cwd=/` must keep its delegated install in staging and publish a valid cache entry.
    const bunxFirst = await runPm(target, directory, ["x", "fixture-cli@1.0.0"], {
      NPM_CONFIG_REGISTRY: registry.base,
      BUN_INSTALL_CACHE_DIR: "/bunx-env-cache",
      PWD: "/cd-sub",
      BUN_OPTIONS: "--cwd=/",
    });
    assert.match(bunxFirst, /fixture-cli-ran/);
    assert.equal(existsSync(join(directory, "node_modules/fixture-cli")), false);
    const bunxSecond = await runPm(target, directory, ["x", "fixture-cli@1.0.0"], {
      NPM_CONFIG_REGISTRY: registry.base,
      BUN_INSTALL_CACHE_DIR: "/bunx-env-cache",
      PWD: "/cd-sub",
    });
    assert.match(bunxSecond, /fixture-cli-ran/);

    // `bun x` with `.npmrc` `registry=${FIXTURE_REGISTRY}` must separate cache entries when `FIXTURE_REGISTRY` changes.
    const altCli = packageFixture(
      "fixture-cli",
      "1.0.0",
      { bin: { "fixture-cli": "bin.js" } },
      "module.exports = 1;\n",
      [tarEntry("package/bin.js", 'console.log("fixture-cli-alt-registry");\n')],
    );
    const altRegistry = await createRegistry([altCli]);
    const switchDir = join(directory, "bunx-npmrc-switch");
    mkdirSync(switchDir, { recursive: true });
    writeFileSync(join(switchDir, ".npmrc"), "registry=${FIXTURE_REGISTRY}\n");
    try {
      const fromFirst = await runPm(target, directory, ["x", "fixture-cli@1.0.0"], {
        FIXTURE_REGISTRY: registry.base,
        BUN_INSTALL_CACHE_DIR: "/bunx-switch-cache",
        PWD: "/bunx-npmrc-switch",
      });
      assert.match(fromFirst, /fixture-cli-ran/);
      const fromSecond = await runPm(target, directory, ["x", "fixture-cli@1.0.0"], {
        FIXTURE_REGISTRY: altRegistry.base,
        BUN_INSTALL_CACHE_DIR: "/bunx-switch-cache",
        PWD: "/bunx-npmrc-switch",
      });
      assert.match(fromSecond, /fixture-cli-alt-registry/);
      const cachedFiles = readdirSync(join(directory, "bunx-switch-cache"), { recursive: true })
        .map(entry => String(entry));
      assert.equal(cachedFiles.some(entry => entry.endsWith(".npmrc")), false, `bunx cache leaked .npmrc: ${cachedFiles.join(", ")}`);

      // `bun x` with `NPM_CONFIG_USERCONFIG` must also separate cache entries when the config file's contents change.
      const userConfigDir = join(directory, "bunx-userconfig-switch");
      mkdirSync(userConfigDir, { recursive: true });
      const userConfigFile = join(userConfigDir, "custom.npmrc");
      writeFileSync(userConfigFile, `registry=${registry.base}\n`);
      const fromUserCfg1 = await runPm(target, directory, ["x", "fixture-cli@1.0.0"], {
        NPM_CONFIG_USERCONFIG: "/bunx-userconfig-switch/custom.npmrc",
        BUN_INSTALL_CACHE_DIR: "/bunx-userconfig-cache",
        PWD: "/bunx-userconfig-switch",
      });
      assert.match(fromUserCfg1, /fixture-cli-ran/);
      writeFileSync(userConfigFile, `registry=${altRegistry.base}\n`);
      const fromUserCfg2 = await runPm(target, directory, ["x", "fixture-cli@1.0.0"], {
        NPM_CONFIG_USERCONFIG: "/bunx-userconfig-switch/custom.npmrc",
        BUN_INSTALL_CACHE_DIR: "/bunx-userconfig-cache",
        PWD: "/bunx-userconfig-switch",
      });
      assert.match(fromUserCfg2, /fixture-cli-alt-registry/);
      rmSync(userConfigDir, { recursive: true, force: true });

      // `bun x` with `$XDG_CONFIG_HOME/.npmrc` must also separate cache entries when that config changes.
      const xdgDir = join(directory, "bunx-xdg-switch");
      const xdgA = join(xdgDir, "xdg-a");
      const xdgB = join(xdgDir, "xdg-b");
      mkdirSync(xdgA, { recursive: true });
      mkdirSync(xdgB, { recursive: true });
      writeFileSync(join(xdgA, ".npmrc"), `registry=${registry.base}\n`);
      writeFileSync(join(xdgB, ".npmrc"), `registry=${altRegistry.base}\n`);
      const fromXdg1 = await runPm(target, directory, ["x", "fixture-cli@1.0.0"], {
        XDG_CONFIG_HOME: "/bunx-xdg-switch/xdg-a",
        BUN_INSTALL_CACHE_DIR: "/bunx-xdg-cache",
        PWD: "/bunx-xdg-switch",
      });
      assert.match(fromXdg1, /fixture-cli-ran/);
      const fromXdg2 = await runPm(target, directory, ["x", "fixture-cli@1.0.0"], {
        XDG_CONFIG_HOME: "/bunx-xdg-switch/xdg-b",
        BUN_INSTALL_CACHE_DIR: "/bunx-xdg-cache",
        PWD: "/bunx-xdg-switch",
      });
      assert.match(fromXdg2, /fixture-cli-alt-registry/);
      rmSync(xdgDir, { recursive: true, force: true });
    } finally {
      await altRegistry.close();
      rmSync(switchDir, { recursive: true, force: true });
    }

    if (target.engine === "browser") return;

    // Default native launcher (no --dir) keeps host cwd for ordinary Bun commands.
    const cwdOut = await runLauncher([], ["-e", "console.log(process.cwd(), process.env.PWD)"]);
    assert.equal(cwdOut.trim(), `${directory} ${directory}`);

    // Default native launcher (no --dir) runs root postinstall (including cd, child redirections, node "$PWD/a.js", literal argv, and nested sh "$PWD/lifecycle.sh") and honors --ignore-scripts.
    mkdirSync(join(directory, "assets"), { recursive: true });
    writeFileSync(join(directory, "a.js"), 'require("fs").writeFileSync("from-a.txt", __filename);\n');
    writeFileSync(join(directory, "args.cjs"), 'require("fs").writeFileSync("from-args.txt", JSON.stringify(process.argv.slice(2)));\n');
    writeFileSync(join(directory, "lifecycle.sh"), "echo ran > shell-marker\n");
    writeFileSync(join(directory, "package.json"), JSON.stringify({
      name: "conformance-root-postinstall",
      scripts: { postinstall: 'echo ran > marker && bun -e "console.log(42)" > output.txt && bun -e "console.log(require(\'fs\').readFileSync(0, \'utf8\').trim())" < output.txt > echoed.txt && node "$PWD/a.js" && node ./args.cjs / --route=/assets/hero.svg && sh "$PWD/lifecycle.sh" && (cd cd-sub && echo ran > sub-marker)' },
    }, null, 2));
    await runLauncher([], ["install", "--ignore-scripts"]);
    assert.equal(existsSync(join(directory, "marker")), false, "--ignore-scripts must skip root postinstall");
    await runLauncher([], ["install"]);
    assert.equal(readFileSync(join(directory, "marker"), "utf8").trim(), "ran");
    assert.equal(readFileSync(join(directory, "output.txt"), "utf8").trim(), "42");
    assert.equal(readFileSync(join(directory, "echoed.txt"), "utf8").trim(), "42");
    assert.equal(readFileSync(join(directory, "cd-sub/sub-marker"), "utf8").trim(), "ran");
    assert.equal(readFileSync(join(directory, "from-a.txt"), "utf8").trim(), join(directory, "a.js"));
    assert.equal(readFileSync(join(directory, "from-args.txt"), "utf8").trim(), '["/","--route=/assets/hero.svg"]');
    assert.equal(readFileSync(join(directory, "shell-marker"), "utf8").trim(), "ran");
    rmSync(join(directory, "output.txt"), { force: true });
    rmSync(join(directory, "echoed.txt"), { force: true });
    rmSync(join(directory, "cd-sub/sub-marker"), { force: true });
    rmSync(join(directory, "from-a.txt"), { force: true });
    rmSync(join(directory, "from-args.txt"), { force: true });
    rmSync(join(directory, "shell-marker"), { force: true });

    // Explicit non-root mount (--dir HOST::/project) runs postinstall (including cd, child redirections, node "$PWD/a.js", literal argv, nested sh "$PWD/lifecycle.sh"), bun x without HOME/BUN_INSTALL_CACHE_DIR, and cleans up nocache with --cwd.
    writeFileSync(join(directory, "package.json"), JSON.stringify({
      name: "conformance-project-mount",
      scripts: {
        postinstall: 'echo ran > project-marker && bun -e "console.log(42)" > output.txt && node "$PWD/a.js" && node ./args.cjs / --route=/assets/hero.svg && sh "$PWD/lifecycle.sh" && (cd cd-sub && echo ran > sub-marker) && bun -e \'require("fs").writeFileSync("from-bun.txt", process.cwd())\'',
      },
    }, null, 2));
    await runLauncher(["--dir", `${directory}::/project`], ["install"]);
    assert.equal(readFileSync(join(directory, "project-marker"), "utf8").trim(), "ran");
    assert.equal(readFileSync(join(directory, "output.txt"), "utf8").trim(), "42");
    assert.equal(readFileSync(join(directory, "cd-sub/sub-marker"), "utf8").trim(), "ran");
    assert.equal(readFileSync(join(directory, "from-a.txt"), "utf8").trim(), "/project/a.js");
    assert.equal(readFileSync(join(directory, "from-args.txt"), "utf8").trim(), '["/","--route=/assets/hero.svg"]');
    assert.equal(readFileSync(join(directory, "shell-marker"), "utf8").trim(), "ran");
    assert.equal(readFileSync(join(directory, "from-bun.txt"), "utf8").trim(), "/project");

    mkdirSync(join(directory, "sub"), { recursive: true });
    writeFileSync(join(directory, "sub/package.json"), JSON.stringify({ name: "conformance-sub" }, null, 2));
    await runLauncher(
      ["--dir", `${directory}::/project`, "--env", "BUN_WASM_INSTALL_CACHE=off"],
      ["install", "--cwd", "sub"],
    );
    const leakedNoCache = readdirSync(directory).filter(entry => entry.startsWith("bun-wasm-early-pm-"));
    assert.deepEqual(leakedNoCache, [], `leaked nocache scratch dirs: ${leakedNoCache.join(", ")}`);

    const bunxOut = await runLauncher(
      ["--dir", `${directory}::/project`, "--env", `NPM_CONFIG_REGISTRY=${registry.base}`],
      ["x", "fixture-cli@1.0.0"],
    );
    assert.match(bunxOut, /fixture-cli-ran/);

    // Explicit `--env BUN_OPTIONS=--silent` must override inherited `BUN_OPTIONS=--` for both host routing and guest env.
    await runLauncher(
      ["--inherit-env", "--dir", `${directory}::/project`, "--env", "BUN_OPTIONS=--silent"],
      ["install", "--lockfile-only"],
      { BUN_OPTIONS: "--" },
    );
    await runLauncher(
      ["--dir", `${directory}::/project`, "--env", "BUN_OPTIONS=--", "--env", "BUN_OPTIONS=--silent"],
      ["install", "--lockfile-only"],
    );
  } finally {
    await registry.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

async function cliRoutingAndUpstreamPlatformParity(target: InstallFixtureTarget) {
  const directory = mkdtempSync(join(tmpdir(), "bun-wasm-conformance-cli-platform-"));
  const badCpu = packageFixture("only-x64", "1.0.0", { cpu: ["x64"] });
  const badOs = packageFixture("only-darwin", "1.0.0", { os: ["darwin"] });
  const v1 = packageFixture("versioned", "1.0.0", {});
  const v2 = packageFixture("versioned", "2.0.0", {});
  const helperBin = packageFixture(
    "ver-helper-pkg",
    "1.0.0",
    { bin: { "ver-helper": "cli.js" } },
    "module.exports = 1;\n",
    [tarEntry("package/cli.js", '#!/usr/bin/env bun\nconsole.log("helper-ok:" + process.env.npm_lifecycle_event);\n')],
  );
  const concA = packageFixture("conc-a", "1.0.0", {});
  const concB = packageFixture("conc-b", "1.0.0", {});
  const concC = packageFixture("conc-c", "1.0.0", {});
  const wsVer = [
    packageFixture("ws-ver", "1.0.0", {}),
    packageFixture("ws-ver", "1.1.0", {}),
    packageFixture("ws-ver", "2.0.0", {}),
    packageFixture("ws-ver", "2.1.0", {}),
  ];
  const benignDesc = packageFixture("benign-desc", "1.0.0", { description: "a sample fixture" });
  const registry = await createRegistry([badCpu, badOs, v1, v2, helperBin, concA, concB, concC, benignDesc].concat(wsVer));
  try {
    // `bun -- install` executes an extensionless JS file named `install`, never the package manager.
    writeFileSync(join(directory, "install"), 'console.log("file-install-ran");\n');
    writeFileSync(join(directory, "package.json"), JSON.stringify({ name: "cli-routing-test", dependencies: {} }, null, 2));
    const sepOutput = await runPm(target, directory, ["--", "install"]);
    assert.match(sepOutput, /file-install-ran/);

    // `BUN_OPTIONS=--` prepends `--` before `install`, routing to the core guest to run `./install`.
    const envDashOutput = await runPm(target, directory, ["install"], { BUN_OPTIONS: "--" });
    assert.match(envDashOutput, /file-install-ran/);

    // `BUN_OPTIONS=install` (and leading runtime flags in `BUN_OPTIONS`) route empty argv to `bun-pm.wasm`.
    const envInstallOutput = await runPm(target, directory, [], { BUN_OPTIONS: "install" });
    assert.match(envInstallOutput, /bun install/);
    const envCondInstallOutput = await runPm(target, directory, [], { BUN_OPTIONS: "--conditions=dev install" });
    assert.match(envCondInstallOutput, /bun install/);

    // Leading `--conditions development` before `install` strips runtime flags and runs `bun install`.
    const condOutput = await runPm(target, directory, ["--conditions", "development", "install", "--ignore-scripts"]);
    assert.match(condOutput, /bun install/);

    // Unsupported core runtime flag `--watch` before `install` is rejected by core without writing to disk.
    const watchDir = join(directory, "watch-rejected");
    mkdirSync(watchDir, { recursive: true });
    writeFileSync(join(watchDir, "package.json"), JSON.stringify({ name: "watch-test", dependencies: { "is-number": "7.0.0" } }, null, 2));
    const watchOut = await runPm(target, watchDir, ["--watch", "install"], { NPM_CONFIG_REGISTRY: registry.base }, 1);
    assert.match(watchOut, /--watch/);
    assert.equal(existsSync(join(watchDir, "bun.lock")), false);
    assert.equal(existsSync(join(watchDir, "node_modules")), false);

    // Required dependencies with mismatched `os`/`cpu` match upstream native Bun: warn and exit 0.
    const nativeDir = join(directory, "native-platform");
    const guestDir = join(directory, "guest-platform");
    mkdirSync(nativeDir, { recursive: true });
    mkdirSync(guestDir, { recursive: true });
    const osManifest = JSON.stringify({ name: "platform-mismatch", dependencies: { "only-darwin": "1.0.0" } }, null, 2);
    writeFileSync(join(nativeDir, "package.json"), osManifest);
    writeFileSync(join(guestDir, "package.json"), JSON.stringify({
      name: "platform-mismatch",
      dependencies: { "only-x64": "1.0.0" },
    }, null, 2));
    const nativeChild = spawn(process.execPath, ["install"], {
      cwd: nativeDir,
      env: { ...process.env, BUN_CONFIG_REGISTRY: registry.base, BUN_INSTALL_CACHE_DIR: join(nativeDir, ".cache") },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let nativeOut = "";
    nativeChild.stdout.on("data", bytes => { nativeOut += bytes; });
    nativeChild.stderr.on("data", bytes => { nativeOut += bytes; });
    const nativeCode = await new Promise<number | null>((resolveExit, reject) => {
      nativeChild.once("error", reject);
      nativeChild.once("close", resolveExit);
    });
    assert.equal(nativeCode, 0, nativeOut);
    assert.match(nativeOut, /unsupported platform/);

    const guestOut = await runPm(target, guestDir, ["install"], { NPM_CONFIG_REGISTRY: registry.base }, nativeCode ?? 0);
    assert.match(guestOut, /unsupported platform/);
    assert.equal(existsSync(join(guestDir, "node_modules/only-x64")), false);

    // `bun update --interactive` must refuse non-interactive execution without modifying manifest, lockfile, or node_modules.
    const interactiveDir = join(directory, "interactive-update");
    mkdirSync(interactiveDir, { recursive: true });
    writeFileSync(join(interactiveDir, "package.json"), JSON.stringify({
      name: "interactive-update-test",
      dependencies: { versioned: "^1.0.0" },
    }, null, 2));
    await runPm(target, interactiveDir, ["install"], { NPM_CONFIG_REGISTRY: registry.base });
    assert.equal(readVersion(join(interactiveDir, "node_modules/versioned/package.json")), "1.0.0");
    const manifestBefore = readFileSync(join(interactiveDir, "package.json"), "utf8");
    const lockBefore = readFileSync(join(interactiveDir, "bun.lock"), "utf8");
    const interactiveOut = await runPm(
      target,
      interactiveDir,
      ["update", "--interactive", "--latest", "--no-cache"],
      { NPM_CONFIG_REGISTRY: registry.base },
      1,
    );
    assert.match(interactiveOut, /interactive terminal/i);
    assert.equal(readFileSync(join(interactiveDir, "package.json"), "utf8"), manifestBefore);
    assert.equal(readFileSync(join(interactiveDir, "bun.lock"), "utf8"), lockBefore);
    assert.equal(readVersion(join(interactiveDir, "node_modules/versioned/package.json")), "1.0.0");

    // `bun pm version` sets `npm_lifecycle_event`, `npm_lifecycle_script`, and prepends `node_modules/.bin` to `PATH`.
    const versionDir = join(directory, "pm-version-hooks");
    mkdirSync(versionDir, { recursive: true });
    writeFileSync(join(versionDir, "package.json"), JSON.stringify({
      name: "pm-version-hooks",
      version: "1.0.0",
      dependencies: { "ver-helper-pkg": "1.0.0" },
      scripts: {
        preversion: 'ver-helper >> events.log',
        version: 'ver-helper >> events.log',
        postversion: 'ver-helper >> events.log',
      },
    }, null, 2));
    await runPm(target, versionDir, ["install"], { NPM_CONFIG_REGISTRY: registry.base });
    await runPm(target, versionDir, ["pm", "version", "patch", "--no-git-tag-version"], { NPM_CONFIG_REGISTRY: registry.base });
    assert.equal(readVersion(join(versionDir, "package.json")), "1.0.1");
    assert.deepEqual(
      readFileSync(join(versionDir, "events.log"), "utf8").trim().split("\n"),
      ["helper-ok:preversion", "helper-ok:version", "helper-ok:postversion"],
    );

    // Concurrent installs in one project with separate caches must use unique staging paths and leave complete node_modules.
    const concDir = join(directory, "concurrent-install");
    mkdirSync(concDir, { recursive: true });
    writeFileSync(join(concDir, "package.json"), JSON.stringify({
      name: "concurrent-install-test",
      dependencies: { "conc-a": "1.0.0", "conc-b": "1.0.0", "conc-c": "1.0.0", versioned: "1.0.0" },
    }, null, 2));
    await Promise.all([
      runPm(target, concDir, ["install"], { NPM_CONFIG_REGISTRY: registry.base, BUN_INSTALL_CACHE_DIR: "/cache-a" }),
      runPm(target, concDir, ["install"], { NPM_CONFIG_REGISTRY: registry.base, BUN_INSTALL_CACHE_DIR: "/cache-b" }),
    ]);
    for (const pkg of ["conc-a", "conc-b", "conc-c", "versioned"]) {
      assert.equal(readVersion(join(concDir, "node_modules", pkg, "package.json")), "1.0.0");
    }

    // `--env-file` must be preserved both before and after `install` and passed through to lifecycle scripts.
    const envFileDir = join(directory, "env-file-install");
    mkdirSync(envFileDir, { recursive: true });
    writeFileSync(join(envFileDir, ".env.custom"), "CUSTOM_ENV_VAR=from-custom-file\n");
    writeFileSync(join(envFileDir, "package.json"), JSON.stringify({
      name: "env-file-install-test",
      scripts: { postinstall: 'printf "%s" "$CUSTOM_ENV_VAR" > seen.txt' },
    }, null, 2));
    for (const argv of [
      ["--env-file=.env.custom", "install"],
      ["--env-file", ".env.custom", "install"],
      ["install", "--env-file=.env.custom"],
    ]) {
      rmSync(join(envFileDir, "seen.txt"), { force: true });
      await runPm(target, envFileDir, argv, { NPM_CONFIG_REGISTRY: registry.base });
      assert.equal(readFileSync(join(envFileDir, "seen.txt"), "utf8"), "from-custom-file", `argv=${argv.join(" ")}`);
    }

    // Incomplete cache entries must be repaired on reinstall, and `bun pm cache rm` must empty the cache.
    const cacheRecoveryDir = join(directory, "cache-recovery");
    mkdirSync(cacheRecoveryDir, { recursive: true });
    writeFileSync(join(cacheRecoveryDir, "package.json"), JSON.stringify({
      name: "cache-recovery-test",
      dependencies: { versioned: "1.0.0" },
    }, null, 2));
    const cacheEnv = { NPM_CONFIG_REGISTRY: registry.base, BUN_INSTALL_CACHE_DIR: "/recovery-cache" };
    await runPm(target, cacheRecoveryDir, ["install"], cacheEnv);
    assert.equal(readVersion(join(cacheRecoveryDir, "node_modules/versioned/package.json")), "1.0.0");
    const recoveryCacheHost = join(cacheRecoveryDir, "recovery-cache");
    const cachedPkgEntry = readdirSync(recoveryCacheHost).find(entry => entry.startsWith("versioned@1.0.0"));
    assert.ok(cachedPkgEntry, "expected versioned@1.0.0 entry in recovery-cache");
    rmSync(join(recoveryCacheHost, cachedPkgEntry, "package.json"));
    rmSync(join(cacheRecoveryDir, "node_modules"), { recursive: true, force: true });
    await runPm(target, cacheRecoveryDir, ["install"], cacheEnv);
    assert.equal(readVersion(join(cacheRecoveryDir, "node_modules/versioned/package.json")), "1.0.0");
    assert.equal(existsSync(join(recoveryCacheHost, cachedPkgEntry, "package.json")), true);
    await runPm(target, cacheRecoveryDir, ["pm", "cache", "rm"], cacheEnv);
    assert.deepEqual(readdirSync(recoveryCacheHost), []);

    // Direct tarball URLs with fragments must be rejected before download and without writing bun.lock.
    const fragmentDir = join(directory, "fragment-url");
    mkdirSync(fragmentDir, { recursive: true });
    writeFileSync(join(fragmentDir, "package.json"), JSON.stringify({
      name: "fragment-url-test",
      dependencies: { versioned: `${registry.base}/versioned-1.0.0.tgz#fixture` },
    }, null, 2));
    const requestsBeforeFragment = registry.requests.length;
    await runPm(target, fragmentDir, ["install"], { NPM_CONFIG_REGISTRY: registry.base }, 1);
    assert.equal(registry.requests.length, requestsBeforeFragment, "fragment tarball URL must not be requested");
    assert.equal(existsSync(join(fragmentDir, "bun.lock")), false);
    assert.equal(existsSync(join(fragmentDir, "node_modules/versioned")), false);

    // Local .tgz with a corrupted gzip CRC trailer must fail install without writing bun.lock.
    const corruptCrcDir = join(directory, "corrupt-gzip-crc");
    mkdirSync(corruptCrcDir, { recursive: true });
    const corruptPkg = packageFixture("corrupt-crc", "1.0.0");
    const corruptTarball = Buffer.from(corruptPkg.archive);
    corruptTarball[corruptTarball.length - 8]! ^= 0xff;
    writeFileSync(join(corruptCrcDir, "corrupt-crc.tgz"), corruptTarball);
    writeFileSync(join(corruptCrcDir, "package.json"), JSON.stringify({
      name: "corrupt-crc-test",
      dependencies: { "corrupt-crc": "file:./corrupt-crc.tgz" },
    }, null, 2));
    await runPm(target, corruptCrcDir, ["install"], { NPM_CONFIG_REGISTRY: registry.base }, 1);
    assert.equal(existsSync(join(corruptCrcDir, "bun.lock")), false);
    assert.equal(existsSync(join(corruptCrcDir, "node_modules/corrupt-crc")), false);

    // Workspace-scoped `bun update` refreshes the member's widened range while preserving pinned root edges.
    for (const names of [["ws-ver"], []] as const) {
      const wsDir = join(directory, `ws-update-${names.length ? "named" : "all"}`);
      const memberDir = join(wsDir, "packages/member");
      mkdirSync(memberDir, { recursive: true });
      writeFileSync(join(wsDir, "package.json"), JSON.stringify({
        workspaces: ["packages/*"],
        dependencies: { "ws-ver": "2.0.0" },
      }, null, 2));
      writeFileSync(join(memberDir, "package.json"), JSON.stringify({
        name: "member",
        version: "1.0.0",
        dependencies: { "ws-ver": "1.0.0" },
      }, null, 2));
      await runPm(target, wsDir, ["install"], { NPM_CONFIG_REGISTRY: registry.base });
      writeFileSync(join(wsDir, "package.json"), JSON.stringify({
        workspaces: ["packages/*"],
        dependencies: { "ws-ver": "^2.0.0" },
      }, null, 2));
      writeFileSync(join(memberDir, "package.json"), JSON.stringify({
        name: "member",
        version: "1.0.0",
        dependencies: { "ws-ver": "^1.0.0" },
      }, null, 2));
      await runPm(target, wsDir, ["update"].concat(names, ["--cwd", "/packages/member"]), { NPM_CONFIG_REGISTRY: registry.base });
      assert.equal(readVersion(join(wsDir, "node_modules/ws-ver/package.json")), "2.0.0");
      assert.equal(readVersion(join(memberDir, "node_modules/ws-ver/package.json")), "1.1.0");
    }

    const wsSharedDir = join(directory, "ws-update-shared-exact");
    const wsSharedMember = join(wsSharedDir, "packages/member");
    mkdirSync(wsSharedMember, { recursive: true });
    writeFileSync(join(wsSharedDir, "package.json"), JSON.stringify({
      workspaces: ["packages/*"],
      dependencies: { "ws-ver": "1.0.0" },
    }, null, 2));
    writeFileSync(join(wsSharedMember, "package.json"), JSON.stringify({
      name: "member",
      version: "1.0.0",
      dependencies: { "ws-ver": "1.0.0" },
    }, null, 2));
    await runPm(target, wsSharedDir, ["install"], { NPM_CONFIG_REGISTRY: registry.base });
    writeFileSync(join(wsSharedMember, "package.json"), JSON.stringify({
      name: "member",
      version: "1.0.0",
      dependencies: { "ws-ver": "^1.0.0" },
    }, null, 2));
    await runPm(target, wsSharedDir, ["update", "ws-ver", "--cwd", "/packages/member"], { NPM_CONFIG_REGISTRY: registry.base });
    assert.equal(readVersion(join(wsSharedDir, "node_modules/ws-ver/package.json")), "1.0.0");
    assert.equal(readVersion(join(wsSharedMember, "node_modules/ws-ver/package.json")), "1.1.0");

    // Password substring in an unused metadata field (description) must not block installation.
    const descAuthDir = join(directory, "desc-password-substring");
    mkdirSync(descAuthDir, { recursive: true });
    const registryHost = new URL(registry.base).host;
    writeFileSync(
      join(descAuthDir, ".npmrc"),
      `registry=${registry.base}\n//${registryHost}/:username=fixture-user\n//${registryHost}/:_password=${Buffer.from("sample").toString("base64")}\n`,
    );
    writeFileSync(join(descAuthDir, "package.json"), JSON.stringify({
      name: "desc-password-substring",
      dependencies: { "benign-desc": "1.0.0" },
    }, null, 2));
    await runPm(target, descAuthDir, ["install"]);
    assert.equal(readVersion(join(descAuthDir, "node_modules/benign-desc/package.json")), "1.0.0");

    // Relative TMPDIR with BUN_WASM_INSTALL_CACHE=off and --cwd /sub must clean up its staging dir.
    const relTmpDir = join(directory, "relative-tmpdir-cleanup");
    mkdirSync(join(relTmpDir, "sub"), { recursive: true });
    mkdirSync(join(relTmpDir, "tmp"), { recursive: true });
    writeFileSync(join(relTmpDir, "sub/package.json"), JSON.stringify({ name: "rel-tmp-sub" }, null, 2));
    await runPm(target, relTmpDir, ["install", "--cwd", "/sub"], {
      TMPDIR: "tmp",
      BUN_WASM_INSTALL_CACHE: "off",
    });
    const leakedRelTmp = readdirSync(join(relTmpDir, "tmp")).filter(entry => entry.startsWith("bun-wasm-early-pm-"));
    assert.deepEqual(leakedRelTmp, [], `leaked relative-TMPDIR staging dirs: ${leakedRelTmp.join(", ")}`);

    // Isolated linker with globalStore=true and BUN_WASM_INSTALL_CACHE=off must keep its store project-local,
    // and isolated installs must load transitive dependencies through both require() and import().
    const isolatedGlobalDir = join(directory, "isolated-global-store-nocache");
    mkdirSync(isolatedGlobalDir, { recursive: true });
    writeFileSync(join(isolatedGlobalDir, "bunfig.toml"), '[install]\nlinker = "isolated"\nglobalStore = true\n');
    writeFileSync(join(isolatedGlobalDir, "package.json"), JSON.stringify({
      name: "isolated-global-store-nocache",
      dependencies: { "is-odd": "3.0.1" },
    }, null, 2));
    await runPm(target, isolatedGlobalDir, ["install", "--linker=isolated"], {
      NPM_CONFIG_REGISTRY: registry.base,
      BUN_WASM_INSTALL_CACHE: "off",
    });
    const isolatedRequireOut = await runPm(target, isolatedGlobalDir, ["-e", 'console.log(require("is-odd")(3))']);
    assert.equal(isolatedRequireOut.trim(), "true");
    const isolatedImportOut = await runPm(target, isolatedGlobalDir, ["-e", 'const mod = await import("is-odd"); console.log(mod.default(5))']);
    assert.equal(isolatedImportOut.trim(), "true");

    // `--backend=symlink` with `BUN_WASM_INSTALL_CACHE=off` must leave usable installed files after cache cleanup.
    const symlinkBackendDir = join(directory, "symlink-backend-nocache");
    mkdirSync(symlinkBackendDir, { recursive: true });
    writeFileSync(join(symlinkBackendDir, "package.json"), JSON.stringify({
      name: "symlink-backend-nocache",
      dependencies: { "is-number": "7.0.0" },
    }, null, 2));
    await runPm(target, symlinkBackendDir, ["install", "--backend=symlink"], {
      NPM_CONFIG_REGISTRY: registry.base,
      BUN_WASM_INSTALL_CACHE: "off",
    });
    const symlinkBackendOut = await runPm(target, symlinkBackendDir, ["-e", 'console.log(require("is-number")(7))']);
    assert.equal(symlinkBackendOut.trim(), "true");

    // `bun pm cache rm` must succeed without `/tmp` and still clear the configured cache under BUN_WASM_INSTALL_CACHE=off.
    const cacheRmNoTmpDir = join(directory, "cache-rm-no-tmp");
    mkdirSync(join(cacheRmNoTmpDir, "configured-cache"), { recursive: true });
    writeFileSync(join(cacheRmNoTmpDir, "configured-cache/stale.txt"), "remove-me");
    await runPm(target, cacheRmNoTmpDir, ["pm", "cache", "rm"], {
      BUN_INSTALL_CACHE_DIR: "/configured-cache",
    });
    assert.deepEqual(readdirSync(join(cacheRmNoTmpDir, "configured-cache")), []);

    mkdirSync(join(cacheRmNoTmpDir, "tmp"), { recursive: true });
    writeFileSync(join(cacheRmNoTmpDir, "configured-cache/stale-nocache.txt"), "remove-me-too");
    await runPm(target, cacheRmNoTmpDir, ["pm", "cache", "rm"], {
      BUN_INSTALL_CACHE_DIR: "/configured-cache",
      BUN_WASM_INSTALL_CACHE: "off",
    });
    assert.deepEqual(readdirSync(join(cacheRmNoTmpDir, "configured-cache")), []);

    writeFileSync(join(cacheRmNoTmpDir, "configured-cache/stale-leading-cwd.txt"), "remove-me-leading-cwd");
    await runPm(target, cacheRmNoTmpDir, ["--cwd", "/", "pm", "cache", "rm"], {
      BUN_INSTALL_CACHE_DIR: "/configured-cache",
      BUN_WASM_INSTALL_CACHE: "off",
    });
    assert.deepEqual(readdirSync(join(cacheRmNoTmpDir, "configured-cache")), []);

    writeFileSync(join(cacheRmNoTmpDir, "configured-cache/stale-dashdash.txt"), "remove-me-dashdash");
    await runPm(target, cacheRmNoTmpDir, ["pm", "--", "cache", "rm"], {
      BUN_INSTALL_CACHE_DIR: "/configured-cache",
      BUN_WASM_INSTALL_CACHE: "off",
    });
    assert.deepEqual(readdirSync(join(cacheRmNoTmpDir, "configured-cache")), []);

    // `bun x` with isolated+globalStore and a relative `BUN_INSTALL_CACHE_DIR` must resolve
    // the cache path against the caller's cwd so published symlinks remain valid after rename.
    const relCacheBunxDir = join(directory, "bunx-rel-cache-global-store");
    mkdirSync(relCacheBunxDir, { recursive: true });
    writeFileSync(join(relCacheBunxDir, "bunfig.toml"), '[install]\nlinker = "isolated"\nglobalStore = true\n');
    const relCacheBunxOut = await runPm(target, relCacheBunxDir, ["x", "ver-helper-pkg@1.0.0"], {
      NPM_CONFIG_REGISTRY: registry.base,
      BUN_INSTALL_CACHE_DIR: "local-cache",
    });
    assert.match(relCacheBunxOut, /helper-ok:/);

    // Project-scoped `frozenLockfile = true` in bunfig.toml must not break cold `bun x --bun`.
    const frozenBunxDir = join(directory, "bunx-frozen-bunfig");
    mkdirSync(frozenBunxDir, { recursive: true });
    writeFileSync(
      join(frozenBunxDir, "bunfig.toml"),
      `[install]\nfrozenLockfile = true\nregistry = "${registry.base}"\n`,
    );
    const frozenBunxOut = await runPm(target, frozenBunxDir, ["x", "--bun", "ver-helper-pkg@1.0.0"], {
      BUN_INSTALL_CACHE_DIR: "/frozen-bunx-cache",
    });
    assert.match(frozenBunxOut, /helper-ok:/);

    // With HOME and BUN_INSTALL_CACHE_DIR unset, `bun pm cache rm` must clear the default `bun x` cache.
    const defaultCacheBunxDir = join(directory, "bunx-default-cache-rm");
    mkdirSync(defaultCacheBunxDir, { recursive: true });
    const unsetCacheEnv = {
      HOME: "",
      BUN_INSTALL_CACHE_DIR: "",
      BUN_INSTALL: "",
      XDG_CACHE_HOME: "",
      NPM_CONFIG_REGISTRY: registry.base,
    };
    const defaultRunOut = await runPm(target, defaultCacheBunxDir, ["x", "ver-helper-pkg@1.0.0"], unsetCacheEnv);
    assert.match(defaultRunOut, /helper-ok:/);
    await runPm(target, defaultCacheBunxDir, ["pm", "cache", "rm"], unsetCacheEnv);
    await runPm(target, defaultCacheBunxDir, ["x", "--no-install", "ver-helper-pkg@1.0.0"], unsetCacheEnv, 1);

    // Upstream XDG rules:
    // 1. Relative `XDG_CONFIG_HOME` is ignored in favor of `$HOME/.npmrc`, and changes to `$HOME/.npmrc` invalidate `bun x`.
    // 2. Absolute `XDG_CONFIG_HOME` with `.npmrc` but no `.bunfig.toml` must NOT fall back to `$HOME/.bunfig.toml`,
    //    so `bun pm cache rm` clears the cached `bun x` tool and `bun x --no-install` then fails.
    const xdgRelRegA = await createRegistry([
      packageFixture("rel-xdg-tool", "1.0.0", { bin: { "rel-xdg-tool": "cli.js" } }, "module.exports = 1;\n", [
        tarEntry("package/cli.js", '#!/usr/bin/env bun\nconsole.log("xdg-rel:A");\n'),
      ]),
    ]);
    const xdgRelRegB = await createRegistry([
      packageFixture("rel-xdg-tool", "2.0.0", { bin: { "rel-xdg-tool": "cli.js" } }, "module.exports = 2;\n", [
        tarEntry("package/cli.js", '#!/usr/bin/env bun\nconsole.log("xdg-rel:B");\n'),
      ]),
    ]);
    try {
      const xdgRelDir = join(directory, "bunx-rel-xdg");
      mkdirSync(join(xdgRelDir, "config"), { recursive: true });
      mkdirSync(join(xdgRelDir, "home"), { recursive: true });
      writeFileSync(join(xdgRelDir, "config/.npmrc"), `registry=${xdgRelRegB.base}\n`);
      writeFileSync(join(xdgRelDir, "home/.npmrc"), `registry=${xdgRelRegA.base}\n`);
      const outA = await runPm(target, xdgRelDir, ["x", "rel-xdg-tool"], {
        HOME: "/home",
        XDG_CONFIG_HOME: "config",
        BUN_INSTALL_CACHE_DIR: "/rel-xdg-cache",
      });
      assert.equal(outA.trim(), "xdg-rel:A");
      writeFileSync(join(xdgRelDir, "home/.npmrc"), `registry=${xdgRelRegB.base}\n`);
      const outB = await runPm(target, xdgRelDir, ["x", "rel-xdg-tool"], {
        HOME: "/home",
        XDG_CONFIG_HOME: "config",
        BUN_INSTALL_CACHE_DIR: "/rel-xdg-cache",
      });
      assert.equal(outB.trim(), "xdg-rel:B");

      const xdgCacheRmDir = join(directory, "bunx-xdg-cache-rm");
      mkdirSync(join(xdgCacheRmDir, "xdg"), { recursive: true });
      mkdirSync(join(xdgCacheRmDir, "home"), { recursive: true });
      writeFileSync(join(xdgCacheRmDir, "xdg/.npmrc"), `registry=${xdgRelRegA.base}\n`);
      writeFileSync(join(xdgCacheRmDir, "home/.bunfig.toml"), '[install.cache]\ndir = "/home-only-cache"\n');
      const xdgCacheEnv = {
        HOME: "/home",
        XDG_CONFIG_HOME: "/xdg",
        BUN_INSTALL_CACHE_DIR: "",
        BUN_INSTALL: "",
        XDG_CACHE_HOME: "",
      };
      const xdgRunOut = await runPm(target, xdgCacheRmDir, ["x", "rel-xdg-tool"], xdgCacheEnv);
      assert.equal(xdgRunOut.trim(), "xdg-rel:A");
      const xdgRmOut = await runPm(target, xdgCacheRmDir, ["pm", "cache", "rm"], xdgCacheEnv);
      assert.match(xdgRmOut, /Cleared 1 cached 'bunx' package/);
      await runPm(target, xdgCacheRmDir, ["x", "--no-install", "rel-xdg-tool"], xdgCacheEnv, 1);

      // Relative `[install.cache] dir` and inline `[install] cache = { dir = ... }` in user `.bunfig.toml`
      // must resolve against the config file's directory so `bun pm cache rm` clears `bun x` caches.
      for (const bunfigText of [
        '[install.cache]\ndir = "cache-dir"\n',
        '[install]\ncache = { dir = "/inline-cache" }\n',
      ]) {
        const bunfigCacheDir = join(directory, bunfigText.includes("inline") ? "bunx-inline-bunfig" : "bunx-rel-bunfig");
        mkdirSync(join(bunfigCacheDir, "home"), { recursive: true });
        mkdirSync(join(bunfigCacheDir, "project"), { recursive: true });
        writeFileSync(join(bunfigCacheDir, "home/.bunfig.toml"), bunfigText);
        const bunfigEnv = {
          HOME: "/home",
          PWD: "/project",
          XDG_CONFIG_HOME: "",
          BUN_INSTALL_CACHE_DIR: "",
          BUN_INSTALL: "",
          XDG_CACHE_HOME: "",
          NPM_CONFIG_REGISTRY: xdgRelRegA.base,
        };
        const out = await runPm(target, bunfigCacheDir, ["x", "rel-xdg-tool"], bunfigEnv);
        assert.equal(out.trim(), "xdg-rel:A");
        const rmOut = await runPm(target, bunfigCacheDir, ["pm", "cache", "rm"], bunfigEnv);
        assert.match(rmOut, /Cleared 1 cached 'bunx' package/);
        await runPm(target, bunfigCacheDir, ["x", "--no-install", "rel-xdg-tool"], bunfigEnv, 1);
      }

      // `NPM_CONFIG_USERCONFIG=~/custom.npmrc` and `~/unused/../custom.npmrc` (with no `unused` dir)
      // must expand `~` and normalize `..` in both the `bun x` cache key and delegated install.
      const tildeCfgDir = join(directory, "bunx-tilde-userconfig");
      mkdirSync(join(tildeCfgDir, "home"), { recursive: true });
      mkdirSync(join(tildeCfgDir, "project"), { recursive: true });
      for (const userconfig of ["~/custom.npmrc", "~/unused/../custom.npmrc"]) {
        writeFileSync(join(tildeCfgDir, "home/custom.npmrc"), `registry=${xdgRelRegA.base}\n`);
        const tildeEnv = {
          HOME: "/home",
          PWD: "/project",
          NPM_CONFIG_USERCONFIG: userconfig,
          BUN_INSTALL_CACHE_DIR: userconfig.includes("unused") ? "/dotdot-cache" : "/tilde-cache",
        };
        const tildeOutA = await runPm(target, tildeCfgDir, ["x", "rel-xdg-tool"], tildeEnv);
        assert.equal(tildeOutA.trim(), "xdg-rel:A");
        writeFileSync(join(tildeCfgDir, "home/custom.npmrc"), `registry=${xdgRelRegB.base}\n`);
        const tildeOutB = await runPm(target, tildeCfgDir, ["x", "rel-xdg-tool"], tildeEnv);
        assert.equal(tildeOutB.trim(), "xdg-rel:B");
      }

      // User `$HOME/.npmrc` `cache=npmrc-cache` must be honored by `bun x` (matching `bun pm cache`)
      // when neither `BUN_INSTALL_CACHE_DIR` nor user `.bunfig.toml` specifies a cache directory.
      const npmrcCacheDir = join(directory, "bunx-npmrc-cache");
      mkdirSync(join(npmrcCacheDir, "home"), { recursive: true });
      mkdirSync(join(npmrcCacheDir, "project"), { recursive: true });
      writeFileSync(join(npmrcCacheDir, "home/.npmrc"), `registry=${xdgRelRegA.base}\ncache=npmrc-cache\n`);
      const npmrcCacheEnv = {
        HOME: "/home",
        PWD: "/project",
        XDG_CONFIG_HOME: "",
        BUN_INSTALL_CACHE_DIR: "",
        BUN_INSTALL: "",
        XDG_CACHE_HOME: "",
      };
      const reportedCache = (await runPm(target, npmrcCacheDir, ["pm", "cache"], npmrcCacheEnv)).trim();
      assert.equal(reportedCache, "/home/npmrc-cache");
      const npmrcRunOut = await runPm(target, npmrcCacheDir, ["x", "rel-xdg-tool"], npmrcCacheEnv);
      assert.equal(npmrcRunOut.trim(), "xdg-rel:A");
      assert.equal(existsSync(join(npmrcCacheDir, "home/npmrc-cache/bunx")), true);
      assert.equal(existsSync(join(npmrcCacheDir, "home/.bun/install/cache")), false);

      // Dotted env var names in `.npmrc` (`${REVIEW_REGISTRY.URL}`), JSON-escaped quoted values
      // (`"${REVIEW_REGISTRY\u002eURL}"`), UTF-16LE BOM `.npmrc`, and escaped `bunfig.toml`
      // (`"$REVIEW_REGISTRY\u002eURL"`) must all invalidate the warm `bun x` cache when the env var changes.
      const utf16leWithBom = (text: string): Uint8Array => {
        const out = new Uint8Array(2 + text.length * 2);
        out[0] = 0xff;
        out[1] = 0xfe;
        for (let i = 0; i < text.length; i += 1) {
          const code = text.charCodeAt(i);
          out[2 + i * 2] = code & 0xff;
          out[2 + i * 2 + 1] = code >> 8;
        }
        return out;
      };
      for (const [label, file, content] of [
        ["dotted-raw", "home/.npmrc", Buffer.from("registry=${REVIEW_REGISTRY.URL}\n")],
        ["dotted-escaped", "home/.npmrc", Buffer.from('registry="${REVIEW_REGISTRY\\u002eURL}"\n')],
        ["slashed-npmrc", "home/.npmrc", Buffer.from('registry="$REVIEW_REGISTRY\\u002fURL"\n')],
        ["dotted-utf16le", "home/.npmrc", utf16leWithBom("registry=${REVIEW_REGISTRY.URL}\n")],
        ["dotted-bunfig", "project/bunfig.toml", Buffer.from('[install]\nregistry = "$REVIEW_REGISTRY\\u002eURL"\n')],
        ["slashed-bunfig", "project/bunfig.toml", Buffer.from('[install]\nregistry = "$REVIEW_REGISTRY\\u002fURL"\n')],
      ] as const) {
        const dottedEnvDir = join(directory, `bunx-${label}`);
        mkdirSync(join(dottedEnvDir, "home"), { recursive: true });
        mkdirSync(join(dottedEnvDir, "project"), { recursive: true });
        writeFileSync(join(dottedEnvDir, file), content);
        const envKey = label.startsWith("slashed-") ? "REVIEW_REGISTRY/URL" : "REVIEW_REGISTRY.URL";
        const dottedOutA = await runPm(target, dottedEnvDir, ["x", "rel-xdg-tool"], {
          HOME: "/home",
          PWD: "/project",
          BUN_INSTALL_CACHE_DIR: `/${label}-cache`,
          [envKey]: xdgRelRegA.base,
        });
        assert.equal(dottedOutA.trim(), "xdg-rel:A");
        const dottedOutB = await runPm(target, dottedEnvDir, ["x", "rel-xdg-tool"], {
          HOME: "/home",
          PWD: "/project",
          BUN_INSTALL_CACHE_DIR: `/${label}-cache`,
          [envKey]: xdgRelRegB.base,
        });
        assert.equal(dottedOutB.trim(), "xdg-rel:B");
      }

      // Escaped `.npmrc` `omit="${REVIEW_OMIT\u002eVALUE}"` must invalidate the warm `bun x` cache
      // when `REVIEW_OMIT.VALUE` switches from `dev` to `optional`.
      const omitReg = await createRegistry([
        packageFixture("omit-opt-dep", "1.0.0", {}, "module.exports = 'opt-present';\n"),
        packageFixture(
          "omit-tool",
          "1.0.0",
          {
            bin: { "omit-tool": "cli.js" },
            optionalDependencies: { "omit-opt-dep": "1.0.0" },
          },
          "module.exports = 1;\n",
          [
            tarEntry(
              "package/cli.js",
              '#!/usr/bin/env bun\ntry { console.log(require("omit-opt-dep")); } catch { console.log("opt-missing"); }\n',
            ),
          ],
        ),
      ]);
      try {
        const omitDir = join(directory, "bunx-npmrc-omit");
        mkdirSync(join(omitDir, "home"), { recursive: true });
        mkdirSync(join(omitDir, "project"), { recursive: true });
        writeFileSync(
          join(omitDir, "home/.npmrc"),
          `registry=${omitReg.base}\nomit="\${REVIEW_OMIT\\u002eVALUE}"\n`,
        );
        const omitDevOut = await runPm(target, omitDir, ["x", "omit-tool@1.0.0"], {
          HOME: "/home",
          PWD: "/project",
          BUN_INSTALL_CACHE_DIR: "/omit-cache",
          "REVIEW_OMIT.VALUE": "dev",
        });
        assert.equal(omitDevOut.trim(), "opt-present");
        const omitOptOut = await runPm(target, omitDir, ["x", "omit-tool@1.0.0"], {
          HOME: "/home",
          PWD: "/project",
          BUN_INSTALL_CACHE_DIR: "/omit-cache",
          "REVIEW_OMIT.VALUE": "optional",
        });
        assert.equal(omitOptOut.trim(), "opt-missing");
      } finally {
        await omitReg.close();
      }

      // Indirect env-var registry overrides (`NPM_CONFIG_REGISTRY`, `BUN_CONFIG_REGISTRY`,
      // `npm_config_registry`) must invalidate the warm `bun x` cache when the target var changes.
      for (const regEnvKey of ["NPM_CONFIG_REGISTRY", "BUN_CONFIG_REGISTRY", "npm_config_registry"] as const) {
        const indirectDir = join(directory, `bunx-indirect-${regEnvKey.toLowerCase()}`);
        mkdirSync(indirectDir, { recursive: true });
        const indirectCache = `/indirect-${regEnvKey.toLowerCase()}-cache`;
        const indOutA = await runPm(target, indirectDir, ["x", "rel-xdg-tool"], {
          BUN_INSTALL_CACHE_DIR: indirectCache,
          [regEnvKey]: "$REVIEW_REGISTRY/URL",
          "REVIEW_REGISTRY/URL": xdgRelRegA.base,
        });
        assert.equal(indOutA.trim(), "xdg-rel:A");
        const indOutB = await runPm(target, indirectDir, ["x", "rel-xdg-tool"], {
          BUN_INSTALL_CACHE_DIR: indirectCache,
          [regEnvKey]: "$REVIEW_REGISTRY/URL",
          "REVIEW_REGISTRY/URL": xdgRelRegB.base,
        });
        assert.equal(indOutB.trim(), "xdg-rel:B");
      }

      // `bun x` must reject path-traversal specifiers instead of resolving packages outside `node_modules`.
      const traversalDir = join(directory, "bunx-traversal");
      mkdirSync(join(traversalDir, "fixture-tool"), { recursive: true });
      mkdirSync(join(traversalDir, "node_modules"), { recursive: true });
      writeFileSync(
        join(traversalDir, "fixture-tool/package.json"),
        JSON.stringify({ name: "fixture-tool", version: "1.0.0", bin: { "fixture-tool": "bin.js" } }),
      );
      writeFileSync(join(traversalDir, "fixture-tool/bin.js"), 'console.log("escaped");\n');
      await runPm(target, traversalDir, ["x", "--no-install", "../fixture-tool"], {}, 1);

      // `bun x` must accept UTF-8 BOM `package.json` manifests for both local and cached packages.
      const bomLocalDir = join(directory, "bunx-bom-manifest");
      mkdirSync(join(bomLocalDir, "node_modules/bom-tool"), { recursive: true });
      const bomManifest = Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from(JSON.stringify({ name: "bom-tool", version: "1.0.0", bin: { "bom-tool": "bin.js" } })),
      ]);
      writeFileSync(join(bomLocalDir, "node_modules/bom-tool/package.json"), bomManifest);
      writeFileSync(join(bomLocalDir, "node_modules/bom-tool/bin.js"), 'console.log("bom-local-ok");\n');
      const bomLocalOut = await runPm(target, bomLocalDir, ["x", "--no-install", "bom-tool"]);
      assert.equal(bomLocalOut.trim(), "bom-local-ok");

      const bomTarManifest = Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from(JSON.stringify({ name: "bom-cached", version: "1.0.0", bin: { "bom-cached": "cli.js" } })),
      ]);
      const bomReg = await createRegistry([
        packageFixture(
          "bom-cached",
          "1.0.0",
          { bin: { "bom-cached": "cli.js" } },
          "module.exports = 1;\n",
          [
            tarEntry("package/package.json", bomTarManifest),
            tarEntry("package/cli.js", '#!/usr/bin/env bun\nconsole.log("bom-cached-ok");\n'),
          ],
        ),
      ]);
      try {
        const bomCachedOut = await runPm(target, bomLocalDir, ["x", "bom-cached@1.0.0"], {
          NPM_CONFIG_REGISTRY: bomReg.base,
          BUN_INSTALL_CACHE_DIR: "/bom-cached-dir",
        });
        assert.equal(bomCachedOut.trim(), "bom-cached-ok");
      } finally {
        await bomReg.close();
      }

      // `bun x` must prefer the bin matching the package name on multi-bin packages, honor explicit
      // `-p <pkg> <bin>`, refresh explicit dist-tags including leading-digit tags (`pkg@latest`,
      // `pkg@2x`) without reusing a stale cache unless `--no-install` is passed, reuse the existing
      // ready tree when an explicit refresh resolves identically, and bound retained trees per bucket.
      const reviewCliVersions = ["1.0.0", "2.0.0", "3.0.0"].map(ver =>
        packageFixture(
          "review-cli",
          ver,
          { bin: { aaa: "aaa.js", "review-cli": "review-cli.js" } },
          `module.exports = ${JSON.stringify(ver)};\n`,
          [
            tarEntry("package/aaa.js", `#!/usr/bin/env bun\nconsole.log("aaa:${ver}");\n`),
            tarEntry("package/review-cli.js", `#!/usr/bin/env bun\nconsole.log("review-cli:${ver}");\n`),
          ],
        ),
      );
      const distTags: Record<string, string> = { latest: "1.0.0", "2x": "1.0.0" };
      let distTagBase = "";
      const distTagServer = createServer((req, res) => {
        const archive = reviewCliVersions.find(v => `/tarballs/${v.manifest.version}.tgz` === req.url);
        if (archive) {
          res.writeHead(200);
          res.end(archive.archive);
          return;
        }
        if (req.url === "/review-cli") {
          const versions = Object.fromEntries(
            reviewCliVersions.map(v => [
              v.manifest.version,
              {
                ...v.manifest,
                dist: { tarball: `${distTagBase}/tarballs/${v.manifest.version}.tgz`, integrity: v.integrity },
              },
            ]),
          );
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ name: "review-cli", "dist-tags": distTags, versions }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise<void>(resolveListen => distTagServer.listen(0, "127.0.0.1", resolveListen));
      const distTagAddr = distTagServer.address();
      distTagBase = `http://127.0.0.1:${typeof distTagAddr === "object" && distTagAddr ? distTagAddr.port : 0}`;
      try {
        const distTagDir = join(directory, "bunx-multibin-disttag");
        mkdirSync(distTagDir, { recursive: true });
        const distTagEnv = {
          NPM_CONFIG_REGISTRY: distTagBase,
          BUN_INSTALL_CACHE_DIR: "/multibin-disttag-cache",
        };
        const v1Out = await runPm(target, distTagDir, ["x", "review-cli@latest"], distTagEnv);
        assert.equal(v1Out.trim(), "review-cli:1.0.0");
        const latestBucket = readdirSync(join(distTagDir, "multibin-disttag-cache/bunx")).find(entry => {
          const bucketPath = join(distTagDir, "multibin-disttag-cache/bunx", entry);
          return readdirSync(bucketPath).some(child => child.startsWith("ready-"));
        });
        assert.ok(latestBucket, "expected bunx bucket for review-cli@latest");
        const explicitBinOut = await runPm(target, distTagDir, ["x", "-p", "review-cli@1.0.0", "aaa"], distTagEnv);
        assert.equal(explicitBinOut.trim(), "aaa:1.0.0");
        const countReady = (bucketName: string) =>
          readdirSync(join(distTagDir, "multibin-disttag-cache/bunx", bucketName)).filter(name =>
            name.startsWith("ready-"),
          ).length;

        // Advance `latest` to 2.0.0, then re-run unchanged; bucket must reuse the 2.0.0 tree (count stays 2).
        distTags.latest = "2.0.0";
        const v2Out = await runPm(target, distTagDir, ["x", "review-cli@latest"], distTagEnv);
        assert.equal(v2Out.trim(), "review-cli:2.0.0");
        const v2RepeatOut = await runPm(target, distTagDir, ["x", "review-cli@latest"], distTagEnv);
        assert.equal(v2RepeatOut.trim(), "review-cli:2.0.0");
        assert.equal(countReady(latestBucket), 2, "unchanged @latest refresh must reuse existing ready tree");

        // Advance `latest` to 3.0.0; retention must stay bounded at 2 trees.
        distTags.latest = "3.0.0";
        const v3Out = await runPm(target, distTagDir, ["x", "review-cli@latest"], distTagEnv);
        assert.equal(v3Out.trim(), "review-cli:3.0.0");
        assert.equal(countReady(latestBucket), 2, "repeated @latest refreshes must bound retained trees");
        const noInstallOut = await runPm(target, distTagDir, ["x", "--no-install", "review-cli@latest"], distTagEnv);
        assert.equal(noInstallOut.trim(), "review-cli:3.0.0");

        // Leading-digit dist-tag (`review-cli@2x`) must also refresh when the tag moves from 1.0.0 to 2.0.0.
        const tag2xV1 = await runPm(target, distTagDir, ["x", "review-cli@2x"], distTagEnv);
        assert.equal(tag2xV1.trim(), "review-cli:1.0.0");
        distTags["2x"] = "2.0.0";
        const tag2xV2 = await runPm(target, distTagDir, ["x", "review-cli@2x"], distTagEnv);
        assert.equal(tag2xV2.trim(), "review-cli:2.0.0");
      } finally {
        distTagServer.closeAllConnections();
        await new Promise<void>(resolveClose => distTagServer.close(() => resolveClose()));
      }

      // Escaped `cache=\${CACHE_NAME}` and quoted `"cache"=literal-cache` in `$HOME/.npmrc` must match
      // `bun pm cache` because `bun x` parses `.npmrc` with upstream `bun_ini::load_npmrc_config`.
      for (const [label, line, expectedRel] of [
        ["escaped", "cache=\\${CACHE_NAME}", "home/${CACHE_NAME}"],
        ["quoted", '"cache"=literal-cache', "home/literal-cache"],
      ] as const) {
        const edgeDir = join(directory, `bunx-npmrc-edge-${label}`);
        mkdirSync(join(edgeDir, "home"), { recursive: true });
        mkdirSync(join(edgeDir, "project"), { recursive: true });
        writeFileSync(join(edgeDir, "home/.npmrc"), `registry=${xdgRelRegA.base}\n${line}\n`);
        const edgeEnv = {
          HOME: "/home",
          PWD: "/project",
          XDG_CONFIG_HOME: "",
          BUN_INSTALL_CACHE_DIR: "",
          BUN_INSTALL: "",
          XDG_CACHE_HOME: "",
          CACHE_NAME: "expanded-cache",
        };
        const edgeCache = (await runPm(target, edgeDir, ["pm", "cache"], edgeEnv)).trim();
        assert.equal(edgeCache, `/${expectedRel}`);
        const edgeOut = await runPm(target, edgeDir, ["x", "rel-xdg-tool"], edgeEnv);
        assert.equal(edgeOut.trim(), "xdg-rel:A");
        assert.equal(existsSync(join(edgeDir, expectedRel, "bunx")), true);
        assert.equal(existsSync(join(edgeDir, "home/expanded-cache")), false);
      }
    } finally {
      await xdgRelRegA.close();
      await xdgRelRegB.close();
    }

    // `bun init --minimal -y` must honor project `[install] frozenLockfile = true` rather than bypassing it.
    const typesBunReg = await createRegistry([
      packageFixture("@types/bun", "1.0.0", {}),
    ]);
    try {
      const frozenInitDir = join(directory, "init-frozen-bunfig");
      mkdirSync(frozenInitDir, { recursive: true });
      writeFileSync(
        join(frozenInitDir, "bunfig.toml"),
        `[install]\nfrozenLockfile = true\nregistry = "${typesBunReg.base}"\n`,
      );
      await runPm(target, frozenInitDir, ["init", "--minimal", "-y"], {}, 1);
      assert.equal(existsSync(join(frozenInitDir, "bun.lock")), false);
      assert.equal(existsSync(join(frozenInitDir, "node_modules/@types/bun")), false);
    } finally {
      await typesBunReg.close();
    }
  } finally {
    await registry.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

function spawnPmChild(
  target: InstallFixtureTarget,
  directory: string,
  args: string[],
  envExtra: Record<string, string>,
  extraDirs: string[] = [],
) {
  const launcher = process.env.BUN_WASM_LAUNCHER ?? join(process.env.CARGO_TARGET_DIR ?? join(root, "target"), "release/bun-wasm");
  const envFlags = Object.entries(envExtra).flatMap(([k, v]) => ["--env", `${k}=${v}`]);
  const dirFlags = extraDirs.flatMap(spec => ["--dir", spec]);
  const guest = [
    "--wasm", target.wasm,
    "--dir", `${directory}::/`,
  ].concat(dirFlags, [
    "--env", "PWD=/",
    "--env", "HOME=/",
    "--env", "PATH=/bin:/usr/bin",
    "--env", "BUN_INSTALL_CACHE_DIR=/cache",
  ], envFlags, ["--"], args);
  const shellFlags = ["--shell", resolve(root, "dist/bash-web-shell.wasm"), "--env-utility", resolve(root, "dist/bash-web-env.wasm")];
  const program = target.engine === "browser" ? "node" : launcher;
  const argv = target.engine === "browser"
    ? ["--no-warnings", join(root, "web/scripts/node-host.mjs"), "--net"].concat(shellFlags, guest)
    : shellFlags.concat(guest);
  return spawn(program, argv, { cwd: directory, stdio: ["ignore", "pipe", "pipe"] });
}

async function waitForFile(filePath: string, label: string) {
  const deadline = Date.now() + 30_000;
  while (!existsSync(filePath)) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${label}`);
    await new Promise(resolveWait => setTimeout(resolveWait, 25));
  }
}

async function verifyKilledLeaseAndReadOnlyNoInstall(
  target: InstallFixtureTarget,
  directory: string,
  holdBase: string,
  holdTags: Record<string, string>,
) {
  // Killed caller (`SIGKILL`): its lease must not pin v1 indefinitely once v2 and v3 publish.
  holdTags["hold-cli"] = "1.0.0";
  const killedDir = join(directory, "bunx-killed-lease");
  mkdirSync(killedDir, { recursive: true });
  const killedEnv = {
    NPM_CONFIG_REGISTRY: holdBase,
    BUN_INSTALL_CACHE_DIR: "/killed-cache",
  };
  const killedChild = spawnPmChild(target, killedDir, ["x", "hold-cli@latest", "/go.txt", "/ready.txt"], killedEnv);
  const killedExit = new Promise<void>(resolveExit => { killedChild.once("close", () => resolveExit()); });
  await waitForFile(join(killedDir, "ready.txt"), "killed hold-cli@latest to start");
  killedChild.kill("SIGKILL");
  await killedExit;
  holdTags["hold-cli"] = "2.0.0";
  assert.equal((await runPm(target, killedDir, ["x", "hold-cli@latest"], killedEnv)).trim(), "payload:2.0.0");
  holdTags["hold-cli"] = "3.0.0";
  assert.equal((await runPm(target, killedDir, ["x", "hold-cli@latest"], killedEnv)).trim(), "payload:3.0.0");
  const killedBuckets = readdirSync(join(killedDir, "killed-cache/bunx"));
  assert.equal(killedBuckets.length, 1);
  const bucketDir = join(killedDir, "killed-cache/bunx", killedBuckets[0]!);
  const retainedReady = readdirSync(bucketDir).filter(n => n.startsWith("ready-")).toSorted();
  assert.equal(retainedReady.length, 2, "SIGKILLed caller lease must not pin older cache tree");

  // Warm `--no-install` must succeed when the ready directory or entire bucket is read-only
  // (including with a stale `.bunx-lock`) by writing a mount-point-independent lease in
  // `<cache>/.bunx-leases`, must fail closed without copying private cache contents to `TMPDIR`
  // when both cache lease directories are read-only, and must preserve a live caller when
  // `.leases` is write-only (`0333`).
  const newestReadyDir = join(bucketDir, retainedReady.at(-1)!);
  const leasesDir = join(bucketDir, ".leases");
  const cacheRootDir = join(killedDir, "killed-cache");
  const cacheLeasesDir = join(cacheRootDir, ".bunx-leases");
  const staleLockPath = join(
    cacheLeasesDir,
    `.lock-${basename(bucketDir)}--00000000000000000001-00000000000000000000000000000001`,
  );
  const callerTmp = join(killedDir, "caller-tmp");
  const guestTmp = join(killedDir, "tmp");
  mkdirSync(callerTmp, { recursive: true });
  mkdirSync(cacheLeasesDir, { recursive: true });
  let unreadableMarker: string | undefined;
  try {
    chmodSync(newestReadyDir, 0o555);
    assert.equal(
      (await runPm(target, killedDir, ["x", "--no-install", "hold-cli@latest"], killedEnv)).trim(),
      "payload:3.0.0",
    );
    mkdirSync(cacheLeasesDir, { recursive: true });
    writeFileSync(staleLockPath, "marker:stale\n");
    const staleDate = new Date(Date.now() - 60_000);
    utimesSync(staleLockPath, staleDate, staleDate);
    chmodSync(bucketDir, 0o555);
    assert.equal(
      (await runPm(target, killedDir, ["x", "--no-install", "hold-cli@latest"], killedEnv)).trim(),
      "payload:3.0.0",
    );
    chmodSync(bucketDir, 0o755);
    rmSync(staleLockPath, { force: true });
    chmodSync(newestReadyDir, 0o755);

    // When both cache-local lease dirs are read-only, refuse unleased execution and never copy
    // cache contents into `TMPDIR` or `/tmp` (whether or not a writable temp dir is provided).
    rmSync(guestTmp, { recursive: true, force: true });
    mkdirSync(cacheLeasesDir, { recursive: true });
    chmodSync(leasesDir, 0o555);
    chmodSync(cacheLeasesDir, 0o555);
    await runPm(target, killedDir, ["x", "--no-install", "hold-cli@latest"], killedEnv, 1);
    const callerEnv = { ...killedEnv, TMPDIR: "/caller-tmp" };
    await runPm(target, killedDir, ["x", "--no-install", "hold-cli@latest"], callerEnv, 1);
    assert.deepEqual(readdirSync(callerTmp), [], "read-only cache leases must not copy cache contents into TMPDIR");

    // Two separate guests with private `/tmp` preopens sharing one cache at different mount
    // points: when `bucket/.leases` is read-only and `<cache>/.bunx-leases` is writable, the
    // reader's cache-local fallback lease preserves its running tree across the writer's refreshes.
    chmodSync(cacheLeasesDir, 0o755);
    const readerRoot = join(directory, "bunx-reader-root");
    const writerRoot = join(directory, "bunx-writer-root");
    mkdirSync(join(readerRoot, "tmp"), { recursive: true });
    mkdirSync(join(writerRoot, "tmp"), { recursive: true });
    const readerEnv = { NPM_CONFIG_REGISTRY: holdBase, BUN_INSTALL_CACHE_DIR: "/cache-reader" };
    const writerEnv = { NPM_CONFIG_REGISTRY: holdBase, BUN_INSTALL_CACHE_DIR: "/cache-writer" };
    const separateTmpHold = runPm(
      target,
      readerRoot,
      ["x", "--no-install", "hold-cli@latest", "/go.txt", "/ready.txt"],
      readerEnv,
      0,
      [`${cacheRootDir}::/cache-reader`],
    );
    await waitForFile(join(readerRoot, "ready.txt"), "separate-/tmp reader hold-cli to start");
    chmodSync(leasesDir, 0o755);
    holdTags["hold-cli"] = "1.0.0";
    assert.equal(
      (await runPm(target, writerRoot, ["x", "hold-cli@latest"], writerEnv, 0, [`${cacheRootDir}::/cache-writer`])).trim(),
      "payload:1.0.0",
    );
    holdTags["hold-cli"] = "2.0.0";
    assert.equal(
      (await runPm(target, writerRoot, ["x", "hold-cli@latest"], writerEnv, 0, [`${cacheRootDir}::/cache-writer`])).trim(),
      "payload:2.0.0",
    );
    writeFileSync(join(readerRoot, "go.txt"), "go");
    assert.equal((await separateTmpHold).trim(), "payload:3.0.0");
    assert.deepEqual(readdirSync(join(readerRoot, "tmp")), [], "cache-local lease must not create temp files");

    // Mode 0333 (writable but unreadable) on .leases must also preserve a running caller across refreshes.
    rmSync(join(killedDir, "ready.txt"), { force: true });
    rmSync(join(killedDir, "go.txt"), { force: true });
    chmodSync(leasesDir, 0o333);
    const writeOnlyHold = runPm(target, killedDir, ["x", "--no-install", "hold-cli@latest", "/go.txt", "/ready.txt"], killedEnv);
    await waitForFile(join(killedDir, "ready.txt"), "0333-.leases hold-cli to start");
    holdTags["hold-cli"] = "3.0.0";
    assert.equal((await runPm(target, killedDir, ["x", "hold-cli@latest"], killedEnv)).trim(), "payload:3.0.0");
    holdTags["hold-cli"] = "1.0.0";
    assert.equal((await runPm(target, killedDir, ["x", "hold-cli@latest"], killedEnv)).trim(), "payload:1.0.0");
    writeFileSync(join(killedDir, "go.txt"), "go");
    assert.equal((await writeOnlyHold).trim(), "payload:2.0.0");

    // An unreadable (0000) lease marker inside a readable `.leases` directory must preserve its
    // live tree across refreshes rather than being treated as dead and unlinked by the pruner.
    chmodSync(leasesDir, 0o755);
    rmSync(join(killedDir, "ready.txt"), { force: true });
    rmSync(join(killedDir, "go.txt"), { force: true });
    const unreadableHold = runPm(target, killedDir, ["x", "--no-install", "hold-cli@latest", "/go.txt", "/ready.txt"], killedEnv);
    await waitForFile(join(killedDir, "ready.txt"), "0000-marker hold-cli to start");
    const markerName = readdirSync(leasesDir).find(n => n.startsWith("ready-"));
    assert.ok(markerName, `expected live lease marker in ${leasesDir}`);
    unreadableMarker = join(leasesDir, markerName);
    chmodSync(unreadableMarker, 0o000);
    holdTags["hold-cli"] = "2.0.0";
    assert.equal((await runPm(target, killedDir, ["x", "hold-cli@latest"], killedEnv)).trim(), "payload:2.0.0");
    holdTags["hold-cli"] = "3.0.0";
    assert.equal((await runPm(target, killedDir, ["x", "hold-cli@latest"], killedEnv)).trim(), "payload:3.0.0");
    assert.ok(existsSync(unreadableMarker), "pruner must not delete unreadable lease marker");
    writeFileSync(join(killedDir, "go.txt"), "go");
    assert.equal((await unreadableHold).trim(), "payload:1.0.0");

    // Dead lease markers left behind by an interrupted publication (for a non-existent `ready-*`
    // target) and empty `.tmp-lease-*` files in `.leases` or `<cache>/.bunx-leases` must be swept.
    const freePort = await new Promise<number>((resolvePort, rejectPort) => {
      const probe = createServer();
      probe.once("error", rejectPort);
      probe.listen(0, "127.0.0.1", () => {
        const addr = probe.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        probe.close(() => resolvePort(port));
      });
    });
    const orphanBucketMarker = join(leasesDir, "ready-00000000000000ff-deadbeef00000001--orphan01");
    const orphanCacheMarker = join(
      cacheLeasesDir,
      `${basename(bucketDir)}--ready-00000000000000ff-deadbeef00000001--orphan02`,
    );
    const orphanTmpBucket = join(leasesDir, ".tmp-lease-deadbeef00000003");
    const orphanTmpCache = join(cacheLeasesDir, `.tmp-lease-${basename(bucketDir)}-deadbeef00000004`);
    mkdirSync(cacheLeasesDir, { recursive: true });
    writeFileSync(orphanBucketMarker, `tcp:${freePort}\n`);
    writeFileSync(orphanCacheMarker, `tcp:${freePort}\n`);
    writeFileSync(orphanTmpBucket, "");
    writeFileSync(orphanTmpCache, "");
    holdTags["hold-cli"] = "1.0.0";
    assert.equal((await runPm(target, killedDir, ["x", "hold-cli@latest"], killedEnv)).trim(), "payload:1.0.0");
    assert.ok(!existsSync(orphanBucketMarker), "dead unpublished orphan marker in .leases must be swept");
    assert.ok(!existsSync(orphanCacheMarker), "dead unpublished orphan marker in .bunx-leases must be swept");
    assert.ok(!existsSync(orphanTmpBucket), "abandoned temp lease in .leases must be swept");
    assert.ok(!existsSync(orphanTmpCache), "abandoned temp lease in .bunx-leases must be swept");

    // `bun pm cache rm` must coordinate on the same canonical bucket locks and live leases as
    // `bun x`, clearing idle cache entries without deleting an active `bun x` caller's tree.
    rmSync(join(killedDir, "ready.txt"), { force: true });
    rmSync(join(killedDir, "go.txt"), { force: true });
    const idleNpmDir = join(cacheRootDir, "idle-npm-pkg@1.0.0");
    mkdirSync(idleNpmDir, { recursive: true });
    writeFileSync(join(idleNpmDir, "index.js"), "export default 1;\n");
    const cacheRmHold = runPm(target, killedDir, ["x", "--no-install", "hold-cli@latest", "/go.txt", "/ready.txt"], killedEnv);
    await waitForFile(join(killedDir, "ready.txt"), "cache-rm live hold-cli to start");
    await runPm(target, killedDir, ["pm", "cache", "rm"], killedEnv);
    assert.ok(!existsSync(idleNpmDir), "bun pm cache rm must clear idle npm cache entries");
    writeFileSync(join(killedDir, "go.txt"), "go");
    assert.equal((await cacheRmHold).trim(), "payload:1.0.0");
    await runPm(target, killedDir, ["pm", "cache", "rm"], killedEnv);
    assert.ok(!existsSync(join(cacheRootDir, "bunx")), "bun pm cache rm must remove bunx dir once no live leases remain");
    assert.ok(!existsSync(cacheLeasesDir), "bun pm cache rm must remove empty .bunx-leases once idle");
  } finally {
    if (unreadableMarker && existsSync(unreadableMarker)) chmodSync(unreadableMarker, 0o644);
    if (existsSync(bucketDir)) chmodSync(bucketDir, 0o755);
    if (existsSync(newestReadyDir)) chmodSync(newestReadyDir, 0o755);
    if (existsSync(leasesDir)) chmodSync(leasesDir, 0o755);
    if (existsSync(cacheLeasesDir)) chmodSync(cacheLeasesDir, 0o755);
    rmSync(staleLockPath, { force: true });
  }
}

async function verifyCacheRmGlobalStoreStagingAndConcurrency(
  target: InstallFixtureTarget,
  directory: string,
  holdBase: string,
  armNextTarballPause: (pkgName: string) => { reached: Promise<void>; release: () => void },
) {
  // 1. `bun x` with `[install] globalStore = true` must be self-contained so `bun pm cache rm`
  //    removing `<cache>/links` cannot break a running `bun x` CLI.
  const gsDir = join(directory, "bunx-global-store-cache-rm");
  mkdirSync(gsDir, { recursive: true });
  writeFileSync(join(gsDir, "bunfig.toml"), '[install]\nlinker = "isolated"\nglobalStore = true\n');
  const gsEnv = { NPM_CONFIG_REGISTRY: holdBase, BUN_INSTALL_CACHE_DIR: "/gs-cache" };
  const gsHold = runPm(target, gsDir, ["x", "hold-cli@1.0.0", "/go.txt", "/ready.txt"], gsEnv);
  await waitForFile(join(gsDir, "ready.txt"), "globalStore hold-cli to start");
  await runPm(target, gsDir, ["pm", "cache", "rm"], gsEnv);
  writeFileSync(join(gsDir, "go.txt"), "go");
  assert.equal((await gsHold).trim(), "payload:1.0.0");

  // 2. A slow cold `bun x` install paused during dependency tarball download (after `<cache>/.tmp`
  //    exists and an earlier package has started extracting) whose staging dir is older than 10s
  //    must survive `bun pm cache rm` with both `.staging-*` and `<cache>/.tmp` preserved.
  const stagingDir = join(directory, "bunx-staging-cache-rm");
  mkdirSync(stagingDir, { recursive: true });
  writeFileSync(join(stagingDir, "no-tmp"), "force-cache-dot-tmp-fallback");
  const stagingEnv = {
    NPM_CONFIG_REGISTRY: holdBase,
    BUN_INSTALL_CACHE_DIR: "/staging-cache",
    TMPDIR: "/no-tmp",
  };
  const clearEnv = { NPM_CONFIG_REGISTRY: holdBase, BUN_INSTALL_CACHE_DIR: "/staging-cache" };
  const gate = armNextTarballPause("dep-leaf");
  const coldInstall = runPm(target, stagingDir, ["x", "dep-cli@1.0.0"], stagingEnv);
  try {
    await gate.reached;
    const bunxDir = join(stagingDir, "staging-cache/bunx");
    const tmpCacheDir = join(stagingDir, "staging-cache/.tmp");
    const deadline = Date.now() + 15_000;
    let stagingEntry: string | undefined;
    while (!stagingEntry || !existsSync(tmpCacheDir)) {
      if (existsSync(bunxDir)) {
        stagingEntry = readdirSync(bunxDir).find(name => name.startsWith(".staging-"));
      }
      if (!stagingEntry || !existsSync(tmpCacheDir)) {
        assert.ok(Date.now() < deadline, "timed out waiting for bunx .staging-* and cache .tmp");
        await new Promise(resolveWait => setTimeout(resolveWait, 25));
      }
    }
    const stagingPath = join(bunxDir, stagingEntry);
    const oldTime = new Date(Date.now() - 60_000);
    utimesSync(stagingPath, oldTime, oldTime);
    await runPm(target, stagingDir, ["pm", "cache", "rm"], clearEnv);
    assert.ok(existsSync(stagingPath), "active bunx staging dir must survive bun pm cache rm even when >10s old");
    assert.ok(existsSync(tmpCacheDir), "active installer cache .tmp must survive bun pm cache rm");
  } finally {
    gate.release();
    await coldInstall.catch(() => {});
  }
  assert.equal((await coldInstall).trim(), "1.0.0");

  // 3. Concurrent `bun pm cache rm` calls racing on the same cache and idle bunx bucket must all exit 0.
  await Promise.all([
    runPm(target, stagingDir, ["pm", "cache", "rm"], clearEnv),
    runPm(target, stagingDir, ["pm", "cache", "rm"], clearEnv),
    runPm(target, stagingDir, ["pm", "cache", "rm"], clearEnv),
    runPm(target, stagingDir, ["pm", "cache", "rm"], clearEnv),
  ]);
  assert.ok(!existsSync(join(stagingDir, "staging-cache/bunx")), "concurrent cache rm must clear idle bunx dir");
  assert.ok(!existsSync(join(stagingDir, "staging-cache/.tmp")), "concurrent cache rm must clear idle cache .tmp");

  // 4. Concurrent `bun pm cache rm` calls on separate cache roots sharing one `TMPDIR` containing
  //    legacy `.bunx` / `bunx-*` directories must all exit 0 and clear legacy entries.
  const sharedTmpDir = join(stagingDir, "shared-tmp");
  const cacheAEnv = { BUN_INSTALL_CACHE_DIR: "/shared-cache-a", TMPDIR: "/shared-tmp" };
  const cacheBEnv = { BUN_INSTALL_CACHE_DIR: "/shared-cache-b", TMPDIR: "/shared-tmp" };
  for (let round = 0; round < 3; round++) {
    mkdirSync(join(stagingDir, "shared-cache-a/pkg@1.0.0"), { recursive: true });
    mkdirSync(join(stagingDir, "shared-cache-b/pkg@1.0.0"), { recursive: true });
    mkdirSync(join(sharedTmpDir, ".bunx/legacy-pkg/nested"), { recursive: true });
    writeFileSync(join(sharedTmpDir, ".bunx/legacy-pkg/nested/index.js"), "1\n");
    for (const suffix of ["a", "b", "c"]) {
      mkdirSync(join(sharedTmpDir, `bunx-old-${suffix}/nested`), { recursive: true });
      writeFileSync(join(sharedTmpDir, `bunx-old-${suffix}/nested/cli.js`), "2\n");
    }
    await Promise.all([
      runPm(target, stagingDir, ["pm", "cache", "rm"], cacheAEnv),
      runPm(target, stagingDir, ["pm", "cache", "rm"], cacheBEnv),
      runPm(target, stagingDir, ["pm", "cache", "rm"], cacheAEnv),
      runPm(target, stagingDir, ["pm", "cache", "rm"], cacheBEnv),
    ]);
    assert.ok(!existsSync(join(sharedTmpDir, ".bunx")), "shared TMPDIR .bunx must be cleared");
    assert.ok(!existsSync(join(sharedTmpDir, "bunx-old-a")), "shared TMPDIR bunx-* must be cleared");
  }

  // One unreadable/unwritable legacy entry in TMPDIR must be reported by name with exit 1
  // without preventing remaining writable legacy `bunx-*` entries from being cleared.
  const blockedLegacy = join(sharedTmpDir, "bunx-a-blocked");
  mkdirSync(blockedLegacy, { recursive: true });
  writeFileSync(join(blockedLegacy, "locked.txt"), "locked\n");
  for (const suffix of ["b", "c", "d"]) {
    mkdirSync(join(sharedTmpDir, `bunx-${suffix}-ok`), { recursive: true });
    writeFileSync(join(sharedTmpDir, `bunx-${suffix}-ok/cli.js`), "ok\n");
  }
  chmodSync(blockedLegacy, 0o555);
  try {
    const partialOut = await runPm(target, stagingDir, ["pm", "cache", "rm"], cacheAEnv, 1);
    assert.match(partialOut, /Could not delete bunx-a-blocked/);
    for (const suffix of ["b", "c", "d"]) {
      assert.ok(
        !existsSync(join(sharedTmpDir, `bunx-${suffix}-ok`)),
        `writable bunx-${suffix}-ok must still be cleared when bunx-a-blocked fails`,
      );
    }
  } finally {
    chmodSync(blockedLegacy, 0o755);
    rmSync(blockedLegacy, { recursive: true, force: true });
  }
}

async function bunxActiveLeaseAndTransitiveRefresh(target: InstallFixtureTarget) {
  const holdVersions = ["1.0.0", "2.0.0", "3.0.0"].map(ver =>
    packageFixture(
      "hold-cli",
      ver,
      { bin: { "hold-cli": "cli.js" } },
      `module.exports = ${JSON.stringify(ver)};\n`,
      [
        tarEntry("package/payload.txt", `payload:${ver}\n`),
        tarEntry(
          "package/cli.js",
          [
            "#!/usr/bin/env bun",
            'const fs = require("node:fs");',
            'const path = require("node:path");',
            "const signalFile = process.argv[2];",
            "const readyFile = process.argv[3];",
            "if (readyFile) fs.writeFileSync(readyFile, 'ready');",
            "const finish = () => {",
            '  console.log(fs.readFileSync(path.join(__dirname, "payload.txt"), "utf8").trim());',
            "};",
            "if (!signalFile) {",
            "  finish();",
            "} else {",
            "  const timer = setInterval(() => {",
            "    if (fs.existsSync(signalFile)) {",
            "      clearInterval(timer);",
            "      finish();",
            "    }",
            "  }, 25);",
            "}",
          ].join("\n"),
        ),
      ],
    ),
  );
  const depLeafVersions = ["1.0.0", "2.0.0"].map(ver =>
    packageFixture("dep-leaf", ver, {}, `module.exports = ${JSON.stringify(ver)};\n`),
  );
  const depCliPkg = packageFixture(
    "dep-cli",
    "1.0.0",
    { bin: { "dep-cli": "cli.js" }, dependencies: { "dep-leaf": "latest" } },
    "module.exports = 1;\n",
    [tarEntry("package/cli.js", '#!/usr/bin/env bun\nconsole.log(require("dep-leaf"));\n')],
  );
  const holdTags: Record<string, string> = { "hold-cli": "1.0.0", "dep-leaf": "1.0.0", "dep-cli": "1.0.0" };
  const holdPackages = holdVersions.concat(depLeafVersions, [depCliPkg]);
  let holdBase = "";
  let pendingPause: { pkgName: string; notifyReached: () => void; releaseWait: Promise<void> } | null = null;
  const armNextTarballPause = (pkgName: string) => {
    let notifyReached!: () => void;
    const reached = new Promise<void>(resolveReached => {
      notifyReached = resolveReached;
    });
    let release!: () => void;
    const releaseWait = new Promise<void>(resolveRelease => {
      release = resolveRelease;
    });
    pendingPause = { pkgName, notifyReached, releaseWait };
    return { reached, release };
  };
  const holdServer = createServer((req, res) => {
    const archive = holdPackages.find(
      p => `/tarballs/${p.manifest.name}-${p.manifest.version}.tgz` === req.url,
    );
    if (archive) {
      const sendArchive = () => {
        res.writeHead(200);
        res.end(archive.archive);
      };
      if (pendingPause && archive.manifest.name === pendingPause.pkgName) {
        const pause = pendingPause;
        pendingPause = null;
        pause.notifyReached();
        void pause.releaseWait.then(sendArchive);
        return;
      }
      sendArchive();
      return;
    }
    const pkgName = (req.url ?? "").slice(1);
    const matching = holdPackages.filter(p => p.manifest.name === pkgName);
    if (matching.length === 0) {
      res.writeHead(404);
      res.end();
      return;
    }
    const versions = Object.fromEntries(
      matching.map(p => [
        p.manifest.version,
        {
          ...p.manifest,
          dist: {
            tarball: `${holdBase}/tarballs/${p.manifest.name}-${p.manifest.version}.tgz`,
            integrity: p.integrity,
          },
        },
      ]),
    );
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ name: pkgName, "dist-tags": { latest: holdTags[pkgName] }, versions }));
  });
  const directory = mkdtempSync(join(tmpdir(), "bun-wasm-conformance-bunx-"));
  let listening = false;
  try {
    const ready = once(holdServer, "listening");
    holdServer.listen(0, "127.0.0.1");
    await ready;
    listening = true;
    const holdAddr = holdServer.address();
    holdBase = `http://127.0.0.1:${typeof holdAddr === "object" && holdAddr ? holdAddr.port : 0}`;
    const holdDir = join(directory, "bunx-active-lease");
    mkdirSync(holdDir, { recursive: true });
    const holdEnv = {
      NPM_CONFIG_REGISTRY: holdBase,
      BUN_INSTALL_CACHE_DIR: "/hold-cache",
    };
    const holdPromise = runPm(target, holdDir, ["x", "hold-cli@latest", "/go.txt", "/ready.txt"], holdEnv);
    const deadline = Date.now() + 30_000;
    while (!existsSync(join(holdDir, "ready.txt"))) {
      assert.ok(Date.now() < deadline, "timed out waiting for hold-cli@latest to start");
      await new Promise(resolveWait => setTimeout(resolveWait, 25));
    }
    holdTags["hold-cli"] = "2.0.0";
    assert.equal((await runPm(target, holdDir, ["x", "hold-cli@latest"], holdEnv)).trim(), "payload:2.0.0");
    holdTags["hold-cli"] = "3.0.0";
    assert.equal((await runPm(target, holdDir, ["x", "hold-cli@latest"], holdEnv)).trim(), "payload:3.0.0");
    writeFileSync(join(holdDir, "go.txt"), "go");
    assert.equal((await holdPromise).trim(), "payload:1.0.0");
    const holdBuckets = readdirSync(join(holdDir, "hold-cache/bunx"));
    assert.equal(holdBuckets.length, 1);
    const remainingHoldEntries = readdirSync(join(holdDir, "hold-cache/bunx", holdBuckets[0]!)).filter(n =>
      n.startsWith("ready-"),
    );
    assert.equal(remainingHoldEntries.length, 2, "superseded leased tree must prune after caller exits");

    for (const [label, bunfigBody] of [
      ["lockb", "[install]\nsaveTextLockfile = false\n"],
      ["nolock", "[install.lockfile]\nsave = false\n"],
    ] as const) {
      holdTags["dep-leaf"] = "1.0.0";
      const depDir = join(directory, `bunx-transitive-${label}`);
      mkdirSync(depDir, { recursive: true });
      writeFileSync(join(depDir, "bunfig.toml"), bunfigBody);
      const depEnv = {
        NPM_CONFIG_REGISTRY: holdBase,
        BUN_INSTALL_CACHE_DIR: `/dep-cache-${label}`,
      };
      assert.equal((await runPm(target, depDir, ["x", "dep-cli@latest"], depEnv)).trim(), "1.0.0");
      holdTags["dep-leaf"] = "2.0.0";
      assert.equal((await runPm(target, depDir, ["x", "dep-cli@latest"], depEnv)).trim(), "2.0.0");
    }
    await verifyKilledLeaseAndReadOnlyNoInstall(target, directory, holdBase, holdTags);
    holdTags["dep-leaf"] = "1.0.0";
    await verifyCacheRmGlobalStoreStagingAndConcurrency(target, directory, holdBase, armNextTarballPause);
  } finally {
    if (listening) {
      holdServer.closeAllConnections();
      await new Promise<void>(resolveClose => holdServer.close(() => resolveClose()));
    }
    rmSync(directory, { recursive: true, force: true });
  }
}

// acorn-import-attributes 1.9.2+ (a nitropack dependency) pins test262 to a Git commit
// in devDependencies. Registry installs never read them, so newer releases stay eligible.
async function devDependencyGitUrlsKeepReleasesEligible(target: InstallFixtureTarget) {
  const directory = mkdtempSync(join(tmpdir(), "bun-wasm-conformance-dev-url-"));
  const registry = await createRegistry([
    packageFixture("dev-git-url", "1.0.0"),
    packageFixture("dev-git-url", "1.1.0", { devDependencies: { test262: "https://github.com/tc39/test262#47ab262658cd97ae35c9a537808cac18fa4ab567" } }),
    packageFixture("uses-dev-git-url", "1.0.0", { dependencies: { "dev-git-url": "^1.1.0" } }),
  ]);
  try {
    writeFileSync(join(directory, "package.json"), JSON.stringify({ name: "conformance-dev-url", dependencies: { "uses-dev-git-url": "1.0.0" } }));
    await runPm(target, directory, ["install"], { NPM_CONFIG_REGISTRY: registry.base });
    assert.equal(readVersion(join(directory, "node_modules/dev-git-url/package.json")), "1.1.0");
  } finally {
    await registry.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

// `bun pm view` prints a release's devDependencies, so credential-bearing URLs and
// non-commit fragments there still exclude the release while Git commit refs stay visible.
async function viewKeepsDevDependencyCredentialsOut(target: InstallFixtureTarget) {
  const directory = mkdtempSync(join(tmpdir(), "bun-wasm-conformance-view-dev-url-"));
  const registry = await createRegistry([
    packageFixture("dev-credentials", "1.0.0", { devDependencies: { tool: "https://fixture-user:fixture-password@127.0.0.1/tool.tgz" } }),
    packageFixture("dev-credentials", "1.1.0", { devDependencies: { test262: "https://github.com/tc39/test262#47ab262658cd97ae35c9a537808cac18fa4ab567" } }),
    packageFixture("dev-credentials", "1.2.0", { devDependencies: { tool: "https://127.0.0.1/callback#access_token=fixture-fragment-token&token_type=bearer" } }),
  ]);
  try {
    writeFileSync(join(directory, "package.json"), "{}");
    const env = { NPM_CONFIG_REGISTRY: registry.base };
    const refused = await runPm(target, directory, ["pm", "view", "dev-credentials@1.0.0", "--json"], env, 1);
    assert.doesNotMatch(refused, /fixture-password/);
    const fragment = await runPm(target, directory, ["pm", "view", "dev-credentials@1.2.0", "--json"], env, 1);
    assert.doesNotMatch(fragment, /fixture-fragment-token/);
    const shown = await runPm(target, directory, ["pm", "view", "dev-credentials@1.1.0", "--json"], env);
    assert.match(shown, /test262#47ab262658cd97ae35c9a537808cac18fa4ab567/);
  } finally {
    await registry.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

/** Search and open allowed, listing denied: the install finds package.json and fails only when it lists the directory. */
const unlistableMode = 0o311;

/** Whether this host denies listing an unlistable directory. A root with DAC override still lists it. */
function hostDeniesListing(): boolean {
  const directory = mkdtempSync(join(tmpdir(), "bun-wasm-conformance-listing-probe-"));
  try {
    chmodSync(directory, unlistableMode);
    readdirSync(directory);
    return false;
  } catch {
    return true;
  } finally {
    chmodSync(directory, 0o755);
    rmSync(directory, { recursive: true, force: true });
  }
}

/** A project directory that cannot be listed names itself, instead of a bare errno like `error: ENOENT`,
 * and `bun outdated --silent` still prints no error, as upstream. */
async function unlistableProjectDirectoryIsNamed(target: InstallFixtureTarget) {
  const directory = mkdtempSync(join(tmpdir(), "bun-wasm-conformance-unlistable-"));
  const project = join(directory, "project");
  try {
    mkdirSync(project);
    writeFileSync(join(project, "package.json"), JSON.stringify({ name: "unlistable-project", dependencies: {} }));
    chmodSync(project, unlistableMode);
    const options = { env: { PWD: "/project" }, expected: 1 };
    const install = await runInstallFixtureGuestStreams(target, directory, ["install"], options);
    assert.equal(install.stderr, 'error: EACCES: could not read the project directory "/project"\n', install.output);
    assert.doesNotMatch(install.stdout, /could not read/, install.output);
    const silent = await runInstallFixtureGuestStreams(target, directory, ["outdated", "--silent"], options);
    assert.equal(silent.stderr, "", silent.output);
    assert.doesNotMatch(silent.stdout, /error|could not read/i, silent.output);
  } finally {
    if (existsSync(project)) chmodSync(project, 0o755);
    rmSync(directory, { recursive: true, force: true });
  }
}

// A manifest cache entry written by an earlier packument adapter generation may lack
// releases the current adapter keeps. It must be refetched, not revalidated with a 304.
async function olderAdapterManifestCacheIsRefetched(target: InstallFixtureTarget) {
  const project = mkdtempSync(join(tmpdir(), "bun-wasm-conformance-cache-generation-"));
  const releases = [packageFixture("cache-generation", "1.0.0"), packageFixture("cache-generation", "1.1.0")];
  let published = 1;
  const ifNoneMatch: (string | undefined)[] = [];
  const server = createServer((req, res) => {
    const release = releases.find(item => req.url === `/tarballs/${item.manifest.version}.tgz`);
    if (release) return res.end(release.archive);
    if (req.url !== "/cache-generation") return res.writeHead(404).end();
    ifNoneMatch.push(req.headers["if-none-match"]);
    // The registry document is unchanged, so a conditional request gets a 304.
    const headers = { etag: "\"cache-generation\"", "cache-control": "public, max-age=0" };
    if (req.headers["if-none-match"] === headers.etag) return res.writeHead(304, headers).end();
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const versions = Object.fromEntries(releases.slice(0, published).map(item => [item.manifest.version, { ...item.manifest, dist: { tarball: `${base}/tarballs/${item.manifest.version}.tgz`, integrity: item.integrity } }]));
    res.writeHead(200, headers).end(JSON.stringify({ name: "cache-generation", "dist-tags": { latest: releases[published - 1]!.manifest.version }, versions }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const registry = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    writeFileSync(join(project, "package.json"), JSON.stringify({ name: "cache-generation-app", dependencies: { "cache-generation": "^1.0.0" } }));
    await runPm(target, project, ["install"], { NPM_CONFIG_REGISTRY: registry });
    assert.equal(readVersion(join(project, "node_modules/cache-generation/package.json")), "1.0.0");
    const entries = readdirSync(join(project, "cache")).filter(name => name.endsWith(".npm"));
    assert.equal(entries.length, 1, "expected one cached manifest");
    const entryPath = join(project, "cache", entries[0]!);
    const entry = readFileSync(entryPath);
    const wasiHeader = "#!/usr/bin/env bun\nbun-npm-manifest-v0.0.8-wasi2\n";
    assert.equal(entry.subarray(0, wasiHeader.length).toString("latin1"), wasiHeader);
    // Stand in for an entry an older adapter wrote: same bytes, the header it used.
    entry.write("#!/usr/bin/env bun\nbun-npm-manifest-cache-v0.0.8\n", 0, "latin1");
    writeFileSync(entryPath, entry);

    published = 2;
    rmSync(join(project, "node_modules"), { recursive: true, force: true });
    rmSync(join(project, "bun.lock"), { force: true });
    const before = ifNoneMatch.length;
    await runPm(target, project, ["install"], { NPM_CONFIG_REGISTRY: registry });
    assert.equal(readVersion(join(project, "node_modules/cache-generation/package.json")), "1.1.0");
    const requests = ifNoneMatch.slice(before);
    assert.ok(requests.length > 0, "older-generation cache entry was used without a request");
    assert.deepEqual(requests.filter(value => value !== undefined), [], "older-generation cache entry was revalidated");
  } finally {
    server.closeAllConnections();
    server.close();
    rmSync(project, { recursive: true, force: true });
  }
}

const listingDenied = hostDeniesListing();
// Skipped, not passed, where the host can list it anyway: the guest would then list it too.
if (!listingDenied) console.warn("skipping the unlistable project directory test: this host lists a mode 0311 directory (root with DAC override)");
for (const target of installFixtureTargets()) {
  test(`workspace $pkg overrides, catalogs, and isolated linker replay (${target.engine})`, () => workspaceIsolatedOverridesAndCatalogs(target), 120_000);
  test(`.npmrc scoped auth, 302 release tarballs, file:, and npm: aliases (${target.engine})`, () => npmrcRedirectAliasesAndLocalFiles(target), 120_000);
  test(`trusted lifecycle scripts, bin links, and bun pm subcommands (${target.engine})`, () => lifecycleBinsAndPmSubcommands(target), 120_000);
  test(`Next 16 WASM SWC companion and nocache failure cleanup (${target.engine})`, () => nextSwcWasmAndEphemeralCacheCleanup(target), 120_000);
  test(`existing native bun.lock replays with Wasm substitutions and companions (${target.engine})`, () => nativeLockfileReconcilesWasmSubstitutions(target), 120_000);
  test(`bun ci rejects missing lockfile and rollup@latest substitutes @rollup/wasm-node (${target.engine})`, () => frozenMissingLockfileAndRollupLatest(target), 120_000);
  test(`default native launcher runs root postinstall and honors --ignore-scripts (${target.engine})`, () => defaultNativeLauncherRootPostinstall(target), 120_000);
  test(`CLI routing (-- install, --conditions) and upstream platform-mismatch parity (${target.engine})`, () => cliRoutingAndUpstreamPlatformParity(target), 240_000);
  test(`bun x active leases, transitive refresh, and cache rm coordination (${target.engine})`, () => bunxActiveLeaseAndTransitiveRefresh(target), 240_000);
  test(`devDependency Git URLs keep registry releases resolvable (${target.engine})`, () => devDependencyGitUrlsKeepReleasesEligible(target), 120_000);
  test(`bun pm view keeps devDependency credentials out and shows Git refs (${target.engine})`, () => viewKeepsDevDependencyCredentialsOut(target), 120_000);
  test(`manifest cache entries from an older adapter generation are refetched (${target.engine})`, () => olderAdapterManifestCacheIsRefetched(target), 120_000);
  test.skipIf(!listingDenied)(`an unlistable project directory is named in the error (${target.engine})`, () => unlistableProjectDirectoryIsNamed(target), 120_000);
}
