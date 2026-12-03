import { afterEach, expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CI_INSTALLS, disposableCheckout, disposableEnv } from "./disposable-checkout.ts";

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

function commit(checkout: string, message: string): void {
  git(checkout, "add", ".");
  git(checkout, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", "-m", message);
}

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

// A committed checkout with two package roots that depend on a local tarball.
function fixture() {
  const root = directory();
  const checkout = join(root, "checkout");
  const cache = join(root, "cache");
  const tarball = join(root, "tarball");
  mkdirSync(join(tarball, "package"), { recursive: true });
  writeFileSync(join(tarball, "package/package.json"), '{"name":"fixture-dep","version":"1.0.0","main":"index.js"}\n');
  writeFileSync(join(tarball, "package/index.js"), "module.exports = 'dependency';\n");
  mkdirSync(join(checkout, "vendor"), { recursive: true });
  mkdirSync(join(checkout, "web"));
  execFileSync("tar", ["czf", join(checkout, "vendor/fixture-dep-1.0.0.tgz"), "-C", tarball, "package"]);
  writeFileSync(join(checkout, ".gitignore"), "node_modules\n");
  writeFileSync(join(checkout, "package.json"), '{"name":"fixture","dependencies":{"fixture-dep":"file:./vendor/fixture-dep-1.0.0.tgz"}}\n');
  writeFileSync(join(checkout, "web/package.json"), '{"name":"fixture-web","dependencies":{"fixture-dep":"file:../vendor/fixture-dep-1.0.0.tgz"}}\n');
  for (const path of [checkout, join(checkout, "web")]) execFileSync(process.execPath, ["install"], { cwd: path, stdio: "ignore", env: { ...process.env, BUN_INSTALL_CACHE_DIR: cache, BUN_INSTALL_GLOBAL_STORE: "0" } });
  git(checkout, "init", "-q", "-b", "fixture");
  commit(checkout, "fixture");
  return { checkout, cache, parent: directory() };
}

async function firstLine(stream: AsyncIterable<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of stream) {
    text += decoder.decode(chunk, { stream: true });
    if (text.includes("\n")) break;
  }
  return text.split("\n", 1)[0] ?? "";
}

const installs = [[".", ["--ignore-scripts"]], ["web", []]] as const;
const create = (checkout: string, cache: string, parent: string) => withEnv({ BUN_INSTALL_CACHE_DIR: cache }, () => disposableCheckout(checkout, { parent, installs }));

test("a dirty checkout is refused before any worktree exists", () => {
  const { checkout, cache, parent } = fixture();
  writeFileSync(join(checkout, "web/edit.ts"), "export {};\n");
  expect(() => create(checkout, cache, parent)).toThrow("Disposable checkout uses committed sources only: commit first");
  expect(readdirSync(parent)).toEqual([]);
  expect(git(checkout, "worktree", "list").trim().split("\n")).toHaveLength(1);
});

test("the worktree is the checkout's HEAD with its refs, and removal unregisters it", () => {
  const { checkout, cache, parent } = fixture();
  git(checkout, "tag", "baseline");
  const tree = create(checkout, cache, parent);
  const worktree = tree.path;
  expect(tree.checkout).toBe(checkout);
  expect(git(worktree, "rev-parse", "HEAD")).toBe(git(checkout, "rev-parse", "HEAD"));
  expect(git(worktree, "rev-parse", "baseline")).toBe(git(checkout, "rev-parse", "HEAD"));
  expect(git(worktree, "status", "--porcelain")).toBe("");
  writeFileSync(join(worktree, "probe.ts"), "export {};\n");
  expect(git(checkout, "status", "--porcelain")).toBe("");
  tree.remove();
  expect(existsSync(worktree)).toBe(false);
  expect(git(checkout, "worktree", "list", "--porcelain")).not.toContain(worktree);
  tree.remove();
});

test("removal refuses a directory its checkout no longer registers", () => {
  const { checkout, cache, parent } = fixture();
  const tree = create(checkout, cache, parent);
  // Another owner now holds the path: the registration is gone and a directory is back.
  git(checkout, "worktree", "remove", "--force", tree.path);
  mkdirSync(tree.path);
  writeFileSync(join(tree.path, "theirs.txt"), "kept\n");
  expect(() => tree.remove()).toThrow(`${tree.path} is not a worktree of ${checkout}; not removing it`);
  expect(readFileSync(join(tree.path, "theirs.txt"), "utf8")).toBe("kept\n");
});

test("SIGTERM to a process holding a disposable tree removes the tree and its registration", async () => {
  const { checkout, cache, parent } = fixture();
  const holder = `
    import { disposableCheckout } from ${JSON.stringify(join(import.meta.dir, "disposable-checkout.ts"))};
    const tree = disposableCheckout(${JSON.stringify(checkout)}, { parent: ${JSON.stringify(parent)}, installs: [] });
    console.log(tree.path);
    setInterval(() => {}, 1000);
  `;
  const child = Bun.spawn([process.execPath, "-e", holder], { cwd: parent, env: { ...process.env, BUN_INSTALL_CACHE_DIR: cache }, stdout: "pipe", stderr: "pipe" });
  const worktree = (await firstLine(child.stdout)).trim();
  expect(git(checkout, "worktree", "list", "--porcelain")).toContain(worktree);
  child.kill("SIGTERM");
  await child.exited;
  expect(child.signalCode).toBe("SIGTERM");
  expect(await new Response(child.stderr).text()).toBe("");
  expect(existsSync(worktree)).toBe(false);
  expect(readdirSync(parent)).toEqual([]);
  expect(git(checkout, "worktree", "list", "--porcelain")).not.toContain(worktree);
});

// A process blocked in a synchronous gate gets the signal only after the gate returns and its teardown removes the tree.
for (const target of ["process", "group"] as const) test(`SIGTERM to the ${target} during a synchronous gate still terminates it, without leaving the tree`, async () => {
  const { checkout, cache, parent } = fixture();
  const holder = `
    import { spawnSync } from "node:child_process";
    import { disposableCheckout } from ${JSON.stringify(join(import.meta.dir, "disposable-checkout.ts"))};
    const tree = disposableCheckout(${JSON.stringify(checkout)}, { parent: ${JSON.stringify(parent)}, installs: [] });
    console.log(tree.path);
    spawnSync("sleep", ["2"]);
    tree.remove();
  `;
  // Its own process group, so the group signal reaches the gate's child as well.
  const child = spawn(process.execPath, ["-e", holder], { cwd: parent, env: { ...process.env, BUN_INSTALL_CACHE_DIR: cache }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise<NodeJS.Signals | null>(done => child.once("exit", (_code, signal) => done(signal)));
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk; });
  const worktree = (await firstLine(child.stdout)).trim();
  // Wait until the gate is in flight.
  while (Bun.spawnSync(["pgrep", "-P", String(child.pid), "sleep"]).exitCode !== 0) await Bun.sleep(10);
  process.kill(target === "group" ? -child.pid! : child.pid!, "SIGTERM");
  expect(await exited).toBe("SIGTERM");
  expect(stderr).toBe("");
  expect(existsSync(worktree)).toBe(false);
  expect(git(checkout, "worktree", "list", "--porcelain")).not.toContain(worktree);
});

test("each install root gets its own dependencies, and every dependency path resolves inside the worktree", () => {
  const { checkout, cache, parent } = fixture();
  const worktree = create(checkout, cache, parent).path;
  const dependencies = ["node_modules", "web/node_modules"].flatMap(root => readdirSync(join(worktree, root), { recursive: true, encoding: "utf8" }).map(path => join(worktree, root, path)));
  expect(dependencies.filter(path => path.endsWith("fixture-dep/index.js")).length).toBeGreaterThan(1);
  expect(dependencies.map(path => realpathSync(path)).filter(path => !path.startsWith(`${worktree}/`))).toEqual([]);
  for (const root of [worktree, join(worktree, "web")]) {
    const entry = Bun.resolveSync("fixture-dep", root);
    // A private file: no hardlink into Bun's cache or the checkout's install.
    expect(statSync(entry).nlink).toBe(1);
    writeFileSync(entry, "module.exports = 'probe';\n");
  }
  for (const root of [checkout, join(checkout, "web")]) expect(readFileSync(Bun.resolveSync("fixture-dep", root), "utf8")).toBe("module.exports = 'dependency';\n");
});

test("an install that fails removes the worktree and its registration", () => {
  const { checkout, cache, parent } = fixture();
  // A committed dependency the frozen lockfile does not have.
  writeFileSync(join(checkout, "web/package.json"), '{"name":"fixture-web","dependencies":{"fixture-missing":"file:../vendor/missing.tgz"}}\n');
  commit(checkout, "dependency without a lockfile entry");
  expect(() => create(checkout, cache, parent)).toThrow();
  expect(readdirSync(parent)).toEqual([]);
  expect(git(checkout, "worktree", "list").trim().split("\n")).toHaveLength(1);
});

test("Git variables naming the checkout cannot redirect the worktree's setup", () => {
  const { checkout, cache, parent } = fixture();
  const index = statSync(join(checkout, ".git/index")).mtimeMs;
  const worktree = withEnv({ GIT_DIR: join(checkout, ".git"), GIT_WORK_TREE: checkout, GIT_INDEX_FILE: join(checkout, ".git/index") }, () => create(checkout, cache, parent)).path;
  expect(git(worktree, "rev-parse", "--show-toplevel").trim()).toBe(worktree);
  expect(statSync(join(checkout, ".git/index")).mtimeMs).toBe(index);
  expect(git(checkout, "status", "--porcelain")).toBe("");
});

test("the gate environment drops Git redirection, the calling package's variables and checkout PATH entries, and keeps cache paths", () => {
  const { checkout } = fixture();
  const env = disposableEnv(checkout, {
    PATH: `${checkout}/node_modules/.bin:${checkout}-other/bin:/usr/bin`,
    PWD: checkout,
    npm_package_json: `${checkout}/package.json`,
    npm_config_local_prefix: checkout,
    BUN_INSTALL_CACHE_DIR: `${checkout}/.ci-bun-cache`,
    TMPDIR: "/runner/temp",
    GIT_DIR: ".git",
    GIT_WORK_TREE: checkout,
  });
  expect(env).toEqual({ PATH: `${checkout}-other/bin:/usr/bin`, BUN_INSTALL_CACHE_DIR: `${checkout}/.ci-bun-cache`, TMPDIR: "/runner/temp" });
});

test("the install roots and flags match CI's dependency install step", () => {
  const workflow = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const step = /- name: Install locked JavaScript tools and application dependencies\n\s+run: \|\n((?:\s{10}.+\n)+)/.exec(workflow)?.[1];
  const lines = step?.trim().split("\n").map(line => line.trim());
  expect(lines).toEqual(CI_INSTALLS.map(([root, flags]) => {
    const command = ['bun "$GITHUB_WORKSPACE/scripts/ci-install.ts" --frozen-lockfile'].concat(flags).join(" ");
    return root === "." ? command : `(cd ${root} && ${command})`;
  }));
});
