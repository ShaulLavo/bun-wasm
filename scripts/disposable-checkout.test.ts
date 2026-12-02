import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkoutPaths, disposableCheckout } from "./disposable-checkout.ts";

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

test("installed dependencies are linked, including a linked node_modules, and Git refs resolve in the copy", () => {
  const { checkout, outside, parent } = fixture();
  mkdirSync(join(checkout, "web/node_modules"), { recursive: true });
  symlinkSync(outside, join(checkout, "node_modules"));
  const copy = copyOf(checkout, parent);
  expect(realpathSync(join(copy, "web/node_modules"))).toBe(join(checkout, "web/node_modules"));
  expect(realpathSync(join(copy, "node_modules"))).toBe(outside);
  expect(git(copy, "show", "fixture:src/config.json")).toBe("inside\n");
  expect(git(copy, "rev-parse", "HEAD")).toBe(git(checkout, "rev-parse", "HEAD"));
  expect(git(copy, "status", "--porcelain")).toBe("");
});
