// Package-manager cases from Bun's test/cli/install/semver.test.ts, plus the
// pm version and override rules they depend on. Native Bun 1.4.2 predates the
// u64 range fixes, so expected.txt is hand-written.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

let serial = 0;
function project(manifest: object | string): string {
  const cwd = join(process.cwd(), `case-${serial++}`);
  mkdirSync(cwd);
  const text = typeof manifest === "string" ? manifest : JSON.stringify(manifest);
  writeFileSync(join(cwd, "package.json"), text);
  return cwd;
}

const requested: string[] = [];
const server = Bun.serve({ port: 0, fetch(request) {
  const url = new URL(request.url);
  requested.push(url.pathname);
  const name = url.pathname.slice(1);
  const versions: Record<string, object> = name === "parent"
    ? { "1.0.0": { dependencies: { transitive: ">=0.5 0", "selector-fits": "<2.0.0" } } }
    : Object.fromEntries(["0.4.2", "0.5.0", "1.0.0", "2.0.0"].map(version => [version, {}]));
  return Response.json({ name, "dist-tags": { latest: Object.keys(versions).at(-1) }, versions: Object.fromEntries(
    Object.entries(versions).map(([version, meta]) => [version, {
      name, version, ...meta, dist: { tarball: `${url.origin}/${name}-${version}.tgz` },
    }]),
  ) });
} });

async function run(cwd: string, args: string[]) {
  const child = Bun.spawn([process.execPath].concat(args), {
    cwd, env: { ...process.env, NPM_CONFIG_REGISTRY: String(server.url), BUN_INSTALL_CACHE_DIR: join(cwd, ".cache") },
    stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
  return { stdout, stderr, code };
}

async function rejected(manifest: object, args: string[], stderr: string): Promise<void> {
  const cwd = project(manifest);
  const before = readFileSync(join(cwd, "package.json"), "utf8");
  assert.deepEqual(await run(cwd, ["pm", "version"].concat(args)), { stdout: "", stderr, code: 1 });
  assert.equal(readFileSync(join(cwd, "package.json"), "utf8"), before);
}

try {
  await rejected({ name: "app", version: "1.0.18446744073709551616" }, ["patch", "--no-git-tag-version"],
    'error: Current version "1.0.18446744073709551616" is not a valid semver\n');
  await rejected({ name: "app", version: "1.0.0" }, ["1.0.18446744073709551616", "--no-git-tag-version"],
    'error: Invalid version argument: "1.0.18446744073709551616"\nnote: Valid options: patch, minor, major, prepatch, preminor, premajor, prerelease, from-git, or a specific semver version\n');
  await rejected({ name: "app", version: "1.0.0" }, ["1.0.0"], "error: Version not changed\n");
  await rejected({ name: "app", version: "1.0.0", scripts: { version: "echo hi" } }, ["patch"],
    "error: Lifecycle scripts cannot run in bun-wasm: version. Pass --ignore-scripts to skip them\n");
  console.log("invalid versions leave the manifest unchanged");

  for (const [before, args, after] of [
    ["1.2.3", ["patch"], "1.2.4"], ["1.2.3", ["minor"], "1.3.0"], ["1.2.3", ["major"], "2.0.0"],
    ["1.2.3", ["prepatch"], "1.2.4-0"], ["1.2.3", ["preminor"], "1.3.0-0"], ["1.2.3", ["premajor"], "2.0.0-0"],
    ["1.2.3", ["prerelease"], "1.2.4-0"], ["1.2.3-beta.9", ["prerelease"], "1.2.3-beta.10"],
    ["1.2.3-beta", ["prerelease"], "1.2.3-beta.1"], ["1.2.3-5", ["prerelease", "--preid", "rc"], "1.2.3-rc.6"],
    ["invalid", ["2.0.0+build"], "2.0.0+build"], ["1.0.0", ["1.0.0", "--allow-same-version"], "1.0.0"],
  ] as const) {
    const cwd = project({ name: "app", version: before, description: "retained" });
    const result = await run(cwd, ["pm", "version"].concat(args, ["--no-git-tag-version"]));
    assert.deepEqual(result, { stdout: `v${after}\n`, stderr: "", code: 0 });
    assert.equal(readFileSync(join(cwd, "package.json"), "utf8"),
      JSON.stringify({ name: "app", version: after, description: "retained" }, null, 2));
  }
  const tabs = project('{\n\t"name": "app",\n\t"version": "1.0.0"\n}\n');
  assert.equal((await run(tabs, ["pm", "version", "minor", "--no-git-tag-version"])).stdout, "v1.1.0\n");
  assert.equal(readFileSync(join(tabs, "package.json"), "utf8"), '{\n\t"name": "app",\n\t"version": "1.1.0"\n}\n');
  const dry = project({ name: "app", version: "1.0.0", scripts: { version: "echo hi" } });
  assert.equal((await run(dry, ["pm", "version", "major", "--dry-run"])).stdout, "v2.0.0\n");
  assert.equal(JSON.parse(readFileSync(join(dry, "package.json"), "utf8")).version, "1.0.0");
  const git = project({ name: "app", version: "1.0.0" });
  mkdirSync(join(git, ".git"));
  assert.deepEqual(await run(git, ["pm", "version", "patch"]),
    { stdout: "", stderr: "error: git must be installed to use `bun pm version --git-tag-version`\n", code: 1 });
  console.log("version changes update only the manifest version");

  const missing = project({ name: "root", dependencies: { foo: "^99999999999999999999" } });
  const result = await run(missing, ["install"]);
  assert.equal(result.code, 1);
  assert.ok(result.stderr.includes('error: No version matching "^99999999999999999999" found for specifier "foo" (but package exists)'), result.stderr);
  assert.deepEqual(requested, ["/foo"]);
  assert.equal(existsSync(join(missing, "node_modules")), false);
  const tagged = await run(project({ name: "root", dependencies: { foo: "beta" } }), ["install"]);
  assert.ok(tagged.stderr.includes('error: Package "foo" with tag "beta" not found, but package exists'), tagged.stderr);
  console.log("unmatched ranges distinguish existing packages");

  const locked = project({
    name: "root",
    dependencies: {
      direct: ">=0.5 0", parent: "1.0.0", "no-lower-bound": "<2.0.0", "any-version": "*",
      "one-alternative": "^1.0.0", "selector-fits": "<2.0.0", flat: "^1.0.0",
    },
    overrides: {
      "no-lower-bound@^99999999999999999999": "0.5.0",
      "any-version@^99999999999999999999": "0.5.0",
      "one-alternative@^1.0.0 || ^99999999999999999999": "0.5.0",
      "selector-fits@^1.0.0": "0.5.0",
      flat: "$direct",
    },
  });
  const lockResult = await run(locked, ["install", "--lockfile-only"]);
  assert.equal(lockResult.code, 0, lockResult.stderr);
  const text = readFileSync(join(locked, "bun.lock"), "utf8");
  const lock = Bun.JSONC.parse(text) as { packages: Record<string, [string]>; overrides: object };
  assert.deepEqual(Object.fromEntries(Object.entries(lock.packages).map(([key, row]) => [key, row[0]])), {
    "any-version": "any-version@2.0.0", direct: "direct@0.5.0", flat: "flat@0.5.0",
    "no-lower-bound": "no-lower-bound@1.0.0", "one-alternative": "one-alternative@1.0.0", parent: "parent@1.0.0",
    "selector-fits": "selector-fits@0.5.0", transitive: "transitive@0.5.0",
  });
  assert.deepEqual(lock.overrides, {
    "any-version@^99999999999999999999": { ".": "0.5.0" }, flat: ">=0.5 0",
    "no-lower-bound@^99999999999999999999": { ".": "0.5.0" },
    "one-alternative@^1.0.0 || ^99999999999999999999": { ".": "0.5.0" }, "selector-fits@^1.0.0": { ".": "0.5.0" },
  });
  assert.ok(text.includes('  "overrides": {\n    "any-version@^99999999999999999999": {\n      ".": "0.5.0",\n    },\n'), text);
  assert.equal(existsSync(join(locked, "node_modules")), false);
  assert.equal(requested.some(path => path.endsWith(".tgz")), false);
  console.log("lockfile-only resolves ranges and overrides without installing packages");

  const frozen = await run(locked, ["install", "--lockfile-only", "--frozen-lockfile"]);
  assert.equal(frozen.code, 0, frozen.stderr);
  const scoped = project({ name: "root", dependencies: { direct: "1.0.0" }, overrides: { "parent>child": "1.0.0" } });
  const scopedResult = await run(scoped, ["install", "--lockfile-only"]);
  assert.equal(scopedResult.code, 0, scopedResult.stderr);
  assert.ok(scopedResult.stderr.includes('warn: bun-wasm does not apply parent-scoped override "parent>child"'), scopedResult.stderr);
  console.log("frozen and scoped overrides keep their boundaries");
} finally {
  await server.stop(true);
}
