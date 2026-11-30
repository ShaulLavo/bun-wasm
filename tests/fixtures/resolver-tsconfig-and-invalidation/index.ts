import assert from "node:assert/strict";
import { existsSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const root = join(process.cwd(), "resolver-tsconfig-cases");
rmSync(root, { recursive: true, force: true });

function write(relative: string, contents: string) {
  const destination = join(root, relative);
  mkdirSync(dirname(destination), { recursive: true });
  writeFileSync(destination, contents);
}

function assertResolveFails(specifier: string, from: string): void {
  try {
    Bun.resolveSync(specifier, from);
  } catch {
    return;
  }
  assert.fail(`expected resolution failure for ${specifier}`);
}

function populateTempDir(dirPath: string, fileCount: number): void {
  mkdirSync(dirPath, { recursive: true });
  for (let i = 0; i < fileCount; i += 1) {
    writeFileSync(
      join(dirPath, `file_with_long_name_0123456789_0123456789_${i}.js`),
      `export const v = ${i};\n`,
    );
  }
}

function exerciseDeletedTempDirs(base: string): void {
  for (let round = 0; round < 8; round += 1) {
    const roundPath = join(base, `ephemeral-round-${round}`);
    for (let d = 0; d < 8; d += 1) {
      const dirPath = join(roundPath, `dir-${d}`);
      populateTempDir(dirPath, 160);
      const from = join(dirPath, "entry.js");
      const target = "file_with_long_name_0123456789_0123456789_0.js";
      const resolved = Bun.resolveSync(`./${target}`, from);
      assert.equal(resolved, join(dirPath, target));
    }
    rmSync(roundPath, { recursive: true, force: true });
  }
}

function exerciseDistinctMissingDirs(from: string): void {
  // Trailing-slash directory lookups hit `dir_info_cached` directly with no missing ancestor,
  // recording only `NOT_FOUND` keys without allocating live directory slots (so the 64-slot cap
  // never resets the cache). Running before heavy filesystem tests also avoids free-list slack
  // hiding hashbrown's 32,768->65,536 index rehash growth (~2.9-3.6 MiB across both index maps
  // if `clear_not_found_keys` is disabled).
  for (let i = 0; i < 1000; i += 1) {
    assertResolveFails(`./missing-warmup-${i}/`, from);
  }
  const rssBefore = process.memoryUsage().rss;
  for (let i = 0; i < 35000; i += 1) {
    assertResolveFails(`./missing-dir-${i}/`, from);
  }
  const delta = process.memoryUsage().rss - rssBefore;
  assert.ok(delta < 1024 * 1024, `expected bounded rss for distinct missing dirs, got ${delta} bytes`);
}

exerciseDistinctMissingDirs(import.meta.filename);

try {
  // 1. tsconfig.json baseUrl + paths (wildcard, fallback list, exact alias, baseUrl bare lookup)
  write(
    "tsconfig-app/tsconfig.json",
    JSON.stringify({
      compilerOptions: {
        baseUrl: "./src",
        paths: {
          "@/*": ["./*"],
          "@multi/*": ["./missing/*", "./features/*"],
          "app-config": ["./config.ts"],
        },
      },
    }),
  );
  write("tsconfig-app/src/utils/math.ts", "export const sum = (a: number, b: number) => a + b;\n");
  write("tsconfig-app/src/features/widget.tsx", "export const label = 'widget-tsx';\n");
  write("tsconfig-app/src/config.ts", "export const mode = 'configured';\n");
  write("tsconfig-app/src/base_only.ts", "export const fromBase = 'base-url-hit';\n");
  write(
    "tsconfig-app/src/nested/entry.ts",
    [
      'import { sum } from "@/utils/math";',
      'import { label } from "@multi/widget";',
      'import { mode } from "app-config";',
      'import { fromBase } from "base_only";',
      "export const result = { sum: sum(2, 3), label, mode, fromBase };",
      "",
    ].join("\n"),
  );

  const entryPath = join(root, "tsconfig-app/src/nested/entry.ts");
  const entryMod = await import(pathToFileURL(entryPath).href);
  assert.deepEqual(entryMod.result, {
    sum: 5,
    label: "widget-tsx",
    mode: "configured",
    fromBase: "base-url-hit",
  });

  const req = createRequire(entryPath);
  assert.equal(req("@/utils/math").sum(10, 4), 14);
  assert.equal(req("@multi/widget").label, "widget-tsx");
  assert.equal(req("app-config").mode, "configured");
  assert.equal(req("base_only").fromBase, "base-url-hit");
  assert.equal(Bun.resolveSync("@/utils/math", entryPath), join(root, "tsconfig-app/src/utils/math.ts"));
  console.log("tsconfig paths and baseUrl: ok");

  // 2. Live mutation of package.json exports and tsconfig.json paths invalidates resolver caches
  write("mutate-app/package.json", JSON.stringify({ type: "commonjs" }));
  write("mutate-app/node_modules/pkg/package.json", JSON.stringify({ exports: "./v1.js" }));
  write("mutate-app/node_modules/pkg/v1.js", "module.exports = 'v1';\n");
  write("mutate-app/node_modules/pkg/v2.js", "module.exports = 'v2';\n");
  write(
    "mutate-app/tsconfig.json",
    JSON.stringify({ compilerOptions: { paths: { "@live/*": ["./v1/*"] } } }),
  );
  write("mutate-app/v1/item.ts", "export const version = 'ts-v1';\n");
  write("mutate-app/v2/item.ts", "export const version = 'ts-v2';\n");
  write("mutate-app/index.ts", "export {};\n");

  const mutateFrom = join(root, "mutate-app/index.ts");
  const mutateReq = createRequire(mutateFrom);
  assert.equal(Bun.resolveSync("pkg", mutateFrom), join(root, "mutate-app/node_modules/pkg/v1.js"));
  assert.equal(mutateReq("pkg"), "v1");
  assert.equal(Bun.resolveSync("@live/item", mutateFrom), join(root, "mutate-app/v1/item.ts"));

  write("mutate-app/node_modules/pkg/package.json", JSON.stringify({ exports: "./v2.js" }));
  write(
    "mutate-app/tsconfig.json",
    JSON.stringify({ compilerOptions: { paths: { "@live/*": ["./v2/*"] } } }),
  );
  assert.equal(Bun.resolveSync("pkg", mutateFrom), join(root, "mutate-app/node_modules/pkg/v2.js"));
  assert.equal(mutateReq("pkg"), "v2");
  assert.equal(Bun.resolveSync("@live/item", mutateFrom), join(root, "mutate-app/v2/item.ts"));
  console.log("manifest and tsconfig invalidation: ok");

  // 3. Added bare packages and higher-priority sibling extensions take effect immediately
  write("fresh-app/sub/order.js", "export const ext = 'js';\n");
  write("fresh-app/index.ts", "export {};\n");
  const freshFrom = join(root, "fresh-app/index.ts");
  assert.throws(() => Bun.resolveSync("added", freshFrom));
  assert.equal(Bun.resolveSync("./sub/order", freshFrom), join(root, "fresh-app/sub/order.js"));

  write("fresh-app/node_modules/added/index.js", "export const added = true;\n");
  write("fresh-app/sub/order.ts", "export const ext = 'ts';\n");
  assert.equal(
    Bun.resolveSync("added", freshFrom),
    join(root, "fresh-app/node_modules/added/index.js"),
  );
  assert.equal(Bun.resolveSync("./sub/order", freshFrom), join(root, "fresh-app/sub/order.ts"));
  console.log("fresh additions and extension priority: ok");

  // 3b. Case-only rename and file-to-directory replacement refresh stale directory entries
  write("fresh-app/Case.ts", "export const c = 'upper';\n");
  write("fresh-app/change", "not a directory\n");
  assert.equal(Bun.resolveSync("./Case.ts", freshFrom), join(root, "fresh-app/Case.ts"));
  assert.throws(() => Bun.resolveSync("./change/child.ts", freshFrom));

  renameSync(join(root, "fresh-app/Case.ts"), join(root, "fresh-app/case.ts"));
  rmSync(join(root, "fresh-app/change"));
  write("fresh-app/change/child.ts", "export const child = true;\n");

  const renamed = Bun.resolveSync("./case.ts", freshFrom);
  assert.equal(renamed, join(root, "fresh-app/case.ts"));
  assert.equal(existsSync(renamed), true);
  assert.equal(
    Bun.resolveSync("./change/child.ts", freshFrom),
    join(root, "fresh-app/change/child.ts"),
  );
  // Coexisting case-differing files keep their exact entries on case-sensitive filesystems,
  // and a lone mismatched-case specifier fails rather than matching another spelling.
  write("fresh-app/Exact.ts", "export const exact = true;\n");
  assert.equal(Bun.resolveSync("./Exact.ts", freshFrom), join(root, "fresh-app/Exact.ts"));
  assert.throws(() => Bun.resolveSync("./exact.ts", freshFrom));
  write("fresh-app/Pair.js", "export const who = 'upper';\n");
  write("fresh-app/pair.js", "export const who = 'lower';\n");
  assert.equal(Bun.resolveSync("./Pair.js", freshFrom), join(root, "fresh-app/Pair.js"));
  assert.equal(Bun.resolveSync("./pair.js", freshFrom), join(root, "fresh-app/pair.js"));
  assert.throws(() => Bun.resolveSync("./PAIR.js", freshFrom));
  // Double-slash referrers do not loop on missing bare packages or `#imports` aliases
  const doubleSlashFrom = `/${freshFrom}`;
  assert.throws(() => Bun.resolveSync("missing-double-slash-pkg", doubleSlashFrom));
  assert.throws(() => Bun.resolveSync("#missing-double-slash-alias", doubleSlashFrom));
  console.log("case rename and file-to-dir replacement: ok");

  // 3c. Retargeting a directory symlink updates cached child realpaths while the old target still exists
  write("sym-app/a/index.js", "export const target = 'a';\n");
  write("sym-app/a/sub/leaf.js", "export const leaf = 'a-leaf';\n");
  write("sym-app/b/index.js", "export const target = 'b';\n");
  write("sym-app/b/sub/leaf.js", "export const leaf = 'b-leaf';\n");
  write("sym-app/index.ts", "export {};\n");
  symlinkSync(join(root, "sym-app/a"), join(root, "sym-app/link"));
  const symFrom = join(root, "sym-app/index.ts");
  assert.equal(Bun.resolveSync("./link/index.js", symFrom), join(root, "sym-app/a/index.js"));
  assert.equal(Bun.resolveSync("./link/sub/leaf.js", symFrom), join(root, "sym-app/a/sub/leaf.js"));

  rmSync(join(root, "sym-app/link"));
  symlinkSync(join(root, "sym-app/b"), join(root, "sym-app/link"));
  assert.equal(Bun.resolveSync("./link/index.js", symFrom), join(root, "sym-app/b/index.js"));
  assert.equal(Bun.resolveSync("./link/sub/leaf.js", symFrom), join(root, "sym-app/b/sub/leaf.js"));
  console.log("directory symlink retargeting: ok");

  // 3d. Registering plugins matches upstream tsconfig `paths` / `baseUrl` and ESM extension order
  write(
    "plugin-alias-app/package.json",
    JSON.stringify({ imports: { "#alias": "node:path", "#nodecand": "virtual-module" } }),
  );
  write(
    "plugin-alias-app/tsconfig.json",
    JSON.stringify({
      compilerOptions: { paths: { "#alias": ["./alias.ts"], "#nodecand": ["./candidate"] } },
    }),
  );
  write("plugin-alias-app/alias.ts", "export const fromTsconfig = true;\n");
  write("plugin-alias-app/candidate.node", "");
  write("plugin-alias-app/index.ts", "export {};\n");
  write("plugin-baseurl-app/package.json", JSON.stringify({ imports: { "#base": "virtual-module" } }));
  write("plugin-baseurl-app/tsconfig.json", JSON.stringify({ compilerOptions: { baseUrl: "./src" } }));
  write("plugin-baseurl-app/src/#base.ts", "export const fromBaseUrl = true;\n");
  write("plugin-baseurl-app/index.ts", "export {};\n");
  const pluginAliasFrom = join(root, "plugin-alias-app/index.ts");
  const pluginBaseFrom = join(root, "plugin-baseurl-app/index.ts");
  assert.equal(Bun.resolveSync("#alias", pluginAliasFrom), join(root, "plugin-alias-app/alias.ts"));
  assert.equal(Bun.resolveSync("#base", pluginBaseFrom), join(root, "plugin-baseurl-app/src/#base.ts"));
  Bun.plugin({
    name: "unrelated-plugin-alias-test",
    setup(build) {
      build.module("unrelated-virtual-module", () => ({ exports: { ok: true }, loader: "object" }));
      build.module("virtual-module", () => ({ exports: { virtual: true }, loader: "object" }));
    },
  });
  try {
    assert.equal(Bun.resolveSync("#alias", pluginAliasFrom), join(root, "plugin-alias-app/alias.ts"));
    assert.equal(Bun.resolveSync("#base", pluginBaseFrom), join(root, "plugin-baseurl-app/src/#base.ts"));
    const virtResolved = Bun.resolveSync("#nodecand", pluginAliasFrom);
    assert.ok(virtResolved.startsWith("bun:plugin:"), `expected plugin override, got ${virtResolved}`);
  } finally {
    Bun.plugin.clearAll();
  }
  console.log("tsconfig paths precedence with plugin: ok");

  // 4. Repeated invalidation, manifest edits, and multi-spelling renames keep linear memory bounded
  const pkgCount = 30;
  for (let i = 0; i < pkgCount; i += 1) {
    write(`mem-app/node_modules/p-${i}/package.json`, JSON.stringify({ name: `p-${i}`, main: "./index.js" }));
    write(`mem-app/node_modules/p-${i}/index.js`, `export const n = ${i};\n`);
  }
  write("mem-app/index.ts", "export {};\n");
  const memFrom = join(root, "mem-app/index.ts");
  for (let i = 0; i < pkgCount; i += 1) {
    assert.equal(Bun.resolveSync(`p-${i}`, memFrom), join(root, `mem-app/node_modules/p-${i}/index.js`));
  }
  // Cycle 250 files across 12 distinct case spellings (3,000 total distinct names)
  // after warming up once to prove Entry and path allocations are reclaimed on refresh.
  const caseCount = 250;
  const prefixes = [
    "Case", "case", "CAse", "caSe", "CaSe", "cAsE",
    "CASe", "cASE", "CasE", "cAse", "caSE", "CASE",
  ];
  for (let i = 0; i < caseCount; i += 1) {
    write(`mem-app/cases/${prefixes[0]}${i}.ts`, `export const v = ${i};\n`);
  }
  assert.equal(
    Bun.resolveSync(`./cases/${prefixes[0]}0.ts`, memFrom),
    join(root, `mem-app/cases/${prefixes[0]}0.ts`),
  );
  const rssAfterWarmup = process.memoryUsage().rss;
  const unrelatedPath = join(root, "mem-app/unrelated.txt");
  for (let iter = 0; iter < 120; iter += 1) {
    writeFileSync(unrelatedPath, `iter-${iter}`);
    for (let i = 0; i < pkgCount; i += 1) {
      Bun.resolveSync(`p-${i}`, memFrom);
    }
  }
  let spelling = 0;
  for (let round = 0; round < 36; round += 1) {
    const nextSpelling = (spelling + 1) % prefixes.length;
    for (let i = 0; i < caseCount; i += 1) {
      renameSync(
        join(root, `mem-app/cases/${prefixes[spelling]}${i}.ts`),
        join(root, `mem-app/cases/${prefixes[nextSpelling]}${i}.ts`),
      );
    }
    spelling = nextSpelling;
    const idx = round % caseCount;
    assert.equal(
      Bun.resolveSync(`./cases/${prefixes[spelling]}${idx}.ts`, memFrom),
      join(root, `mem-app/cases/${prefixes[spelling]}${idx}.ts`),
    );
  }
  exerciseDeletedTempDirs(root);
  const rssDelta = process.memoryUsage().rss - rssAfterWarmup;
  assert.ok(rssDelta < 4 * 1024 * 1024, `expected bounded rss growth, got ${rssDelta} bytes`);
  console.log("bounded invalidation memory: ok");
} finally {
  rmSync(root, { recursive: true, force: true });
}
