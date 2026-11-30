import { expect, test } from "bun:test";
import { isPmCommand, isToolCommand, splitBunOptions } from "../src/tool-command";

test("only a CLI lint, fmt or check subcommand selects the tools artifact", () => {
  for (const args of [["lint"], ["fmt", "x.ts"], ["--cwd", "lint", "fmt"], ["--cwd=project", "lint"], ["--config=custom.toml", "--silent", "fmt"],
    ["check"], ["--cwd", "app", "check", "-p", "tsconfig.json"], ["--conditions", "dev", "check"], ["-b", "check"], ["-ptsconfig.json", "check"], ["--", "check"], ["--title=check", "check"], ["--tsconfig-override", "app/tsconfig.json", "check"], ["--project=app", "check"], ["--help", "check"], ["-bpapp", "check", "app"], ["-bhpmissing", "check"], ["-bvhpx", "check"], ["-hb", "check"], ["-bhp", "check"], ["-x", "check"]]) {
    expect(isToolCommand(args)).toBe(true);
  }
  for (const args of [[], ["run", "lint"], ["test", "fmt"], ["build", "fmt"], ["--eval", "lint"], ["-p", "fmt"], ["--cwd", "lint"], ["index.ts", "fmt"],
    ["run", "check"], ["test", "check"], ["--conditions", "check", "run", "./entry.ts"], ["-r", "check", "entry.ts"], ["-brcheck", "entry.ts"],
    ["--print", "1", "check"], ["--", "--entry.ts", "check"], ["-", "check"], ["--project", "app", "check"]]) {
    expect(isToolCommand(args)).toBe(false);
  }
});

test("only a CLI package-manager subcommand selects the pm artifact", () => {
  for (const args of [
    ["install"], ["i"], ["ci"], ["add", "is-odd"], ["a", "is-odd"], ["remove", "is-odd"], ["rm", "is-odd"], ["r", "is-odd"], ["uninstall", "is-odd"],
    ["update"], ["up"], ["pm", "ls"], ["list"], ["whoami"], ["why", "is-odd"], ["outdated"], ["link"], ["unlink"], ["patch", "pkg"], ["patch-commit", "dir"], ["dedupe"], ["prune"],
    ["--cwd", "/app", "install"], ["--cwd=/app", "add", "pkg"], ["--silent", "install"], ["--conditions", "development", "install", "--ignore-scripts"],
  ]) {
    expect(isPmCommand(args)).toBe(true);
  }
  for (const args of [
    [], ["run", "install"], ["test", "add"], ["build", "pm"], ["x", "install"], ["init"], ["-e", "install"], ["--eval", "add"], ["-p", "pm"],
    ["--", "install"], ["--hot", "install"], ["--watch", "install"], ["--cwd", "install"], ["--conditions", "install", "run", "./entry.ts"], ["-r", "install", "entry.ts"], ["-", "install"], ["index.ts", "install"],
  ]) {
    expect(isPmCommand(args)).toBe(false);
  }
});

test("node and non-bun executables run files, never subcommands", () => {
  for (const executable of ["/bin/node", "nodejs", "/usr/bin/node.wasm", "/bin/bunx", "/bin/sh"]) {
    expect(isToolCommand(["check"], executable)).toBe(false);
    expect(isPmCommand(["install"], executable)).toBe(false);
  }
  expect(isToolCommand(["check"], "/bin/bun")).toBe(true);
  expect(isPmCommand(["install"], "/bin/bun")).toBe(true);
});

test("BUN_OPTIONS participates in tool and package-manager routing", () => {
  expect(splitBunOptions("--disable-warning=DEP2")).toEqual(["--disable-warning=DEP2"]);
  expect(splitBunOptions("  --a --b=c  bare ")).toEqual(["--a", "--b=c", "bare"]);
  expect(splitBunOptions("--flag value")).toEqual(["--flag", "value"]);
  expect(splitBunOptions("--title \"two words\" --x='y z'")).toEqual(["--title \"two words\"", "--x='y z'"]);
  expect(splitBunOptions("'single quoted' \"double\\\" quote\" a\\ b")).toEqual(["single quoted", "double\" quote", "a b"]);
  expect(splitBunOptions("")).toEqual([]);

  expect(isPmCommand(["install"], "/bin/bun", "--")).toBe(false);
  expect(isToolCommand(["install"], "/bin/bun", "--")).toBe(false);
  expect(isPmCommand([], "/bin/bun", "install")).toBe(true);
  expect(isPmCommand([], "/bin/bun", "--conditions=dev install")).toBe(true);
  expect(isPmCommand(["install"], "/bin/bun", "--eval 1")).toBe(false);
  expect(isPmCommand(["install"], "/bin/bun", "--eval '1+1'")).toBe(false);
  expect(isToolCommand([], "/bin/bun", "lint")).toBe(true);
  expect(isToolCommand(["lint"], "/bin/bun", "--eval 1")).toBe(false);
  expect(isToolCommand(["lint"], "/bin/bun", "--eval '1+1'")).toBe(false);
});

test("workspace filter and multi-run commands select bun-pm.wasm instead of core or tools", () => {
  for (const args of [
    ["--filter", "*", "build"],
    ["--filter=*", "one"],
    ["-F", "app-*", "build"],
    ["-Fapp-*", "one"],
    ["run", "-Fapp-*", "build"],
    ["run", "--filter", "*", "build"],
    ["run", "--filter=*", "build"],
    ["--workspaces", "one"],
    ["run", "--workspaces", "build"],
    ["--parallel", "one", "two"],
    ["run", "--parallel", "build", "test"],
    ["--sequential", "one", "two"],
    ["run", "--sequential", "one", "two"],
    ["--filter", "*", "--parallel", "one", "two"],
    ["--workspaces", "--sequential", "--no-exit-on-error", "one"],
    ["--filter", "*", "lint"],
    ["--filter=*", "lint"],
    ["--filter", "build", "lint"],
    ["--filter", "build", "-ptsconfig.json", "check"],
    ["--filter", "*", "-l", "fmt"],
    ["--filter", "*", "list"],
    ["--filter", "*", "run", "task"],
    ["--filter", "*", "check", "--doctor"],
    ["--filter", "*", "fmt", "--explain"],
    ["--filter", "*", "lint", "--", "--help"],
    ["--workspaces", "fmt"],
    ["--parallel", "lint", "check"],
    ["run", "--parallel", "--", "one", "two"],
  ]) {
    expect(isPmCommand(args)).toBe(true);
    expect(isToolCommand(args)).toBe(false);
  }
  for (const args of [
    ["--filter", "*", "lint", "--help"],
    ["--no-script", "--filter", "*", "lint"],
    ["--filter", "*", "lint", "--explain=no-unused-vars"],
    ["--filter", "*", "fmt", "--doctor"],
    ["--filter", "*", "-l", "fmt", "--help"],
    ["--filter", "build*", "-v", "fmt", "--help"],
    ["-bvh", "fmt", "--help"],
    ["--filter", "build*", "-bvh", "fmt", "--help"],
    ["--filter", "build*", "-v", "check", "--help"],
    ["-v", "check", "--help"],
    ["--filter", "build", "-ptsconfig.json", "check", "--help"],
    ["--filter", "build", "-p=tsconfig.json", "lint", "--help"],
    ["--filter", "*", "check", "--no-script"],
    ["--filter", "build", "lint", "--help"],
  ]) {
    expect(isToolCommand(args)).toBe(true);
    expect(isPmCommand(args)).toBe(false);
  }
  for (const args of [
    ["-p1+1", "lint", "--help"],
    ["-bp1+1", "lint", "--help"],
    ["-bvp1+1", "lint", "--help"],
    ["--filter", "build*", "-v", "fmt"],
  ]) {
    expect(isToolCommand(args)).toBe(false);
    expect(isPmCommand(args)).toBe(false);
  }
  expect(isPmCommand(["one"], "/bin/bun", '--filter "@mono/app"')).toBe(true);
  expect(isToolCommand(["lint"], "/bin/bun", '--filter "@mono/app"')).toBe(false);
  expect(isToolCommand(["lint", "--help"], "/bin/bun", '--filter "@mono/app"')).toBe(true);
  expect(isPmCommand(["lint", "--help"], "/bin/bun", '--filter "@mono/app"')).toBe(false);
  for (const args of [
    ["run", "build"],
    ["run", "foo", "--parallel"],
    ["test", "--parallel"],
    ["--filter=*", "build"],
    ["-Fapp-*", "build"],
    ["--workspaces", "build"],
    ["--workspaces", "test"],
    ["--", "--filter", "*", "build"],
    ["--filter", "*", "--help"],
    ["--parallel", "--version"],
    ["-e", "1", "--parallel"],
  ]) {
    expect(isPmCommand(args)).toBe(false);
  }
});
