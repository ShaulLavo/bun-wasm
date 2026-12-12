import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { checkoutPaths, disposableCheckout, disposableEnv, git } from "./disposable-checkout.ts";

// Tests here start real processes or browsers. The limit only catches a hang.
setDefaultTimeout(120_000);

// The probes inject broken sources and weakened gate configs, then run the real gates.
// They do that in a disposable worktree of the checkout's HEAD, so no other process ever reads
// an injected file and a killed run cannot leave the checkout modified.
const checkout = resolve(import.meta.dir, "..");
const sources = checkoutPaths(checkout, ["--cached", "--others", "--exclude-standard"]);

function checkoutState(): string {
  const times = sources.map(path => `${path} ${lstatSync(resolve(checkout, path), { throwIfNoEntry: false })?.mtimeMs}`);
  return [git(checkout, ["status", "--porcelain=v1", "-z", "--untracked-files=all"])].concat(times).join("\n");
}

const before = checkoutState();
const tree = disposableCheckout(checkout);
const root = tree.path;
const env = disposableEnv(checkout);
afterAll(() => tree.remove());

type Probe = { file: string; source: string };

function withProbes(probes: readonly Probe[], check: () => void): void {
  const created: string[] = [];
  try {
    for (const { file, source } of probes) {
      const path = resolve(root, file);
      if (existsSync(path)) throw new Error(`Refusing to overwrite ${path}`);
      created.push(path);
      writeFileSync(path, source);
    }
    check();
  } finally {
    for (const path of created) rmSync(path, { force: true });
  }
}

function withProbe(file: string, source: string, check: () => void): void {
  withProbes([{ file, source }], check);
}

beforeAll(() => {
  const result = spawnSync("bun", ["run", "quality:duplicates"], { cwd: root, encoding: "utf8", env });
  if (result.status !== 0) throw new Error(`Duplicate baseline must pass before failure probes:\n${result.stdout}${result.stderr}`);
});

function rejectsGate(gate: string, diagnostic: string, args: string[] = []): string {
  const result = spawnSync("bun", ["run", `quality:${gate}`].concat(args), { cwd: root, encoding: "utf8", env });
  if (result.error) throw result.error;
  const output = result.stdout + result.stderr;
  expect(result.signal, output).toBeNull();
  expect(result.status, output).not.toBe(0);
  expect(output).toContain(diagnostic);
  return output;
}

function acceptsLint(): void {
  const result = spawnSync("bun", ["run", "quality:lint"], { cwd: root, encoding: "utf8", env });
  expect(result.status, result.stdout + result.stderr).toBe(0);
}

// Only ordinary source diagnostics accumulate in one lint run. Config and directive
// checks can stop the gate before it visits the other files, so run those separately.
const ternaryProbe = { file: "src/quality-ternary-probe.ts", source: "export const pick = (a: number) => a === 1 ? 1 : a === 2 ? 2 : 3;\n" };
const lintFailures = [
  { file: "scripts/quality-lint-probe.ts", source: "const unusedQualityProbe = 17;\n", rule: "no-unused-vars" },
  { file: "web/src/quality-global-probe.ts", source: "export const qualityAmbientName = () => name;\n", rule: "no-restricted-globals" },
  { ...ternaryProbe, rule: "no-nested-ternary" },
  {
    file: "sandbox/template-vite-vue/src/QualityVueProbe.vue",
    source: "<script setup lang=\"ts\">if (true) globalThis.console.log(name);</script>\n",
    rule: "no-restricted-globals",
  },
  {
    file: "sandbox/template-vite-vue/src/QualityVueTernaryProbe.vue",
    source: '<script setup lang="ts">const pick = (a: boolean, b: boolean) => a ? 1 : b ? 2 : 3; globalThis.console.log(pick(true, false));</script>\n',
    rule: "no-nested-ternary",
  },
  {
    file: "src/quality-else-probe.ts",
    source: "export function sign(a: number) { if (a > 0) return 1; else if (a < 0) return -1; return 0; }\n",
    rule: "no-else-return",
  },
];

function checkSourceDiagnostics(): void {
  const diagnostics = rejectsGate("lint", "unusedQualityProbe").split("\n");
  for (const { file, rule } of lintFailures) {
    const matches = diagnostics.filter(line => line.startsWith(`${file}:`));
    expect(matches.join("\n"), file).toContain(`(${rule})`);
  }
}

test("lint reports every broken TypeScript and Vue source at its own path", () => {
  withProbes(lintFailures, checkSourceDiagnostics);
});

test("lint rejects a Playwright waitForFunction predicate that can return a Promise, however the call reaches it", () => {
  const source = [
    "import type { Page } from \"playwright\";",
    "declare const page: Page;",
    "declare const untyped: any;",
    "declare const other: { waitForFunction(predicate: () => Promise<boolean>): void };",
    "const settled = async () => true;",
    "const ready = () => Promise.resolve(false);",
    "export const inline = () => page.waitForFunction(async () => true);",
    "export const named = () => page.waitForFunction(settled);",
    "export const promised = () => page.waitForFunction(ready);",
    "export const template = (pattern: RegExp) => page.waitForFunction(`async () => ${pattern.toString()}.test(\"\")`);",
    "export const literal = () => page.waitForFunction(\"async () => false\");",
    "export function bound() { const wait = page.waitForFunction.bind(page); return wait(settled); }",
    "export function called() { const { waitForFunction } = page; return waitForFunction.call(page, settled); }",
    "export const bracket = () => page[\"waitForFunction\"](settled);",
    "export const applied = () => page.waitForFunction.apply(page, [settled]);",
    "export const framed = () => page.mainFrame().waitForFunction(settled);",
    "export const loose = () => untyped.waitForFunction(settled);",
    "export const plain = () => page.waitForFunction(() => true);",
    "export function scoped() { const later = async () => true; return later; }",
    "export function shadowed() { const later = () => true; return page.waitForFunction(later); }",
    "export const unrelated = () => other.waitForFunction(settled);",
    "",
  ].join("\n");
  withProbe("scripts/quality-wait-probe.ts", source, () => {
    const output = rejectsGate("lint", "waitForFunction does not await an async predicate");
    for (const line of [7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17]) expect(output).toContain(`scripts/quality-wait-probe.ts:${line}:`);
    for (const line of [18, 19, 20, 21]) expect(output).not.toContain(`scripts/quality-wait-probe.ts:${line}:`);
  });
});

test("lint rejects a nested config that disables the ternary rule", () => {
  withProbes([
    ternaryProbe,
    { file: "src/.oxlintrc.json", source: '{"rules":{"no-nested-ternary":"off"}}\n' },
  ], () => rejectsGate("lint", "nested oxlint config: src/.oxlintrc.json"));
});
test("lint rejects an extra ignore file", () => {
  withProbe(".eslintignore", "src/**\n", () => rejectsGate("lint", "unexpected oxlint config or ignore file: .eslintignore"));
});
test("lint rejects a suppression file", () => {
  withProbe("oxlint-suppressions.json", "{}\n", () => rejectsGate("lint", "unexpected oxlint config or ignore file: oxlint-suppressions.json"));
});

const forbiddenDirectives = [
  {
    file: "src/quality-inline-disable-probe.ts",
    source: "/* oxlint-disable no-nested-ternary */\nexport const pick = (a: boolean, b: boolean) => a ? 1 : b ? 2 : 3;\n/* oxlint-enable no-nested-ternary */\n",
  },
  {
    file: "sandbox/template-vite-vue/src/QualityVueDisableProbe.vue",
    source: '<script setup lang="ts">\nconst quote = `"`; /* oxlint-disable no-nested-ternary */ const otherQuote = `"`;\nconst pick = (a: boolean, b: boolean) => a ? 1 : b ? 2 : 3;\nglobalThis.console.log(quote, otherQuote, pick(true, false));\n</script>\n',
  },
  {
    file: "src/quality-inline-blanket-probe.ts",
    source: "// oxlint-disable-next-line\nexport const pick = (a: boolean, b: boolean) => a ? 1 : b ? 2 : 3;\n",
  },
  {
    file: "src/quality-inline-desc-blanket-probe.ts",
    source: "// oxlint-disable-next-line --keep\nexport const pick = (a: boolean, b: boolean) => a ? 1 : b ? 2 : 3;\n",
  },
  {
    file: "src/quality-inline-comma-blanket-probe.ts",
    source: "// oxlint-disable-next-line ,,\nexport const pick = (a: boolean, b: boolean) => a ? 1 : b ? 2 : 3;\n",
  },
  {
    file: "src/quality-inline-trailing-space-blanket-probe.ts",
    source: "/* oxlint-disable - */\nexport const pick = (a: boolean, b: boolean) => a ? 1 : b ? 2 : 3;\n",
  },
  {
    file: "src/quality-inline-hyphen-word-probe.ts",
    source: "// oxlint-disable-next-line no-unused-vars -reason no-nested-ternary\nexport const pick = (a: boolean, b: boolean) => a ? 1 : b ? 2 : 3;\n",
  },
  {
    file: "src/quality-inline-bom-probe.ts",
    source: "/* oxlint-disable no-irregular-whitespace */\n// oxlint-disable-next-line no-unused-vars -\uFEFF no-nested-ternary\nexport const pick = (a: boolean, b: boolean) => a ? 1 : b ? 2 : 3;\n",
  },
];
for (const { file, source } of forbiddenDirectives) {
  test(`lint rejects inline suppression in ${file}`, () => {
    withProbe(file, source, () => rejectsGate("lint", `${file}: disallowed inline lint suppression`));
  });
}

test("lint accepts a directive inside Vue template text", () => {
  withProbe(
    "sandbox/template-vite-vue/src/QualityVueSafeTemplateProbe.vue",
    '<script setup lang="ts">\nconst s = `/* oxlint-disable no-nested-ternary */`;\nglobalThis.console.log(s);\n</script>\n',
    acceptsLint,
  );
});
test("lint accepts unprotected rules and directive descriptions", () => {
  withProbe(
    "src/quality-inline-single-hyphen-probe.ts",
    "// oxlint-disable-next-line no-unused-vars - fixture rationale\nconst reviewUnused = 1;\n// oxlint-disable-next-line no-unused-vars-- The text no-nested-ternary is in the description.\nconst reviewUnused2 = 2;\n/* eslint-disable no-unused-vars */\nconst reviewUnused3 = 3;\n/* eslint-enable no-unused-vars, no-console, no-nested-ternary */\nexport const reviewUsed = 4;\n",
    acceptsLint,
  );
});
test("lint rejects a changed escaped callsite exception", () => {
  lintEdit("tests/async-context-runtime/escaped-callsite.mjs", original => original.replace(
    "// oxlint-disable-next-line -- Keep the intrinsic identifier escaped for this grammar regression.",
    "/* oxlint-disable-next-line -- Keep the intrinsic identifier escaped for this grammar regression. */ globalThis.console.log(als ? 1 : code ? 2 : 3);",
  ), "disallowed inline lint suppression");
});
test("lint fails when oxlint silently skips a lintable file", () => {
  withProbe(
    "src/quality-heap-min.ts",
    "export const pick = (a: boolean, b: boolean) => a ? 1 : b ? 2 : 3;\n",
    () => rejectsGate("lint", "oxlint skipped lintable file(s)"),
  );
});

const grandfatheredBody = [
  "  const module: Cursor = { bytes, at: 8 };",
  "  while (module.at < bytes.length) {",
  "    const id = bytes[module.at++];",
  "    const size = readUnsigned(module);",
  "    const section: Cursor = { bytes: bytes.subarray(module.at, module.at + size), at: 0 };",
  "    module.at += size;",
  "    const limits = id === 2 ? memoryImport(section) : id === 5 && readUnsigned(section) > 0 ? readLimits(section) : undefined;",
  "    if (limits) return limits.maximum === undefined ? undefined : limits.maximum * 65536;",
  "  }",
  "  return undefined;",
].join("\n");

function lintEdit(file: string, edit: (original: string) => string, diagnostic?: string): void {
  const path = resolve(root, file);
  const original = readFileSync(path, "utf8");
  const changed = edit(original);
  expect(changed).not.toBe(original);
  try {
    writeFileSync(path, changed);
    if (diagnostic === undefined) return acceptsLint();
    rejectsGate("lint", diagnostic);
  } finally {
    writeFileSync(path, original);
  }
}

const engineFile = "src/engine-kind.ts";
function editEngine(edit: (original: string) => string, diagnostic?: string): void {
  lintEdit(engineFile, original => {
    expect(original).toContain(grandfatheredBody);
    return edit(original);
  }, diagnostic);
}

test("lint rejects a new ternary alongside a grandfathered one", () => {
  editEngine(original => `${original}\nexport const qualityAddedTernary = (n: number) => n === 1 ? "a" : n === 2 ? "b" : "c";\n`, "no-nested-ternary");
});
test("lint rejects a grandfathered ternary moved to another function", () => {
  editEngine(original => original.replace(grandfatheredBody, "  return qualityExtractedMemoryMax(bytes);")
    + `\nfunction qualityExtractedMemoryMax(bytes: Uint8Array): number | undefined {\n${grandfatheredBody}\n}\n`, "no-nested-ternary");
});
test("lint rejects a grandfathered ternary wrapped in an anonymous function", () => {
  editEngine(original => original.replace(
    grandfatheredBody,
    `    const limits = (() => {\n${grandfatheredBody}\n      return limits;\n    })();`,
  ), "no-nested-ternary");
});
test("lint rejects stale entries when a grandfathered ternary is removed", () => {
  editEngine(original => original.replace(grandfatheredBody, "    let limits = undefined;\n    if (flags & 1) { limits = readVarUint(bytes, offset); }"),
    `stale nested-ternary baseline entry ${engineFile}:`);
});
test("lint allows UTF-8 and an adjacent statement before an unchanged ternary", () => {
  editEngine(original => `// Café 🚀 non-ASCII comment\n${original.replace("    const limits =", "    void size;\n    const limits =")}`);
});
test("lint rejects nested ternary baseline growth", () => {
  lintEdit(".oxlint-nested-ternary-baseline.json", original => {
    const mutated = JSON.parse(original) as { reason: string; files: Record<string, string[]> };
    mutated.files[engineFile] = mutated.files[engineFile]!.concat(["0123456789abcdef"]);
    return `${JSON.stringify(mutated, null, 2)}\n`;
  }, "nested-ternary baseline adds allowance");
});

const configFile = ".oxlintrc.json";
const weakCycleRule = "oxlint config weakens required rule: import/no-cycle";
test("lint rejects disabling cycle checks", () => {
  lintEdit(configFile, original => original.replace('"import/no-cycle": "error"', '"import/no-cycle": "off"'), weakCycleRule);
});
test("lint rejects limiting cycle depth", () => {
  lintEdit(configFile, original => original.replace('"import/no-cycle": "error"', '"import/no-cycle": ["error", { "maxDepth": 1 }]'), weakCycleRule);
});
test("lint rejects excluding paths from cycle checks", () => {
  lintEdit(configFile, original => {
    const withExclude = JSON.parse(original) as { overrides: Record<string, unknown>[] };
    withExclude.overrides[0]!.excludeFiles = ["src/review-cycle-a.ts", "web/src/review-cycle-b.ts"];
    return JSON.stringify(withExclude, null, 2);
  }, weakCycleRule);
});
test("lint rejects negated cycle paths", () => {
  lintEdit(configFile, original => original.replace('"web/src/**/*"', '"web/src/**/*", "!src/review-cycle-a.ts"'), weakCycleRule);
});
test("lint rejects expanded ignore patterns", () => {
  lintEdit(configFile, original => original.replace('"**/node_modules/**",', '"**/node_modules/**",\n    "src/quality-ignore-probe.ts",'), "oxlint config adds ignorePatterns entry: src/quality-ignore-probe.ts");
});
test("lint rejects a max-depth override", () => {
  lintEdit(configFile, original => original.replace('"no-nested-ternary": "error",', '"no-nested-ternary": "error",\n    "eslint/max-depth": "off",'), "oxlint config weakens required rule: max-depth");
});

function probeStructurePolicyTampering(): void {
  const allowPath = resolve(root, ".unknot.allow");
  const originalAllow = readFileSync(allowPath, "utf8");
  const configPath = resolve(root, ".unknot.json");
  const originalConfig = readFileSync(configPath, "utf8");
  const projectPath = resolve(root, "tsconfig.unknot.json");
  const originalProject = readFileSync(projectPath, "utf8");
  try {
    writeFileSync(allowPath, `${originalAllow}module-cycle src <-> web/src/net\n`);
    rejectsGate("structure", "structure allowlist adds entry");
    writeFileSync(allowPath, originalAllow.replace(" module-cycle", ""));
    rejectsGate("structure", "structure allowlist removes adopted rule");
    writeFileSync(allowPath, originalAllow);
    writeFileSync(configPath, `${JSON.stringify({ ...JSON.parse(originalConfig), rules: { "module-cycle": false } }, null, 2)}\n`);
    rejectsGate("structure", "structure config disables adopted rule");
    writeFileSync(configPath, `${JSON.stringify({ ...JSON.parse(originalConfig), rules: { "wide-directory": { max: 100 } } }, null, 2)}\n`);
    rejectsGate("structure", "structure config weakens rule");
    writeFileSync(configPath, `${JSON.stringify({ ...JSON.parse(originalConfig), ignore: ["web/src/net/**"] }, null, 2)}\n`);
    rejectsGate("structure", "structure config adds ignore pattern");
    withProbe("tsconfig.unknot-shadow-probe.json", '{"extends":"./tsconfig.unknot.json","compilerOptions":{"moduleSuffixes":[".missing"]}}\n', () => {
      writeFileSync(configPath, `${JSON.stringify({ ...JSON.parse(originalConfig), projects: ["tsconfig.unknot-shadow-probe.json", "tsconfig.unknot.json"] }, null, 2)}\n`);
      rejectsGate("structure", "structure config reorders or removes project");
    });
    writeFileSync(configPath, originalConfig);
    writeFileSync(projectPath, originalProject.replace('    "web/src/**/*"\n', "").replace('"src/**/*",\n', '"src/**/*"\n'));
    rejectsGate("structure", "structure project tsconfig.unknot.json removes include");
    writeFileSync(projectPath, `${JSON.stringify({ ...JSON.parse(originalProject), compilerOptions: { allowJs: false } }, null, 2)}\n`);
    rejectsGate("structure", "structure project tsconfig.unknot.json changes resolution option: allowJs");
    writeFileSync(projectPath, `${JSON.stringify({ ...JSON.parse(originalProject), compilerOptions: { moduleSuffixes: [".missing"] } }, null, 2)}\n`);
    rejectsGate("structure", "structure project tsconfig.unknot.json changes resolution option: moduleSuffixes");
    const qualityTsconfig = JSON.parse(readFileSync(resolve(root, "web/tsconfig.quality.json"), "utf8")) as { compilerOptions?: { paths?: Record<string, string[]> } };
    expect(qualityTsconfig.compilerOptions?.paths).toBeDefined();
    writeFileSync(projectPath, `${JSON.stringify({ ...JSON.parse(originalProject), compilerOptions: { paths: qualityTsconfig.compilerOptions?.paths } }, null, 2)}\n`);
    rejectsGate("structure", "structure project tsconfig.unknot.json changes resolution option: pathsBasePath");
  } finally {
    writeFileSync(allowPath, originalAllow);
    writeFileSync(configPath, originalConfig);
    writeFileSync(projectPath, originalProject);
  }
}

test("structure rejects import cycles and nested configuration", () => {
  withProbe("src/quality-cycle-a.ts", 'import { b } from "./quality-cycle-b"; export const a = () => b();\n', () => {
    withProbe("src/quality-cycle-b.ts", 'import { a } from "./quality-cycle-a"; export const b = () => a();\n', () => {
      rejectsGate("structure", "import-cycle");
      withProbe("src/.unknot.json", '{"ignore":["**"]}\n', () => rejectsGate("structure", "nested unknot config: src/.unknot.json"));
    });
  });
});
test("lint rejects imports that cycle across projects", () => {
  withProbe("src/quality-cross-a.ts", 'import { b } from "../web/src/quality-cross-b"; export const a = () => b();\n', () => {
    withProbe("web/src/quality-cross-b.ts", 'import { a } from "../../src/quality-cross-a"; export const b = () => a();\n', () => rejectsGate("lint", "no-cycle"));
  });
});
test("structure rejects module cycles and attempts to weaken the policy", () => {
  withProbe("src/quality-cross-net-a.ts", 'import { b } from "../web/src/net/quality-cross-net-b"; export const a = () => b();\n', () => {
    withProbe("web/src/net/quality-cross-net-b.ts", 'import { a } from "../../../src/quality-cross-net-a"; export const b = () => a();\n', () => {
      rejectsGate("structure", "module-cycle");
      probeStructurePolicyTampering();
    });
  });
});
test("strict scripts project rejects a wrong type", () => {
  withProbe("scripts/quality-type-probe.ts", 'export const qualityValue: number = "wrong";\n', () => rejectsGate("types", "not assignable to type 'number'"));
});
test("Knip rejects a new unreferenced source file", () => {
  withProbe("src/quality-unused-probe.ts", "export const qualityUnusedProbe = 31;\n", () => rejectsGate("unused", "src/quality-unused-probe.ts"));
}, 60_000);
test("fixed clone baseline rejects a new exact source copy", () => {
  withProbe("src/quality-clone-probe.ts", readFileSync(resolve(root, "src/bun-adapter.ts"), "utf8"), () => rejectsGate("duplicates", "new clone"));
});
test("duplicate gate rejects another typed adapter copy", () => {
  withProbe("crates/bunwasm-runtime/src/js/quality_assert_clone_probe.ts", readFileSync(resolve(root, "crates/bunwasm-runtime/src/js/assert.ts"), "utf8"), () => rejectsGate("duplicates", "new clone"));
});
// Different names/literals and an extra statement avoid an exact token clone.
function rustFunction(name: string, value: string, factor: number, extra: string): string {
  return `fn ${name}(${value}: i32) -> i32 {
    let mut total = ${value} * ${factor};
    for item in 0..${value} {
      if item % ${factor} == 0 {
        total += item;
      } else {
        total -= item;
      }
      total = total.wrapping_mul(${factor});
    }
    total = total.wrapping_add(${value});
    total = total.rotate_left(${factor});
    ${extra}
    if total > ${factor} { total / ${factor} } else { total + ${factor} }
  }`;
}
test("structural Rust clones also fail the same baseline", () => {
  const source = rustFunction("quality_first", "input", 3, "") + "\n" + rustFunction("quality_second", "count", 5, "total += 1;");
  withProbe("crates/bunwasm-runtime/src/quality_clone_probe.rs", source, () => {
    expect(rejectsGate("duplicates", "new clone", ["--kind", "ast"])).toContain("quality_clone_probe.rs");
  });
});

test("probes edit only the disposable worktree and leave the real checkout untouched", () => {
  expect(root.startsWith(checkout)).toBe(false);
  expect(checkoutState()).toBe(before);
});
