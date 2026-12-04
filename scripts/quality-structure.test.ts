import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { samePathResolution } from "./quality-structure";

function withTree(check: (root: string) => void): void {
  const root = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "bun-wasm-quality-structure-"));
  try {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src/fs.ts"), "export {};\n");
    writeFileSync(join(root, "src/x.ts"), "export {};\n");
    check(root);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

const options = (root: string, paths: Record<string, string[]>) => ({ paths, pathsBasePath: root });

test("removing an alias whose targets are gone keeps resolution", () => withTree(root => {
  const base = options(root, { fs: ["./src/fs"], retired: ["./node_modules/waffle/fs/memory.ts"] });
  expect(samePathResolution(options(root, { fs: ["./src/fs"] }), base)).toBe(true);
}));

test("removing a live alias written without its extension changes resolution", () => withTree(root => {
  expect(samePathResolution(options(root, {}), options(root, { fs: ["./src/fs"] }))).toBe(false);
}));

test("removing a dead exact alias that shadowed a working wildcard changes resolution", () => withTree(root => {
  const base = options(root, { "pkg/x": ["./missing"], "pkg/*": ["./src/*"] });
  expect(samePathResolution(options(root, { "pkg/*": ["./src/*"] }), base)).toBe(false);
}));

test("changing a wildcard pattern changes resolution", () => withTree(root => {
  expect(samePathResolution(options(root, { "pkg/*": ["./other/*"] }), options(root, { "pkg/*": ["./src/*"] }))).toBe(false);
}));
