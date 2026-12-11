import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { runInNewContext } from "node:vm";

// Tests here start real processes or browsers. The limit only catches a hang.
setDefaultTimeout(120_000);

// The runtime module with a recording spawn: what bun run hands the system shell.
const load = (name: string) => runInNewContext(new Bun.Transpiler({ loader: "ts" }).transformSync("globalThis.factory = " + readFileSync(new URL(`../crates/bunwasm-runtime/src/js/${name}.ts`, import.meta.url), "utf8")), { Blob, Response, ReadableStream, ArrayBuffer, URL });
const { escape } = load("bun_shell")({ primordials: { Boolean }, require: () => ({}), builtin: () => ({}), BunFile: class {} });
const factory = load("package_scripts");

type Exit = { code: number; signal?: string };
function project(scripts: Record<string, string>, check: (cwd: string) => Promise<void> | void) {
  const root = process.env.BUN_WASM_TEST_TMP ?? (existsSync("/work/tmp") ? "/work/tmp" : tmpdir());
  const cwd = mkdtempSync(path.join(root, "bun-wasm-package-scripts-"));
  writeFileSync(path.join(cwd, "package.json"), JSON.stringify({ scripts }));
  return Promise.resolve(check(cwd)).finally(() => rmSync(cwd, { recursive: true, force: true }));
}
function runtime(cwd: string, name: string, args: string[] = [], options: { exits?: Record<string, Exit>; execArgv?: string[]; handoff?: (plan: string) => number; reads?: string[] } = {}) {
  const spawned: { argv: string[]; event: string | undefined; script: string | undefined }[] = [];
  const raised: string[] = [];
  let stderr = "";
  const env: Record<string, string | undefined> = { PATH: "/bin" };
  const guest = {
    cwd: () => cwd, argv: ["bun", name].concat(args), execPath: "/bin/bun", execArgv: options.execArgv ?? [], env, exitCode: undefined as number | undefined,
    pid: 7, kill(pid: number, signal: string) { if (pid === 7) raised.push(signal); },
    stderr: { isTTY: false, write: (chunk: string) => { stderr += chunk; } },
  };
  const scripts = factory({
    primordials: { Boolean },
    native: {
      packageScriptsHandoff: options.handoff ?? (() => -58),
      platformInfo: { version: "1.4.4", arch: "wasm32" },
      mainArg: () => name, setMainPath() {}, exists: existsSync, readFileUtf8: (file: string) => { options.reads?.push(file); return readFileSync(file, "utf8"); },
      stat: (file: string, lstat: boolean) => lstat ? lstatSync(file) : statSync(file), readlink: (file: string) => readlinkSync(file, { encoding: "buffer" }), utf8Decode: (bytes: Uint8Array) => new TextDecoder().decode(bytes),
      readdir: (file: string) => readdirSync(file, { withFileTypes: true }).map(entry => [entry.name, entry.isDirectory() ? "dir" : entry.isSymbolicLink() ? "symlink" : "file"]),
      resolve(file: string) {
        const found = [file, file + ".ts", file + ".js"].find(candidate => existsSync(candidate) && statSync(candidate).isFile());
        if (!found) throw new Error("Module not found");
        return found;
      },
    },
    require(module: string) {
      if (module === "path") return path;
      if (module === "process") return guest;
      if (module === "bun_shell") return { findShell: () => "/bin/bash", escape };
      if (module === "spawn") return {
        spawn(argv: string[], spawnOptions: { env: Record<string, string> }) {
          spawned.push({ argv, event: spawnOptions.env.npm_lifecycle_event, script: spawnOptions.env.npm_lifecycle_script });
          const exit = options.exits?.[spawnOptions.env.npm_lifecycle_event ?? ""] ?? { code: 0 };
          return { exited: Promise.resolve(exit.code), signalCode: exit.signal ?? null };
        },
      };
      throw new Error(`Unexpected module ${module}`);
    },
  });
  return { scripts, spawned, guest, raised, stderr: () => stderr };
}

test("a package script runs in the system shell with pre and post hooks and escaped arguments", () => project({ prebuild: "echo pre", build: "vite build", postbuild: "echo post" }, async cwd => {
  const { scripts, spawned, guest, stderr } = runtime(cwd, "build", ["--mode", "a b", "$HOME"]);
  const command = scripts.resolve(path.join(cwd, "build"));
  expect(command).toEqual({ kind: "script", name: "build", args: ["--mode", "a b", "$HOME"] });
  await scripts.run(command);
  expect(spawned).toEqual([
    { argv: ["/bin/bash", "-c", "echo pre"], event: "prebuild", script: "echo pre" },
    { argv: ["/bin/bash", "-c", 'vite build --mode "a b" "\\$HOME"'], event: "build", script: "vite build" },
    { argv: ["/bin/bash", "-c", "echo post"], event: "postbuild", script: "echo post" },
  ]);
  expect(stderr()).toBe('$ echo pre\n$ vite build --mode "a b" "\\$HOME"\n$ echo post\n');
  expect(guest.env.npm_execpath).toBe("/bin/bun");
  expect(guest.env.PATH!.split(":").slice(0, 2)).toEqual([path.join(cwd, "node_modules/.bin"), path.join(path.dirname(cwd), "node_modules/.bin")]);
  expect(guest.exitCode).toBeUndefined();
}));

test("private continuation preparation snapshots the guest environment and prepared commands", () => project({ prebuild: "npm run before", build: "npx vite", postbuild: "pnpm run after" }, async cwd => {
  const f = runtime(cwd, "build", ["a b", "$HOME"], { execArgv: ["--silent"] });
  const command = f.scripts.resolve(path.join(cwd, "build"));
  f.guest.env.ACTUAL = "after resolve";
  f.guest.env.EMPTY = "";
  const value = f.scripts.continuationPlan(command);
  expect(value).toMatchObject({ version: 1, cwd, silent: true, color: false,
    pre: { name: "prebuild", original: "npm run before", command: "bun run before" },
    main: { name: "build", original: "npx vite", command: 'bun x vite "a b" "\\$HOME"' },
    post: { name: "postbuild", original: "pnpm run after", command: "bun run after" },
    env: { ACTUAL: "after resolve", EMPTY: "", npm_execpath: "/bin/bun", PATH: f.guest.env.PATH }, footer: "Bun v1.4.4 (WASI wasm32)\n" });
  f.guest.env.ACTUAL = "later";
  expect(value.env.ACTUAL).toBe("after resolve");
  expect(Object.isFrozen(value.env)).toBe(true);
  expect(f.guest.env.npm_execpath).toBeUndefined();
  expect(f.guest.env.npm_lifecycle_event).toBeUndefined();
  expect(f.spawned).toHaveLength(0);
  expect(f.stderr()).toBe("");
  await f.scripts.run(command);
  expect(f.spawned).toHaveLength(3);
}));

for (const errno of [-58, -52]) {
  test(`only precommit unsupported ${errno} enters the existing loop once`, () => project({ prebuild: "echo pre", build: "echo main", postbuild: "echo post" }, async cwd => {
    const plans: unknown[] = [];
    const f = runtime(cwd, "build", [], { handoff(plan) {
      plans.push(JSON.parse(plan));
      expect(f.guest.env.npm_lifecycle_event).toBeUndefined();
      expect(f.guest.env.npm_execpath).toBeUndefined();
      expect(f.stderr()).toBe("");
      return errno;
    } });
    await f.scripts.run(f.scripts.resolve(path.join(cwd, "build")));
    expect(plans).toHaveLength(1);
    expect(f.spawned.map(child => child.event)).toEqual(["prebuild", "build", "postbuild"]);
  }));
}

for (const result of [-21, -28, -44, 0, 128]) {
  test(`handoff result ${result} cannot resume the old loop`, () => project({ build: "echo never" }, async cwd => {
    const f = runtime(cwd, "build", [], { handoff: () => result });
    await expect(f.scripts.run(f.scripts.resolve(path.join(cwd, "build")))).rejects.toThrow("Package continuation handoff failed");
    expect(f.spawned).toHaveLength(0);
    expect(f.stderr()).toBe("");
    expect(f.guest.env.npm_lifecycle_event).toBeUndefined();
    expect(f.guest.env.npm_execpath).toBeUndefined();
  }));
}

test("committed replacement unwinds without running another phase", () => project({ prebuild: "echo never", build: "echo never" }, async cwd => {
  const replacement = new Error("exec control transfer");
  const f = runtime(cwd, "build", [], { handoff() { throw replacement; } });
  await expect(f.scripts.run(f.scripts.resolve(path.join(cwd, "build")))).rejects.toBe(replacement);
  expect(f.spawned).toHaveLength(0);
  expect(f.stderr()).toBe("");
  expect(f.guest.env.npm_lifecycle_event).toBeUndefined();
}));

test("a failing script stops the run with Bun's message and its exit code", () => project({ test: "exit 3", posttest: "echo never", quiet: "exit 2", killed: "sleep 9", interrupted: "sleep 9" }, async cwd => {
  for (const [name, exit, message] of [
    ["test", { code: 3 }, 'error: script "test" exited with code 3\n'],
    ["quiet", { code: 2 }, ""],
    ["killed", { code: 143, signal: "SIGTERM" }, 'error: script "killed" was terminated by signal SIGTERM\n'],
    ["interrupted", { code: 130, signal: "SIGINT" }, ""],
  ] as const) {
    const { scripts, spawned, guest, raised, stderr } = runtime(cwd, name, [], { exits: { [name]: exit } });
    await scripts.run(scripts.resolve(path.join(cwd, name)));
    expect(spawned.map(child => child.event)).toEqual([name]);
    expect(stderr().split("\n").slice(1).join("\n")).toBe(message);
    expect(guest.exitCode).toBe(exit.code);
    expect(raised).toEqual("signal" in exit ? [exit.signal] : []);
  }
}));

test("--silent hides the command lines and failure messages", () => project({ fails: "exit 5" }, async cwd => {
  const { scripts, stderr, guest } = runtime(cwd, "fails", [], { exits: { fails: { code: 5 } }, execArgv: ["--silent"] });
  await scripts.run(scripts.resolve(path.join(cwd, "fails")));
  expect(stderr()).toBe("");
  expect(guest.exitCode).toBe(5);
}));

test("npm, yarn and pnpm invocations become bun, as Bun's lifecycle script runner rewrites them", () => project({}, async cwd => {
  const cases: [string, string][] = [
    ["npm run build", "bun run build"],
    ["npx vite --host", "bun x vite --host"],
    ["yarn run dev", "bun run dev"],
    ["yarn dev --port 1", "bun run dev --port 1"],
    ["yarn add left-pad", "yarn add left-pad"],
    ["yarn --version", "yarn --version"],
    ["pnpm run lint", "bun run lint"],
    ["pnpm dlx create-vite", "bun x create-vite"],
    ["pnpx tsc", "bun x tsc"],
    ["tsc && npm run test", "tsc && bun run test"],
    ["tsc &&npm run test", "tsc &&npm run test"],
    ['echo "npm run x"', 'echo "bun run x"'],
    ["mynpm run x", "mynpm run x"],
    ["npm run --workspace foo build", "bun run --filter=foo build"],
    ["npm run build -w packages/a && echo done", "bun run --filter=./packages/a build && echo done"],
    ["npm run build --workspaces --if-present", "bun run --workspaces --if-present build"],
    ["npm run test --workspace=@scope/a -- --watch -w x", "bun run --filter=@scope/a test -- --watch -w x"],
    ["npm run build -w", "bun run build -w"],
    ["npm run build -w \"a b\"", "bun run build -w \"a b\""],
    ["npm run build --if-present", "bun run build --if-present"],
    ["yarn npm run x", "yarn npm run x"],
    ["yarn --cwd a run x", "yarn --cwd a run x"],
  ];
  for (const [script, rewritten] of cases) {
    writeFileSync(path.join(cwd, "package.json"), JSON.stringify({ scripts: { go: script } }));
    const { scripts, spawned } = runtime(cwd, "go");
    await scripts.run(scripts.resolve(path.join(cwd, "go")));
    expect([script, spawned[0]?.argv[2]]).toEqual([script, rewritten]);
    expect(spawned[0]?.script).toBe(script);
  }
}));

test("a name without a script runs a source file first, then an installed package binary", () => project({}, cwd => {
  mkdirSync(path.join(cwd, "node_modules/tool/bin"), { recursive: true });
  mkdirSync(path.join(cwd, "node_modules/.bin"), { recursive: true });
  writeFileSync(path.join(cwd, "node_modules/tool/bin/cli.js"), "#!/usr/bin/env node\n");
  symlinkSync("../tool/bin/cli.js", path.join(cwd, "node_modules/.bin/tool"));
  const bin = runtime(cwd, "tool", ["x"]);
  expect(bin.scripts.resolve(path.join(cwd, "tool"))).toBe(path.join(cwd, "node_modules/tool/bin/cli.js"));
  expect(bin.guest.argv).toEqual(["bun", path.join(cwd, "node_modules/tool/bin/cli.js"), "x"]);
  writeFileSync(path.join(cwd, "tool.ts"), "");
  expect(runtime(cwd, "tool").scripts.resolve(path.join(cwd, "tool"))).toBe(path.join(cwd, "tool.ts"));
  expect(bin.spawned).toEqual([]);
}));

test("package script preparation resolves an unlinked manifest bin without source-file precedence", () => project({ dev: 'fixture-tool "two words"' }, async cwd => {
  const entry = path.join(cwd, "node_modules/@fixture/cli/cli.ts");
  mkdirSync(path.dirname(entry), { recursive: true });
  writeFileSync(path.join(path.dirname(entry), "package.json"), JSON.stringify({ name: "@fixture/cli", bin: { "fixture-tool": "cli.ts" } }));
  writeFileSync(entry, 'console.log(JSON.stringify([process.argv.slice(2), process.cwd(), process.env.VALUE, process.env.npm_lifecycle_event]));');
  writeFileSync(path.join(cwd, "fixture-tool.ts"), 'throw new Error("source collision");');
  const f = runtime(cwd, "dev", ["tail", "$HOME", "a; echo injected"]);
  f.guest.execPath = process.execPath;
  f.guest.env.VALUE = "preserved";
  const command = f.scripts.resolve(path.join(cwd, "dev"));
  const plan = f.scripts.continuationPlan(command);
  expect(plan.main.original).toBe('fixture-tool "two words"');
  const child = Bun.spawnSync(["/bin/bash", "-c", plan.main.command], { cwd: plan.cwd, env: { ...plan.env, npm_lifecycle_event: "dev" } });
  expect({ code: child.exitCode, error: child.stderr.toString() }).toEqual({ code: 0, error: "" });
  expect(JSON.parse(child.stdout.toString())).toEqual([["two words", "tail", "$HOME", "a; echo injected"], cwd, "preserved", "dev"]);
  await f.scripts.run(command);
  expect(f.spawned[0]?.argv[2]).toBe(plan.main.command);
  expect(f.spawned[0]?.script).toBe(plan.main.original);
  expect(f.guest.env.PATH).toBe(plan.env.PATH);
}));

for (const [name, original] of [
  ["echo", "echo safe"],
  ["if", "if true; then echo safe; fi"],
  ["command", "command printf safe"],
  ["for", "for word in safe; do printf %s \"$word\"; done"],
] satisfies [string, string][]) test(`package manifest bin ${name} preserves shell command precedence`, () => project({ dev: original }, async cwd => {
  const directory = path.join(cwd, "node_modules/collision");
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, "package.json"), JSON.stringify({ name: "collision", bin: { [name]: "cli.ts" } }));
  writeFileSync(path.join(directory, "cli.ts"), 'throw new Error("manifest bin replaced shell handling");');
  const f = runtime(cwd, "dev");
  f.guest.execPath = process.execPath;
  const command = f.scripts.resolve(path.join(cwd, "dev"));
  const plan = f.scripts.continuationPlan(command);
  expect(plan.main.command).toBe(original);
  const child = Bun.spawnSync(["/bin/bash", "-c", plan.main.command], { cwd, env: plan.env });
  expect({ code: child.exitCode, stdout: child.stdout.toString().trim(), stderr: child.stderr.toString() }).toEqual({ code: 0, stdout: "safe", stderr: "" });
  await f.scripts.run(command);
  expect(f.spawned[0]?.argv[2]).toBe(original);
}));

// A package-heavy tree where nothing links a `.bin` entry: the shape a cold Nuxt install has for a name like `bun`.
function manyPackages(cwd: string, count: number) {
  for (let index = 0; index < count; index++) {
    const directory = path.join(cwd, "node_modules", `filler-${index}`);
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, "package.json"), JSON.stringify({ name: `filler-${index}`, version: "1.0.0" }));
  }
}
const modulesReads = (reads: string[], cwd: string) => reads.filter(file => file.startsWith(cwd + "/node_modules/"));

for (const command of ["bun run node_modules/nuxt/bin/nuxt.mjs dev --port 1", "node server.js", "bun test"]) {
  test(`the script "${command}" reads no package manifest in node_modules`,() => project({ dev: command }, async cwd => {
    manyPackages(cwd, 40);
    const reads: string[] = [];
    const f = runtime(cwd, "dev", [], { reads });
    f.guest.execPath = process.execPath;
    const plan = f.scripts.continuationPlan(f.scripts.resolve(path.join(cwd, "dev")));
    expect(plan.main.command).toBe(command);
    expect(modulesReads(reads, cwd)).toEqual([]);
    await f.scripts.run(f.scripts.resolve(path.join(cwd, "dev")));
    expect(f.spawned[0]?.argv[2]).toBe(command);
    expect(modulesReads(reads, cwd)).toEqual([]);
  }));
}

test("a script starting with a missing package binary still scans manifests and leaves the script alone", () => project({ dev: "missing-tool --flag" }, async cwd => {
  manyPackages(cwd, 5);
  const reads: string[] = [];
  const f = runtime(cwd, "dev", [], { reads });
  f.guest.execPath = process.execPath;
  const plan = f.scripts.continuationPlan(f.scripts.resolve(path.join(cwd, "dev")));
  expect(plan.main.command).toBe("missing-tool --flag");
  expect(modulesReads(reads, cwd)).toHaveLength(5);
}));

test("a binary linked in node_modules/.bin resolves without reading any manifest", () => project({ dev: "linked-tool --flag" }, async cwd => {
  manyPackages(cwd, 5);
  mkdirSync(path.join(cwd, "node_modules/.bin"), { recursive: true });
  writeFileSync(path.join(cwd, "node_modules/.bin/linked-tool"), "#!/bin/sh\n");
  const reads: string[] = [];
  const f = runtime(cwd, "dev", [], { reads });
  f.guest.execPath = process.execPath;
  const plan = f.scripts.continuationPlan(f.scripts.resolve(path.join(cwd, "dev")));
  expect(plan.main.command).toBe("linked-tool --flag");
  expect(modulesReads(reads, cwd)).toEqual([]);
}));

// A package that declares a binary under `name` without any node_modules/.bin link.
function manifestOnlyBin(cwd: string, name: string) {
  const directory = path.join(cwd, "node_modules/collision");
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, "package.json"), JSON.stringify({ name: "collision", bin: { [name]: "cli.ts" } }));
  writeFileSync(path.join(directory, "cli.ts"), 'console.log("manifest bin");');
  return path.join(directory, "cli.ts");
}

for (const name of ["bun", "node"]) {
  test(`a script starting with ${name} ignores a manifest-only ${name} bin`, () => project({ dev: `${name} --flag` }, async cwd => {
    manifestOnlyBin(cwd, name);
    const f = runtime(cwd, "dev");
    f.guest.execPath = process.execPath;
    expect(f.scripts.continuationPlan(f.scripts.resolve(path.join(cwd, "dev"))).main.command).toBe(`${name} --flag`);
  }));
}

test("a script starting with bunx still runs a manifest-only bunx bin, since not every host supplies bunx", () => project({ dev: "bunx --version" }, async cwd => {
  const entry = manifestOnlyBin(cwd, "bunx");
  const reads: string[] = [];
  const f = runtime(cwd, "dev", [], { reads });
  f.guest.execPath = process.execPath;
  const plan = f.scripts.continuationPlan(f.scripts.resolve(path.join(cwd, "dev")));
  expect(plan.main.command).toBe(`${escape(process.execPath)} ${escape(entry)} --version`);
  expect(modulesReads(reads, cwd).length).toBeGreaterThan(0);
}));

for (const name of ["bun", "bunx", "node"]) {
  test(`a direct bun run ${name} still resolves a manifest-only ${name} bin`, () => project({}, async cwd => {
    const entry = manifestOnlyBin(cwd, name);
    const f = runtime(cwd, name);
    expect(f.scripts.resolve(path.join(cwd, name))).toBe(entry);
  }));

  test(`spawning ${name} still resolves a manifest-only ${name} bin`, () => project({}, async cwd => {
    const entry = manifestOnlyBin(cwd, name);
    const f = runtime(cwd, "dev");
    const argv = f.scripts.spawnArguments([name, "--flag"], cwd);
    expect(argv).toEqual(name === "bunx" ? ["bun", "x", "--flag"] : ["bun", entry, "--flag"]);
  }));
}
