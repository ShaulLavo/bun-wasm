import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, isAbsolute, join, relative, resolve } from "node:path";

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

// Threat model: a run killed before `remove` (any signal, SIGKILL included) may leave one worktree
// behind until the next run. Each tree's name carries its owner's pid, and creating a tree first
// sweeps the checkout's trees whose owner has exited. CI runners are ephemeral, and locally the
// next probe run reclaims the tree. Prompt cleanup on a signal is a non-goal.
const PREFIX = "bun-wasm-disposable-checkout-";
const OWNED = new RegExp(`^${PREFIX}(\\d+)-[^/]+$`);

function exited(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/** The disposable trees `checkout` registers, other than the checkout itself, whose owning process no longer exists. */
export function staleTrees(checkout: string): string[] {
  const entries = git(checkout, ["worktree", "list", "--porcelain", "-z"]).split("\0").filter(line => line.startsWith("worktree ")).map(line => line.slice("worktree ".length));
  // The first entry is the main worktree: never a disposable tree, whatever its name.
  return entries.slice(1).filter(path => {
    const owner = OWNED.exec(basename(path))?.[1];
    return owner !== undefined && exited(Number(owner));
  });
}

/**
 * Removes the given stale trees and their registrations (a missing directory included). The sweep is
 * opportunistic cleanup that never aborts a create: a failed listing sweeps nothing, and a tree
 * another sweeper removed first, or any other failed removal, is skipped.
 */
export function sweepStaleTrees(checkout: string, stale?: readonly string[]): void {
  let candidates: readonly string[];
  try {
    candidates = stale ?? staleTrees(checkout);
  } catch {
    return;
  }
  for (const path of candidates) {
    try {
      git(checkout, ["worktree", "remove", "--force", path]);
    } catch {
      // Removed by a concurrent sweeper, or left for the next sweep.
    }
  }
}

function handle(checkout: string, path: string): DisposableCheckout {
  let removed = false;
  return {
    checkout,
    path,
    remove() {
      if (removed) return;
      if (registered(checkout, path)) git(checkout, ["worktree", "remove", "--force", path]);
      else if (existsSync(path)) throw new Error(`${path} is not a worktree of ${checkout}; not removing it`);
      removed = true;
    },
  };
}

/** A detached worktree of `checkout`'s HEAD under `parent`, with CI's dependency installs; removed again if setup fails. */
export function disposableCheckout(checkout: string, options: { parent?: string; installs?: typeof CI_INSTALLS } = {}): DisposableCheckout {
  if (git(checkout, ["status", "--porcelain", "--untracked-files=normal"])) throw new Error("Disposable checkout uses committed sources only: commit first");
  sweepStaleTrees(checkout);
  const path = realpathSync(mkdtempSync(join(options.parent ?? tmpdir(), `${PREFIX}${process.pid}-`)));
  try {
    git(checkout, ["worktree", "add", "--detach", "--quiet", path, "HEAD"]);
  } catch (error) {
    rmSync(path, { recursive: true, force: true });
    throw error;
  }
  const tree = handle(checkout, path);
  try {
    installDependencies(checkout, path, options.installs ?? CI_INSTALLS);
    return tree;
  } catch (error) {
    tree.remove();
    throw error;
  }
}
