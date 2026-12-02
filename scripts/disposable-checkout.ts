import { execFileSync } from "node:child_process";
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, relative, resolve } from "node:path";

// A private copy of a Git checkout for tests that must edit tracked sources and configs:
// the current tracked and untracked (non-ignored) files, each installed node_modules linked
// read-only, and the checkout's refs over its object store. Nothing written inside the copy
// can reach the checkout.

export function git(cwd: string, args: readonly string[], input?: string): string {
  // GIT_OPTIONAL_LOCKS=0 keeps read-only commands such as `git status` from refreshing an index.
  return execFileSync("git", args, { cwd, encoding: "utf8", input, maxBuffer: 256 << 20, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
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

function populate(checkout: string, copy: string, sources: readonly string[]): void {
  for (const path of sources) copyEntry(checkout, copy, path);
  // Dependencies are only read. Git lists a linked node_modules without the trailing slash.
  const ignored = checkoutPaths(checkout, ["--others", "--ignored", "--exclude-standard", "--directory"]);
  for (const entry of ignored.filter(path => /(^|\/)node_modules\/?$/.test(path))) {
    const directory = entry.replace(/\/$/, "");
    mkdirSync(dirname(resolve(copy, directory)), { recursive: true });
    symlinkSync(resolve(checkout, directory), resolve(copy, directory));
  }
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
