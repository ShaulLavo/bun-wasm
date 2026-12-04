import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { livePaths } from "./quality-structure";

test("an alias TypeScript resolves without the target's extension stays live; an unresolvable one drops", () => {
  const root = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "bun-wasm-quality-structure-"));
  try {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src/fs.ts"), "export {};\n");
    const paths = { fs: ["./src/fs"], retired: ["./node_modules/waffle/fs/memory.ts"], "wild/*": ["./missing/*"] };
    expect(livePaths({ paths, pathsBasePath: root })).toEqual({ fs: ["./src/fs"], "wild/*": ["./missing/*"] });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
