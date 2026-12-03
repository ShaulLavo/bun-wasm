import { execFileSync } from "node:child_process";
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, relative, resolve } from "node:path";

// A private copy of a Git checkout for tests that must edit tracked sources and configs:
// the current tracked and untracked (non-ignored) files, a private install of each package
// root the checkout has installed, and the checkout's refs over its object store. Nothing
// written inside the copy can reach the checkout.

// Variables that point Git at a repository other than the one found from the working directory.
const REPOSITORY_ENV = new Set(["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX"]);

function ownRepositoryEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined && !REPOSITORY_ENV.has(entry[0])));
}

export function git(cwd: string, args: readonly string[], input?: string): string {
  // GIT_OPTIONAL_LOCKS=0 keeps read-only commands such as `git status` from refreshing an index.
  return execFileSync("git", args, { cwd, encoding: "utf8", input, maxBuffer: 256 << 20, env: { ...ownRepositoryEnv(process.env), GIT_OPTIONAL_LOCKS: "0" } });
}

/**
 * The environment for commands run in `copy`: `bun run` and the caller's shell leave paths to
 * the checkout in PATH, PWD and npm_* variables, and Git variables can redirect Git to its
 * repository. Each occurrence of the checkout's path is moved to the copy and the Git
 * variables are dropped.
 */
export function disposableEnv(checkout: string, copy: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const paths = Array.from(new Set([checkout, realpathSync(checkout)]), path => path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const inCheckout = new RegExp(`(${paths.join("|")})(?=$|[/:\\s"'])`, "g");
  return Object.fromEntries(Object.entries(ownRepositoryEnv(env)).map(([key, value]) => [key, value.replace(inCheckout, () => copy)]));
}

export function checkoutPaths(checkout: string, args: readonly string[]): string[] {
  return git(checkout, ["ls-files", "-z"].concat(args)).split("\0").filter(Boolean);
}

function inside(root: string, path: string): boolean {
  const part = relative(root, path);
  return part !== ".." && !part.startsWith("../") && !isAbsolute(part);
}

// A linked file becomes a private regular file, so a write replaces the copy's bytes only.
// A linked directory or dangling link stays a link only when it points inside the checkout,
// re-aimed at the same place in the copy; anything else could carry writes out of the copy.
function copyLink(checkout: string, copy: string, from: string, to: string): void {
  if (statSync(from, { throwIfNoEntry: false })?.isFile()) return copyFileSync(from, to);
  const target = resolve(dirname(from), readlinkSync(from));
  if (!inside(checkout, target)) throw new Error(`Disposable checkout refuses a link that leaves the checkout: ${relative(checkout, from)} -> ${readlinkSync(from)}`);
  symlinkSync(relative(dirname(to), resolve(copy, relative(checkout, target))), to);
}

function copyEntry(checkout: string, copy: string, path: string): void {
  const from = resolve(checkout, path);
  const stat = lstatSync(from, { throwIfNoEntry: false });
  // Tracked files deleted in the working tree stay deleted in the copy.
  if (!stat) return;
  const to = resolve(copy, path);
  mkdirSync(dirname(to), { recursive: true });
  if (stat.isSymbolicLink()) return copyLink(checkout, copy, from, to);
  copyFileSync(from, to);
}

// Installs each package root the checkout has installed from its frozen lockfile. The copyfile
// backend gives the copy its own files: hardlinks would share inodes with Bun's cache and with
// every checkout installed from it. BUN_INSTALL_GLOBAL_STORE=0 keeps packages out of a shared
// store, and --ignore-scripts keeps lifecycle builds from adding files the checkout lacks.
function installDependencies(checkout: string, copy: string): void {
  // Git lists a linked node_modules without the trailing slash.
  const ignored = checkoutPaths(checkout, ["--others", "--ignored", "--exclude-standard", "--directory"]);
  const env = { ...disposableEnv(checkout, copy), BUN_INSTALL_GLOBAL_STORE: "0" };
  for (const entry of ignored.filter(path => /(^|\/)node_modules\/?$/.test(path))) {
    const root = resolve(copy, dirname(entry.replace(/\/$/, "")));
    execFileSync(process.execPath, ["install", "--frozen-lockfile", "--ignore-scripts", "--backend=copyfile"], { cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  }
}

function populate(checkout: string, copy: string, sources: readonly string[]): void {
  for (const path of sources) copyEntry(checkout, copy, path);
  installDependencies(checkout, copy);
  git(copy, ["init", "-q"]);
  const objects = resolve(checkout, git(checkout, ["rev-parse", "--git-common-dir"]).trim(), "objects");
  writeFileSync(resolve(copy, ".git/objects/info/alternates"), `${objects}\n`);
  git(copy, ["update-ref", "--stdin"], git(checkout, ["for-each-ref", "--format=update %(refname) %(objectname)"]));
  git(copy, ["update-ref", "--no-deref", "HEAD", git(checkout, ["rev-parse", "HEAD"]).trim()]);
  git(copy, ["read-tree", "HEAD"]);
}

/** Copies `sources` (paths relative to `checkout`) into a new directory under `parent`; removes it if setup fails. */
export function disposableCheckout(checkout: string, sources: readonly string[], parent = tmpdir()): string {
  const copy = mkdtempSync(resolve(parent, "bun-wasm-disposable-checkout-"));
  try {
    populate(checkout, copy, sources);
    return copy;
  } catch (error) {
    rmSync(copy, { recursive: true, force: true });
    throw error;
  }
}
