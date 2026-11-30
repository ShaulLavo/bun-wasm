import assert from "node:assert/strict";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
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
  console.log("case rename and file-to-dir replacement: ok");

  // 4. Repeated invalidation and manifest edits keep linear memory bounded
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
  const rssAfterWarmup = process.memoryUsage().rss;
  for (let iter = 0; iter < 120; iter += 1) {
    write("mem-app/unrelated.txt", `iter-${iter}`);
    for (let i = 0; i < pkgCount; i += 1) {
      Bun.resolveSync(`p-${i}`, memFrom);
    }
  }
  const rssDelta = process.memoryUsage().rss - rssAfterWarmup;
  assert.ok(rssDelta < 4 * 1024 * 1024, `expected bounded rss growth, got ${rssDelta} bytes`);
  console.log("bounded invalidation memory: ok");
} finally {
  rmSync(root, { recursive: true, force: true });
}
