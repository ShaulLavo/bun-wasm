import { expandedCiWorkflow } from "./fixtures/ci-jsc-workflow";
import { afterAll, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { needsJsc, needsRust } from "./ci-changes";
import { checkCommand, selectChecks } from "./test-checks";
import { installFixture, installFixtureHangMs, installFixtureTargets, installFixtureTestTimeout } from "./install-fixture-command";
import { runSubreaperProbe } from "./test-subreaper-command";

test("runtime tarball checks select each existing engine artifact once", () => {
  expect(installFixtureTargets({ BUN_WASM: "/wrong-single-core.wasm" }, "/fixture")).toEqual([
    { engine: "quickjs", wasm: "/fixture/dist/bun.wasm" },
    { engine: "jsc", wasm: "/fixture/dist/bun-jsc.wasm" },
    { engine: "browser", wasm: "/fixture/dist/bun-browser.wasm" },
  ]);
});

test("explicit source controls select one engine and its program without changing the matrix default", () => {
  expect(installFixtureTargets({ INSTALL_ENGINE: "quickjs", BUN_WASM: "/source-control.wasm" }, "/fixture")).toEqual([
    { engine: "quickjs", wasm: "/source-control.wasm" },
  ]);
  expect(installFixtureTargets({ INSTALL_ENGINE: "jsc" }, "/fixture")).toEqual([
    { engine: "jsc", wasm: "/fixture/dist/bun-jsc.wasm" },
  ]);
  expect(() => installFixtureTargets({ INSTALL_ENGINE: "invalid" }, "/fixture")).toThrow("Unknown install engine");
});

test("explicit CI subsets select only their producers", () => {
  expect(installFixtureTargets({ INSTALL_ENGINES: "quickjs,browser" }, "/fixture")).toEqual([
    { engine: "quickjs", wasm: "/fixture/dist/bun.wasm" },
    { engine: "browser", wasm: "/fixture/dist/bun-browser.wasm" },
  ]);
  expect(installFixtureTargets({ INSTALL_ENGINES: "quickjs,jsc,browser" }, "/fixture"))
    .toEqual(installFixtureTargets({}, "/fixture"));
  expect(installFixtureTargets({ INSTALL_ENGINES: "jsc" }, "/fixture")).toEqual([
    { engine: "jsc", wasm: "/fixture/dist/bun-jsc.wasm" },
  ]);
});

test.each(["", " ", "quickjs,", ",jsc", "quickjs,,browser", "quickjs,jsc,quickjs", "QuickJS", "quickjs, browser", "hermes", "quickjs browser"])("invalid CI subset %j fails instead of dropping checks", subset => {
  expect(() => installFixtureTargets({ INSTALL_ENGINES: subset }, "/fixture")).toThrow("INSTALL_ENGINES");
});

test.each([
  { INSTALL_ENGINE: "jsc" }, { INSTALL_ENGINE: "quickjs" }, { INSTALL_ENGINE: "" },
  { BUN_WASM: "/override.wasm" }, { BUN_WASM: "" },
])("CI subsets reject singular controls: %j", controls => {
  expect(() => installFixtureTargets({ ...controls, INSTALL_ENGINES: "quickjs,browser" }, "/fixture")).toThrow("INSTALL_ENGINES");
});

test.each(["quickjs", "jsc", "browser"])("singular %s retains its BUN_WASM override", engine => {
  expect(installFixtureTargets({ INSTALL_ENGINE: engine, BUN_WASM: "/custom.wasm" }, "/fixture"))
    .toEqual([{ engine, wasm: "/custom.wasm" }]);
});

const workflow = expandedCiWorkflow();

function workflowStep(name: string): string {
  const step = workflow.split(`      - name: ${name}\n`)[1];
  if (!step) throw new Error(`Missing workflow step: ${name}`);
  return step.split("\n      - ")[0]!;
}

function ciTargets(paths: readonly string[]) {
  const selection = workflowStep("Blocking native fixture checks").match(/INSTALL_ENGINES: \$\{\{ (.+) && '([^']+)' \|\| '([^']+)' \}\}/);
  if (!selection) throw new Error("Missing explicit installer producer selection");
  expect(selection[1]).toBe("needs.selection.outputs.jsc == 'true'");
  for (const name of ["Start the JSC Cargo guest build", "Build the JSC Cargo guest"]) {
    expect(workflowStep(name)).toContain(`if: ${selection[1]}\n`);
  }
  return installFixtureTargets({ INSTALL_ENGINES: needsJsc(paths) ? selection[2] : selection[3] }, "/fixture");
}

test.each(["crates/bunwasm-host/src/linked.rs", "crates/bunwasm-host/src/nested.rs", "scripts/browser-build.ts"])("Rust-only input %s never invokes nonexistent ordinary JSC", path => {
  expect(needsRust([path])).toBe(true);
  expect(needsJsc([path])).toBe(false);
  expect(ciTargets([path])).toEqual([
    { engine: "quickjs", wasm: "/fixture/dist/bun.wasm" },
    { engine: "browser", wasm: "/fixture/dist/bun-browser.wasm" },
  ]);
});

test("installer changes retain all nine tarball cases under the single blocking runtime owner", () => {
  expect(ciTargets(["scripts/install-tarballs.test.ts"])).toEqual(installFixtureTargets({}, "/fixture"));
  expect(selectChecks("runtime").filter(path => path === "scripts/install-tarballs.test.ts")).toHaveLength(1);
  expect(checkCommand("runtime").filter(path => path.endsWith("/install-tarballs.test.ts"))).toHaveLength(1);
  const step = workflowStep("Blocking native fixture checks");
  expect(step).not.toMatch(/(?:continue-on-error|if):/);
  expect(step.match(/bun scripts\/test-checks.ts native/g)).toHaveLength(1);
  expect(step).not.toContain("install-tarballs.test.ts");
  expect(workflowStep("Build the standard Browser guest once")).toContain('BROWSER_CARGO_TARGET_DIR="$CARGO_TARGET_DIR" JOBS=2 bash scripts/build-bun-browser.sh');
  expect(step).not.toContain("ln -s source-cache-browser");
});

let scratch: string | undefined;
afterAll(() => { if (scratch) rmSync(scratch, { recursive: true, force: true }); });

test("an explicitly selected missing JSC artifact fails the real fixture child boundary", async () => {
  scratch = mkdtempSync(join(tmpdir(), "bun-wasm-installer-selection-"));
  const launcher = join(scratch, "launcher.ts");
  // Source-only launcher: exercise argv, file loading and failure propagation without a guest build.
  writeFileSync(launcher, `#!${process.execPath}
import { readFileSync } from "node:fs";
const index = process.argv.indexOf("--wasm");
readFileSync(process.argv[index + 1]);
`, { mode: 0o700 });
  const previous = process.env.BUN_WASM_LAUNCHER;
  process.env.BUN_WASM_LAUNCHER = launcher;
  try {
    const [target] = installFixtureTargets({ INSTALL_ENGINES: "jsc" }, scratch);
    if (!target) throw new Error("Missing selected JSC target");
    expect(existsSync(target.wasm)).toBe(false);
    await expect(installFixture(scratch, "http://127.0.0.1:1", [], 0, true, [], target, 2000)).rejects.toThrow(/ENOENT.*bun-jsc\.wasm/);
  } finally {
    if (previous === undefined) delete process.env.BUN_WASM_LAUNCHER;
    else process.env.BUN_WASM_LAUNCHER = previous;
  }
}, 30_000);

async function launcherControl(source: string, run: (directory: string) => Promise<void>) {
  const directory = mkdtempSync(join(tmpdir(), "bun-wasm-installer-command-"));
  const launcher = join(directory, "launcher.ts");
  writeFileSync(launcher, `#!${process.execPath}\n${source}`, { mode: 0o700 });
  const previous = process.env.BUN_WASM_LAUNCHER;
  process.env.BUN_WASM_LAUNCHER = launcher;
  try { await run(directory); }
  finally {
    if (previous === undefined) delete process.env.BUN_WASM_LAUNCHER;
    else process.env.BUN_WASM_LAUNCHER = previous;
    rmSync(directory, { recursive: true, force: true });
  }
}

function controlInstall(directory: string, expected = 0, hangMs = 2000) {
  return installFixture(directory, "http://127.0.0.1:1", ["--frozen-lockfile"], expected, true, [], { engine: "jsc", wasm: "/recorded-source/bun-jsc.wasm" }, hangMs);
}

test("installer callers leave room for every command guard and teardown", () => {
  expect(installFixtureHangMs).toBeGreaterThan(30_000);
  for (const count of [1, 2, 3, 4]) expect(installFixtureTestTimeout(count)).toBeGreaterThan(count * installFixtureHangMs);
  const tarballs = readFileSync(new URL("./install-tarballs.test.ts", import.meta.url), "utf8");
  expect(Array.from(tarballs.matchAll(/installFixtureTestTimeout\((\d)\)/g), match => match[1])).toEqual(["3", "2", "4"]);
  const metadata = readFileSync(new URL("./install-metadata.test.ts", import.meta.url), "utf8");
  expect(Array.from(metadata.matchAll(/installFixtureTestTimeout\((\d)\)/g), match => match[1])).toEqual(["4", "2", "2", "2", "1", "1"]);
});

test("installer preserves exact successful and expected refusal output", async () => {
  await launcherControl('console.log("installed"); console.error("archive identity");', async directory => {
    expect(await controlInstall(directory)).toBe("installed\narchive identity\n");
  });
  await launcherControl('console.error("Integrity check failed"); process.exitCode = 1;', async directory => {
    expect(await controlInstall(directory, 1)).toBe("Integrity check failed\n");
    await expect(controlInstall(directory)).rejects.toThrow(/status=1 signal=null deadline=false[\s\S]*Integrity check failed/);
  });
}, 30_000);

test("installer distinguishes a native signal and spawn failure from its hang guard", async () => {
  await launcherControl('console.error("first failure"); process.kill(process.pid, "SIGTERM");', async directory => {
    await expect(controlInstall(directory)).rejects.toThrow(/engine=jsc wasm=\/recorded-source\/bun-jsc.wasm phase=native-load-compile-or-guest[\s\S]*status=null signal=SIGTERM deadline=false[\s\S]*first failure/);
    process.env.BUN_WASM_LAUNCHER = join(directory, "does-not-exist");
    await expect(controlInstall(directory)).rejects.toThrow(/deadline=false[\s\S]*ENOENT/);
  });
}, 30_000);

test("installer deadline stays failed even when termination exits zero", async () => {
  await launcherControl('process.on("SIGTERM", () => process.exit(0)); console.error("awaiting install"); setInterval(() => {}, 1000);', async directory => {
    await expect(controlInstall(directory, 0, 1000)).rejects.toThrow(/status=0 signal=null deadline=true[\s\S]*awaiting install/);
  });
}, 30_000);

test("installer kills a stuck child, retains its output and leaves an unrelated child alone", async () => {
  const unrelated = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const unrelatedClosed = new Promise<void>(resolve => unrelated.once("close", () => resolve()));
  try {
    await launcherControl('process.on("SIGTERM", () => {}); console.error("stuck install"); setInterval(() => {}, 1000);', async directory => {
      await expect(controlInstall(directory, 0, 1000)).rejects.toThrow(/status=null signal=SIGKILL deadline=true[\s\S]*stuck install/);
    });
    if (!unrelated.pid) throw new Error("Missing unrelated child PID");
    expect(process.kill(unrelated.pid, 0)).toBe(true);
  } finally {
    unrelated.kill("SIGKILL");
    await unrelatedClosed;
  }
}, 30_000);

for (const mode of ["exit", "hang"] as const) {
  test(`installer drains inherited descendants on ${mode} before fixture cleanup`, async () => {
    await launcherControl(`import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const descendant = spawn(process.execPath, ["-e", 'console.log(process.pid); setInterval(() => {}, 1000);'], { stdio: ["ignore", "pipe", "inherit"] });
descendant.stdout.once("data", bytes => {
  writeFileSync("descendant", String(bytes).trim());
  console.error("descendant ready");
  ${mode === "exit" ? "process.exit(0);" : 'process.on("SIGTERM", () => process.exit(0));'}
});
setInterval(() => {}, 1000);
`, async directory => {
      if (mode === "exit") expect(await controlInstall(directory)).toBe("descendant ready\n");
      else await expect(controlInstall(directory, 0, 1000)).rejects.toThrow(/deadline=true[\s\S]*descendant ready/);
      const pid = Number(readFileSync(join(directory, "descendant"), "utf8"));
      expect(() => process.kill(pid, 0)).toThrow("ESRCH");
    });
  }, 30_000);
}

for (const mode of ["setup", "validation", "pending-setup", "drain-exit", "drain-deadline", "drain-ownership"]) {
  test.skipIf(process.platform !== "linux")(`installer owns direct child close when lifecycle ${mode} fails`, () => {
    const result = runSubreaperProbe([join(import.meta.dir, "fixtures/install-fixture-cleanup-control.ts"), mode], 20_000);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`${mode}: child close observed before fixture removal; no child survives; unrelated peer safe`);
  }, 30_000);
}
