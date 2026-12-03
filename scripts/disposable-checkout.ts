import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, relative, resolve } from "node:path";

// A disposable checkout for tests that must edit tracked sources and configs: a detached Git
// worktree at the checkout's HEAD with its own dependencies, installed the way CI installs them.
// Git provides the tree, index and refs; nothing written inside the worktree reaches the checkout.

// Variables that point Git at a repository other than the one found from the working directory.
const REPOSITORY_ENV = new Set(["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX"]);

function ownRepositoryEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined && !REPOSITORY_ENV.has(entry[0])));
}

export function git(cwd: string, args: readonly string[], input?: string): string {
  // GIT_OPTIONAL_LOCKS=0 keeps read-only commands such as `git status` from refreshing an index.
  return execFileSync("git", args, { cwd, encoding: "utf8", input, maxBuffer: 256 << 20, env: { ...ownRepositoryEnv(process.env), GIT_OPTIONAL_LOCKS: "0" } });
}

export function checkoutPaths(checkout: string, args: readonly string[]): string[] {
  return git(checkout, ["ls-files", "-z"].concat(args)).split("\0").filter(Boolean);
}

function inside(root: string, path: string): boolean {
  const part = relative(root, path);
  return part === "" || (part !== ".." && !part.startsWith("../") && !isAbsolute(part));
}

/**
 * The environment for commands run in a disposable checkout: the caller's, without Git variables
 * that could redirect Git to the checkout's repository, without the calling `bun run`'s package
 * variables and PWD, and without PATH entries inside the checkout (its node_modules/.bin), so a
 * command missing from the disposable checkout cannot run from the checkout. Cache paths stay.
 */
export function disposableEnv(checkout: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const roots = Array.from(new Set([resolve(checkout), realpathSync(checkout)]));
  const result = Object.fromEntries(Object.entries(ownRepositoryEnv(env)).filter(([key]) => !key.startsWith("npm_") && key !== "PWD" && key !== "OLDPWD"));
  if (result.PATH !== undefined) result.PATH = result.PATH.split(delimiter).filter(entry => !roots.some(root => inside(root, resolve(entry)))).join(delimiter);
  return result;
}

/** The package roots and flags of CI's "Install locked JavaScript tools and application dependencies" step. */
export const CI_INSTALLS: readonly (readonly [root: string, flags: readonly string[]])[] = [[".", ["--ignore-scripts"]], ["web", []], ["sandbox", []], ["site", []]];

// Each root installs through CI's installer (which stages locked release tarballs) from its frozen
// lockfile and CI's dependency cache. The copyfile backend gives the worktree its own files:
// hardlinks would share inodes with Bun's cache and every checkout installed from it.
// BUN_INSTALL_GLOBAL_STORE=0 keeps packages out of a shared store outside the worktree.
function installDependencies(checkout: string, worktree: string, installs: typeof CI_INSTALLS): void {
  const env = { ...disposableEnv(checkout), BUN_INSTALL_GLOBAL_STORE: "0" };
  const installer = join(import.meta.dir, "ci-install.ts");
  for (const [root, flags] of installs) {
    const args = [installer, "--cwd", join(worktree, root), "--frozen-lockfile", "--backend=copyfile"].concat(flags);
    execFileSync(process.execPath, args, { cwd: worktree, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  }
}

function registered(checkout: string, worktree: string): boolean {
  return git(checkout, ["worktree", "list", "--porcelain", "-z"]).split("\0").includes(`worktree ${worktree}`);
}

/** A disposable checkout: the worktree at `path`, registered in `checkout`, removed only through `remove`. */
export interface DisposableCheckout {
  readonly checkout: string;
  readonly path: string;
  /** Removes the worktree and its registration; refuses a directory the checkout does not register. Idempotent. */
  remove(): void;
}

// Trees that are alive in this process, removed again if it is interrupted or terminated.
const live = new Set<DisposableCheckout>();

function removeOnSignal(signal: NodeJS.Signals): void {
  for (const tree of live) {
    try {
      tree.remove();
    } catch (error) {
      console.error(error);
    }
  }
  // With the trees gone, the signal's default action (or another handler) ends the process.
  watchSignals(false);
  process.kill(process.pid, signal);
}

function watchSignals(on: boolean): void {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.off(signal, removeOnSignal);
    if (on) process.on(signal, removeOnSignal);
  }
}

function track(checkout: string, path: string): DisposableCheckout {
  const tree: DisposableCheckout = {
    checkout,
    path,
    remove() {
      if (!live.has(tree)) return;
      if (registered(checkout, path)) git(checkout, ["worktree", "remove", "--force", path]);
      else if (existsSync(path)) throw new Error(`${path} is not a worktree of ${checkout}; not removing it`);
      live.delete(tree);
      // A signal that arrived during a synchronous gate is still pending here: unhook only after
      // it has been dispatched, so the handler (finding no trees) re-raises it instead of losing it.
      if (live.size === 0) setTimeout(() => { if (live.size === 0) watchSignals(false); }, 0).unref();
    },
  };
  live.add(tree);
  watchSignals(true);
  return tree;
}

/** A detached worktree of `checkout`'s HEAD under `parent`, with CI's dependency installs; removed again if setup fails. */
export function disposableCheckout(checkout: string, options: { parent?: string; installs?: typeof CI_INSTALLS } = {}): DisposableCheckout {
  if (git(checkout, ["status", "--porcelain", "--untracked-files=normal"])) throw new Error("Disposable checkout uses committed sources only: commit first");
  const path = realpathSync(mkdtempSync(join(options.parent ?? tmpdir(), "bun-wasm-disposable-checkout-")));
  try {
    git(checkout, ["worktree", "add", "--detach", "--quiet", path, "HEAD"]);
  } catch (error) {
    rmSync(path, { recursive: true, force: true });
    throw error;
  }
  const tree = track(checkout, path);
  try {
    installDependencies(checkout, path, options.installs ?? CI_INSTALLS);
    return tree;
  } catch (error) {
    tree.remove();
    throw error;
  }
}
