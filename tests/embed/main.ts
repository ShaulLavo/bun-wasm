// The page behind scripts/embed-browser.test.ts. It imports only the public `bun-wasm` and
// `waffle` exports and runs the example from docs/guides/embed-in-a-page.md.
import { createRuntime } from "waffle";
import { installBunAdapters, runBun, startBun, type BunRunResult } from "bun-wasm";

// A Vite app gets these from `bun-wasm/worker?worker&url` and friends; the test bundles the
// same worker sources under these names.
const workerUrl = "/worker.js";
const notificationWorkerUrl = "/notification-worker.js";
// The documented example omits `asset` and downloads the published guest. The test swaps in
// the guest built from this commit, so it checks that commit rather than the published one.
const asset = await (await fetch("/guest.json")).json();

/** Logs the scenario that starts next, so scripts/embed-browser.test.ts can name the one a hang stopped in. */
function step(name: string): void {
  console.debug(`embed step: ${name}`);
}

function summary(result: BunRunResult) {
  return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr, stopped: result.stopped };
}

async function scenarios() {
  // The documented example, line for line apart from `asset`.
  step("documented example");
  const runtime = createRuntime({ filesystem: { mode: "memory" }, workers: { fs: "/fs-worker.js" } });
  await installBunAdapters(runtime, { workerUrl, notificationWorkerUrl, asset });
  const { exitCode, stdout } = await runBun(runtime, ["-e", "console.log(Bun.version)"]);

  // Collected output is a pipe, not a terminal: no colour codes around inspected values.
  step("inspected output");
  const inspected = await runBun(runtime, ["-e", "console.log({ a: 1 }); console.error([true]); console.log(process.stdout.isTTY ?? false)"]);
  // Asked for, a terminal is what Bun sees, and it colours inspected values.
  step("terminal output");
  const terminal = await runBun(runtime, ["-e", "console.log(process.stdout.isTTY ?? false)"], { terminal: true });

  await runtime.filesystem.mkdirp("/app");
  await runtime.filesystem.writeFile("/app/index.ts", "const greeting: string = 'hello from TypeScript';\nconsole.log(greeting);\nconsole.error('to stderr');\nprocess.exit(3);\n");
  step("TypeScript entry");
  const typescript = await runBun(runtime, ["index.ts"], { cwd: "/app" });

  await runtime.filesystem.writeFile("/app/math.test.ts", "import { expect, test } from 'bun:test';\ntest('adds', () => { expect(1 + 2).toBe(3); });\n");
  step("bun test");
  const tests = await runBun(runtime, ["test"], { cwd: "/app" });

  // Verified `asset.pm` loads bun-pm.wasm on first `bun install`.
  await runtime.filesystem.writeFile("/app/package.json", JSON.stringify({ name: "app" }));
  step("bun install with asset.pm");
  const install = await runBun(runtime, ["install"], { cwd: "/app" });

  const chunks: string[] = [];
  step("piped stdin");
  const stdin = await runBun(runtime, ["-e", "process.stdin.pipe(process.stdout)"], {
    stdin: "piped input\n",
    onStdout: chunk => { chunks.push(new TextDecoder().decode(chunk)); },
  });

  step("kill a running server");
  const running = Promise.withResolvers<void>();
  const server = startBun(runtime, ["-e", "setInterval(() => {}, 1000); console.log('running')"], { onStdout: () => { running.resolve(); } });
  await running.promise;
  await server.kill();
  const killed = await server.result;

  // An async callback is refused: its failure would otherwise vanish while Bun exits 0.
  const asyncCallback = async () => { throw new Error("async output callback"); };
  step("async output callback");
  const refused = await runBun(runtime, ["-e", "console.log('x')"], {
    onStdout: asyncCallback as unknown as () => undefined,
  }).then(() => "resolved", (error: unknown) => String(error));

  step("dispose the first runtime");
  await runtime.dispose();

  // Direct tarball downloads trigger network.rewritePackageUrl with kind === "tarball".
  step("tarball URL rewrite");
  const rewriteRuntime = createRuntime({ filesystem: { mode: "memory" }, workers: { fs: "/fs-worker.js" } });
  const rewrittenKinds: string[] = [];
  await installBunAdapters(rewriteRuntime, {
    workerUrl,
    notificationWorkerUrl,
    asset,
    network: {
      rewritePackageUrl(request) {
        rewrittenKinds.push(request.kind);
        if (request.url.endsWith("/missing.tgz")) {
          return { url: `${location.origin}/tarballs/rewritten.tgz`, credentials: "omit" };
        }
        return undefined;
      },
    },
  });
  await rewriteRuntime.filesystem.mkdirp("/rewrite-app");
  await rewriteRuntime.filesystem.writeFile("/rewrite-app/package.json", JSON.stringify({
    name: "rewrite-app",
    dependencies: { "rewritten-pkg": `${location.origin}/missing.tgz` },
  }));
  const tarballRewrite = await runBun(rewriteRuntime, ["install"], { cwd: "/rewrite-app" });
  const installedBytes = await rewriteRuntime.filesystem.readFile("/rewrite-app/node_modules/rewritten-pkg/package.json");
  const installedName = JSON.parse(new TextDecoder().decode(installedBytes)).name;
  step("dispose the rewrite runtime");
  await rewriteRuntime.dispose();

  // Cold `bun x` works when Bun is registered only at a custom executable path.
  step("cold bun x at a custom path");
  const customRuntime = createRuntime({ filesystem: { mode: "memory" }, workers: { fs: "/fs-worker.js" } });
  await installBunAdapters(customRuntime, {
    workerUrl,
    notificationWorkerUrl,
    asset,
    executables: ["/opt/bun/browser"],
  });
  await customRuntime.filesystem.mkdirp("/custom-app");
  const customBunx = await runBun(customRuntime, ["x", "review-tool"], {
    cwd: "/custom-app",
    executable: "/opt/bun/browser",
    env: { NPM_CONFIG_REGISTRY: `${location.origin}/registry` },
  });
  step("dispose the custom-path runtime");
  await customRuntime.dispose();

  // Cold `bunx` alias routes its internal install through sibling `bun` (not `bunx install`)
  // and cold `bun x` reads the project's `bunfig.toml` registry without NPM_CONFIG_REGISTRY.
  step("cold bunx alias");
  const bunxRuntime = createRuntime({ filesystem: { mode: "memory" }, workers: { fs: "/fs-worker.js" } });
  await installBunAdapters(bunxRuntime, {
    workerUrl,
    notificationWorkerUrl,
    asset,
    executables: ["/bin/bun", "/bin/bunx"],
  });
  await bunxRuntime.filesystem.mkdirp("/node_modules/.bin");
  await bunxRuntime.filesystem.writeFile("/node_modules/.bin/install", "#!/bin/bun\nconsole.log('decoy-install-ran');\n");
  await bunxRuntime.filesystem.mkdirp("/bunx-alias-app");
  const bunxAlias = await runBun(bunxRuntime, ["review-tool@1.0.0"], {
    cwd: "/bunx-alias-app",
    executable: "/bin/bunx",
    env: { NPM_CONFIG_REGISTRY: `${location.origin}/registry` },
  });
  await bunxRuntime.filesystem.mkdirp("/bunfig-app");
  await bunxRuntime.filesystem.writeFile(
    "/bunfig-app/bunfig.toml",
    `[install]\nregistry = ${JSON.stringify(`${location.origin}/registry`)}\n[install.lockfile]\nsave = false\n`,
  );
  step("bun x with a bunfig registry");
  const bunfigBunx = await runBun(bunxRuntime, ["x", "review-tool@1.0.0"], {
    cwd: "/bunfig-app",
  });
  step("repeated bun x");
  const bunfigBunxRepeat = await runBun(bunxRuntime, ["x", "review-tool@1.0.0"], {
    cwd: "/bunfig-app",
  });
  step("dispose the bunx runtime");
  await bunxRuntime.dispose();

  // Overriding only the core URL via `wasmUrl` must still honor a verified `asset.pm` descriptor.
  step("core mirror with a verified pm");
  const verifiedPm = await (await fetch("/verified-pm.json")).json();
  const mirrorRuntime = createRuntime({ filesystem: { mode: "memory" }, workers: { fs: "/fs-worker.js" } });
  await installBunAdapters(mirrorRuntime, {
    workerUrl,
    notificationWorkerUrl,
    asset: { ...asset, pm: verifiedPm },
    wasmUrl: "/mirror/guest.wasm",
  });
  await mirrorRuntime.filesystem.mkdirp("/mirror-app");
  await mirrorRuntime.filesystem.writeFile("/mirror-app/package.json", JSON.stringify({ name: "mirror-app" }));
  const mirrorCoreInstall = await runBun(mirrorRuntime, ["install"], { cwd: "/mirror-app" });
  step("dispose the mirror runtime");
  await mirrorRuntime.dispose();

  return {
    example: { exitCode, stdout },
    inspected: summary(inspected),
    terminal: summary(terminal),
    typescript: summary(typescript),
    tests: summary(tests),
    install: summary(install),
    tarballRewrite: { ...summary(tarballRewrite), rewrittenKinds, installedName },
    customBunx: summary(customBunx),
    bunxAlias: summary(bunxAlias),
    bunfigBunx: summary(bunfigBunx),
    bunfigBunxRepeat: summary(bunfigBunxRepeat),
    mirrorCoreInstall: summary(mirrorCoreInstall),
    stdin: { ...summary(stdin), chunks: chunks.join("") },
    killed: summary(killed),
    refused,
  };
}

/**
 * The guide's zero-configuration path: no `asset`, so the published guest from
 * `BUN_WASM_ASSET` downloads. `bun test` needs a guest that matches this host, so a stale
 * published guest fails here.
 */
async function publishedDefault() {
  step("published guest download");
  const runtime = createRuntime({ filesystem: { mode: "memory" }, workers: { fs: "/fs-worker.js" } });
  await installBunAdapters(runtime, { workerUrl, notificationWorkerUrl });
  await runtime.filesystem.mkdirp("/app");
  await runtime.filesystem.writeFile("/app/package.json", JSON.stringify({ name: "published-app" }));
  await runtime.filesystem.writeFile("/app/math.test.ts", "import { expect, test } from 'bun:test';\ntest('adds', () => { expect(1 + 2).toBe(3); });\n");
  step("published guest bun test");
  const tests = await runBun(runtime, ["test"], { cwd: "/app" });
  step("published guest bun install");
  const install = await runBun(runtime, ["install"], { cwd: "/app" });
  step("dispose the published runtime");
  await runtime.dispose();
  return { tests: summary(tests), install: summary(install) };
}

try {
  Reflect.set(globalThis, "embedResult", { ok: true, ...await scenarios(), published: await publishedDefault() });
} catch (error) {
  Reflect.set(globalThis, "embedResult", { ok: false, error: error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error) });
}
