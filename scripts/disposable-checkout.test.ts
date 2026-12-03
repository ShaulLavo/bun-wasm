import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkoutPaths, disposableCheckout, disposableEnv } from "./disposable-checkout.ts";

const scratch: string[] = [];
afterEach(() => { for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true }); });

function directory(): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "bun-wasm-disposable-checkout-test-")));
  scratch.push(path);
  return path;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

// A committed checkout plus a separate directory standing for anything outside it.
function fixture(commit = true) {
  const root = directory();
  const checkout = join(root, "checkout");
  const outside = join(root, "outside");
  mkdirSync(join(checkout, "src"), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(outside, "config.json"), "outside\n");
  writeFileSync(join(checkout, "src/config.json"), "inside\n");
  writeFileSync(join(checkout, ".gitignore"), "node_modules\n");
  git(checkout, "init", "-q", "-b", "fixture");
  if (!commit) return { checkout, outside, parent: directory() };
  git(checkout, "add", ".");
  git(checkout, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", "-m", "fixture");
  return { checkout, outside, parent: directory() };
}

function copyOf(checkout: string, parent: string): string {
  return disposableCheckout(checkout, checkoutPaths(checkout, ["--cached", "--others", "--exclude-standard"]), parent);
}

test("linked files become private files, so writes in the copy never reach their targets", () => {
  const { checkout, outside, parent } = fixture();
  symlinkSync(join(outside, "config.json"), join(checkout, "absolute.json"));
  symlinkSync("src/config.json", join(checkout, "relative.json"));
  const copy = copyOf(checkout, parent);
  for (const name of ["absolute.json", "relative.json"]) {
    expect(lstatSync(join(copy, name)).isSymbolicLink()).toBe(false);
    writeFileSync(join(copy, name), "probe\n");
  }
  expect(readFileSync(join(outside, "config.json"), "utf8")).toBe("outside\n");
  expect(readFileSync(join(checkout, "src/config.json"), "utf8")).toBe("inside\n");
});

test("a dangling link inside the checkout points at the same place in the copy", () => {
  const { checkout, parent } = fixture();
  symlinkSync("src/missing.json", join(checkout, "pending.json"));
  const copy = copyOf(checkout, parent);
  expect(readlinkSync(join(copy, "pending.json"))).toBe("src/missing.json");
  writeFileSync(join(copy, "pending.json"), "probe\n");
  expect(readFileSync(join(copy, "src/missing.json"), "utf8")).toBe("probe\n");
  expect(existsSync(join(checkout, "src/missing.json"))).toBe(false);
});

for (const [label, link] of [["a linked directory", "outside"], ["a dangling link", "outside/missing.json"]] as const) {
  test(`${label} that leaves the checkout is refused and the partial copy is removed`, () => {
    const { checkout, parent } = fixture();
    symlinkSync(join(checkout, "..", link), join(checkout, "escape"));
    expect(() => copyOf(checkout, parent)).toThrow("Disposable checkout refuses a link that leaves the checkout: escape ->");
    expect(readdirSync(parent)).toEqual([]);
  });
}

test("a Git setup failure removes the partial copy", () => {
  const { checkout, parent } = fixture(false);
  // No commit yet, so the copy cannot point HEAD anywhere after its files are copied.
  expect(() => copyOf(checkout, parent)).toThrow();
  expect(readdirSync(parent)).toEqual([]);
});

// A package root with a local tarball dependency, installed and committed with its lockfile.
function installedFixture() {
  const { checkout, outside, parent } = fixture(false);
  const tarball = directory();
  mkdirSync(join(tarball, "package"));
  writeFileSync(join(tarball, "package/package.json"), '{"name":"fixture-dep","version":"1.0.0","main":"index.js"}\n');
  writeFileSync(join(tarball, "package/index.js"), "module.exports = 'dependency';\n");
  mkdirSync(join(checkout, "vendor"));
  execFileSync("tar", ["czf", join(checkout, "vendor/fixture-dep-1.0.0.tgz"), "-C", tarball, "package"]);
  mkdirSync(join(checkout, "web"));
  writeFileSync(join(checkout, "package.json"), '{"name":"fixture","dependencies":{"fixture-dep":"file:./vendor/fixture-dep-1.0.0.tgz"}}\n');
  writeFileSync(join(checkout, "web/package.json"), '{"name":"fixture-web","dependencies":{"fixture-dep":"file:../vendor/fixture-dep-1.0.0.tgz"}}\n');
  for (const root of [checkout, join(checkout, "web")]) execFileSync(process.execPath, ["install"], { cwd: root, stdio: "ignore", env: { ...process.env, BUN_INSTALL_CACHE_DIR: cache } });
  git(checkout, "add", ".");
  git(checkout, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", "-m", "fixture");
  return { checkout, outside, parent };
}

const cache = directory();
function withEnv<T>(overrides: Record<string, string>, run: () => T): T {
  const saved = Object.fromEntries(Object.keys(overrides).map(key => [key, process.env[key]]));
  Object.assign(process.env, overrides);
  try {
    return run();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function filesUnder(root: string): string[] {
  return readdirSync(root, { recursive: true, encoding: "utf8" }).map(path => join(root, path));
}

test("each installed package root gets its own install, and every dependency path resolves inside the copy", () => {
  const { checkout, outside, parent } = installedFixture();
  // A linked node_modules, as some checkouts have, still gets a private install.
  renameSync(join(checkout, "node_modules"), join(outside, "node_modules"));
  symlinkSync(join(outside, "node_modules"), join(checkout, "node_modules"));
  const copy = withEnv({ BUN_INSTALL_CACHE_DIR: cache }, () => copyOf(checkout, parent));
  const dependencies = filesUnder(join(copy, "node_modules")).concat(filesUnder(join(copy, "web/node_modules")));
  expect(dependencies.filter(path => path.endsWith("fixture-dep/index.js")).length).toBeGreaterThan(1);
  expect(dependencies.map(path => realpathSync(path)).filter(path => !path.startsWith(`${copy}/`))).toEqual([]);
  for (const root of [copy, join(copy, "web")]) {
    const entry = Bun.resolveSync("fixture-dep", root);
    expect(entry.startsWith(`${copy}/`)).toBe(true);
    // A private file: no hardlink into Bun's cache or the checkout's install.
    expect(statSync(entry).nlink).toBe(1);
    writeFileSync(entry, "module.exports = 'probe';\n");
  }
  for (const root of [checkout, join(checkout, "web")]) expect(readFileSync(Bun.resolveSync("fixture-dep", root), "utf8")).toBe("module.exports = 'dependency';\n");
  expect(git(copy, "show", "fixture:src/config.json")).toBe("inside\n");
  expect(git(copy, "rev-parse", "HEAD")).toBe(git(checkout, "rev-parse", "HEAD"));
  expect(git(copy, "status", "--porcelain")).toBe("");
});

test("an install that fails removes the partial copy", () => {
  const { checkout, parent } = installedFixture();
  // An uncommitted dependency the frozen lockfile does not have.
  writeFileSync(join(checkout, "web/package.json"), '{"name":"fixture-web","dependencies":{"fixture-missing":"file:../vendor/missing.tgz"}}\n');
  expect(() => withEnv({ BUN_INSTALL_CACHE_DIR: cache }, () => copyOf(checkout, parent))).toThrow();
  expect(readdirSync(parent)).toEqual([]);
});

test("Git variables naming the checkout cannot redirect the copy's repository", () => {
  const { checkout, parent } = fixture();
  const index = statSync(join(checkout, ".git/index")).mtimeMs;
  const copy = withEnv({ GIT_DIR: join(checkout, ".git"), GIT_WORK_TREE: checkout, GIT_INDEX_FILE: join(checkout, ".git/index") }, () => copyOf(checkout, parent));
  expect(lstatSync(join(copy, ".git")).isDirectory()).toBe(true);
  expect(git(copy, "rev-parse", "--absolute-git-dir").trim()).toBe(join(copy, ".git"));
  expect(statSync(join(checkout, ".git/index")).mtimeMs).toBe(index);
  expect(git(checkout, "status", "--porcelain")).toBe("");
  expect(git(checkout, "branch", "--list")).toBe("* fixture\n");
});

test("the copy's environment names the copy instead of the checkout and drops Git redirection", () => {
  const { checkout, parent } = fixture();
  const copy = copyOf(checkout, parent);
  const env = disposableEnv(checkout, copy, {
    PATH: `${checkout}/node_modules/.bin:/usr/bin`,
    PWD: checkout,
    npm_package_json: `${checkout}/package.json`,
    SIBLING: `${checkout}-other/file`,
    GIT_DIR: ".git",
    GIT_WORK_TREE: checkout,
  });
  expect(env).toEqual({ PATH: `${copy}/node_modules/.bin:/usr/bin`, PWD: copy, npm_package_json: `${copy}/package.json`, SIBLING: `${checkout}-other/file` });
});
