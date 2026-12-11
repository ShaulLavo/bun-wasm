import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, relative, resolve } from "node:path";
import ts from "typescript-api";
import { resolveBaseRef } from "./quality-duplicates";

type Span = { offset: number; length: number; line: number; column: number };
type Diagnostic = { code?: string; message: string; severity?: string; filename: string; labels?: { span?: Span }[] };
type CachedFile = {
  readonly bytes: Buffer;
  readonly sourceFile: ts.SourceFile | undefined;
};
type NestedTernaryBaseline = {
  readonly reason: string;
  readonly files: Readonly<Record<string, readonly string[]>>;
};

const root = resolve(import.meta.dir, "..");
const baselineFilename = ".oxlint-nested-ternary-baseline.json";
const baselinePath = resolve(root, baselineFilename);
const nestedTernaryCode = "eslint(no-nested-ternary)";
const fingerprintPattern = /^[0-9a-f]{16}$/;
const astLintableExtensions = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const oxlintExtensions = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte", ".astro"]);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function scriptKindFor(filename: string): ts.ScriptKind {
  switch (extname(filename).toLowerCase()) {
    case ".tsx": return ts.ScriptKind.TSX;
    case ".jsx": return ts.ScriptKind.JSX;
    case ".ts": case ".mts": case ".cts": return ts.ScriptKind.TS;
    default: return ts.ScriptKind.JS;
  }
}

function loadCachedFile(fileCache: Map<string, CachedFile>, filename: string): CachedFile {
  const existing = fileCache.get(filename);
  if (existing) return existing;
  const bytes = readFileSync(resolve(root, filename));
  const sourceFile = astLintableExtensions.has(extname(filename).toLowerCase())
    ? ts.createSourceFile(filename, bytes.toString("utf8"), ts.ScriptTarget.Latest, true, scriptKindFor(filename))
    : undefined;
  const entry: CachedFile = { bytes, sourceFile };
  fileCache.set(filename, entry);
  return entry;
}

function propertyNameLabel(name: ts.PropertyName): string {
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name)) return name.text;
  if (ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
  return "<computed>";
}

function declarationLabel(node: ts.Node): string | undefined {
  if (ts.isFunctionDeclaration(node)) return `function:${node.name?.text ?? "<anon>"}`;
  if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) return `class:${node.name?.text ?? "<anon>"}`;
  if (ts.isMethodDeclaration(node)) return `method:${propertyNameLabel(node.name)}`;
  if (ts.isGetAccessorDeclaration(node)) return `get:${propertyNameLabel(node.name)}`;
  if (ts.isSetAccessorDeclaration(node)) return `set:${propertyNameLabel(node.name)}`;
  if (ts.isConstructorDeclaration(node)) return "constructor";
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) return `var:${node.name.text}`;
  if (ts.isPropertyAssignment(node)) return `prop:${propertyNameLabel(node.name)}`;
  if (ts.isFunctionExpression(node)) return `fn:${node.name?.text ?? "<anon>"}`;
  if (ts.isArrowFunction(node)) return "arrow";
  return undefined;
}

function enclosingDeclarationPath(sourceFile: ts.SourceFile, offset: number): string {
  const labels: string[] = [];
  let current: ts.Node = sourceFile;
  while (true) {
    let next: ts.Node | undefined;
    ts.forEachChild(current, child => {
      if (next !== undefined) return;
      if (child.getStart(sourceFile) <= offset && offset < child.getEnd()) next = child;
    });
    if (!next) break;
    const label = declarationLabel(next);
    if (label) labels.push(label);
    current = next;
  }
  return labels.length > 0 ? labels.join(">") : "<top-level>";
}

function spanHash(fileCache: Map<string, CachedFile>, filename: string, span: Span | undefined): string {
  if (!span || span.offset < 0 || span.length <= 0) return "missing-span";
  const { bytes, sourceFile } = loadCachedFile(fileCache, filename);
  const enclosing = sourceFile
    ? enclosingDeclarationPath(sourceFile, bytes.subarray(0, span.offset).toString("utf8").length)
    : "<component>";
  return createHash("sha256")
    .update(`${filename}\0${enclosing}\0`)
    .update(bytes.subarray(span.offset, span.offset + span.length))
    .digest("hex")
    .slice(0, 16);
}

function formatDiagnostic(diagnostic: Diagnostic): string {
  const span = diagnostic.labels?.[0]?.span;
  const location = span ? `${diagnostic.filename}:${span.line}:${span.column}` : diagnostic.filename;
  return `${location} ${diagnostic.code ?? "oxlint"}: ${diagnostic.message}`;
}

const skippedNestedDirs = new Set([".git", ".ci-bun-cache", "node_modules", "target", "vendor", "dist"]);
const oxlintConfigNames = new Set([
  ".eslintignore",
  ".oxlintignore",
  "eslint-suppressions.json",
  "oxlint-suppressions.json",
  ".oxlintrc.json",
  ".oxlintrc.jsonc",
  "oxlint.config.ts",
  "oxlint.config.mts",
  "oxlint.config.cts",
  "oxlint.config.js",
  "oxlint.config.mjs",
  "oxlint.config.cjs",
]);

function verifyNoRootExtraOxlintFiles(): void {
  for (const name of oxlintConfigNames) {
    if (name === ".oxlintrc.json") continue;
    if (existsSync(resolve(root, name))) {
      throw new Error(`unexpected oxlint config or ignore file: ${name}`);
    }
  }
}

export function verifyNoNestedConfigs(filenames: ReadonlySet<string>, label: string, dir = root): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const entryPath = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      if (skippedNestedDirs.has(entry.name) || (dir === root && entry.name.startsWith("target-"))) continue;
      verifyNoNestedConfigs(filenames, label, entryPath);
      continue;
    }
    if (dir !== root && filenames.has(entry.name)) {
      throw new Error(`nested ${label}: ${relative(root, entryPath).replaceAll("\\", "/")}`);
    }
  }
}

function loadOxlintIgnoreMatchers(): readonly Bun.Glob[] {
  const parsed = JSON.parse(readFileSync(resolve(root, ".oxlintrc.json"), "utf8")) as { ignorePatterns?: unknown };
  const patterns = Array.isArray(parsed.ignorePatterns)
    ? parsed.ignorePatterns.filter((value): value is string => typeof value === "string")
    : [];
  return patterns.map(pattern => new Bun.Glob(pattern));
}

function collectLintableFiles(ignoreMatchers: readonly Bun.Glob[]): string[] {
  const output = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const out: string[] = [];
  for (const relPath of output.split("\0")) {
    if (!relPath) continue;
    if (!oxlintExtensions.has(extname(relPath).toLowerCase())) continue;
    if (ignoreMatchers.some(glob => glob.match(relPath))) continue;
    if (!existsSync(resolve(root, relPath))) continue;
    out.push(relPath);
  }
  out.sort();
  return out;
}

function isErrorRuleLevel(value: unknown): boolean {
  if (value === "error" || value === 2) return true;
  if (!Array.isArray(value) || value.length === 0) return false;
  return value[0] === "error" || value[0] === 2;
}

function isStrongMaxDepth(value: unknown): boolean {
  if (!isErrorRuleLevel(value) || !Array.isArray(value) || value.length < 2) return false;
  const opt = value[1];
  if (typeof opt === "number") return opt <= 3;
  return isObject(opt) && typeof opt.max === "number" && opt.max <= 3;
}

function isStrongNoElseReturn(value: unknown): boolean {
  if (!isErrorRuleLevel(value) || !Array.isArray(value) || !isObject(value[1])) return false;
  return value[1].allowElseIf === false;
}

function isStrongImportCycle(value: unknown): boolean {
  if (value === "error" || value === 2) return true;
  return Array.isArray(value) && value.length === 1 && (value[0] === "error" || value[0] === 2);
}

const importCycleRuleAliases = ["import/no-cycle", "import-x/no-cycle", "eslint-plugin-import/no-cycle"] as const;

function assertStrongOxlintRule(
  rules: Record<string, unknown>,
  rule: string,
  aliases: readonly string[],
  check: (value: unknown) => boolean,
): boolean {
  let matched = false;
  for (const key of aliases) {
    if (!Object.hasOwn(rules, key)) continue;
    if (!check(rules[key])) {
      throw new Error(`oxlint config weakens required rule: ${rule}`);
    }
    matched = true;
  }
  return matched;
}

function assertNoWeakProtectedRules(rules: Record<string, unknown>): {
  hasNestedTernary: boolean;
  hasMaxDepth: boolean;
  hasNoElseReturn: boolean;
  hasImportCycle: boolean;
} {
  return {
    hasNestedTernary: assertStrongOxlintRule(
      rules,
      "no-nested-ternary",
      ["no-nested-ternary", "eslint/no-nested-ternary"],
      isErrorRuleLevel,
    ),
    hasMaxDepth: assertStrongOxlintRule(rules, "max-depth", ["max-depth", "eslint/max-depth"], isStrongMaxDepth),
    hasNoElseReturn: assertStrongOxlintRule(
      rules,
      "no-else-return",
      ["no-else-return", "eslint/no-else-return"],
      isStrongNoElseReturn,
    ),
    hasImportCycle: assertStrongOxlintRule(rules, "import/no-cycle", importCycleRuleAliases, isStrongImportCycle),
  };
}

function verifyOxlintIgnorePatternsNotExpanded(currentPatterns: readonly unknown[]): void {
  const baseText = loadComparisonFile(".oxlintrc.json", "OXLINT_BASE_REF");
  if (baseText === undefined) return;
  const baseParsed: unknown = JSON.parse(baseText);
  const baseList = isObject(baseParsed) && Array.isArray(baseParsed.ignorePatterns) ? baseParsed.ignorePatterns : [];
  const allowed = new Set(baseList.filter((item): item is string => typeof item === "string"));
  for (const pattern of currentPatterns) {
    if (typeof pattern !== "string" || !allowed.has(pattern)) {
      throw new Error(`oxlint config adds ignorePatterns entry: ${String(pattern)}`);
    }
  }
}

function verifyOxlintOverrideRules(overrides: readonly unknown[], rootHasCycleGuard: boolean): void {
  let hasSrcCycleGuard = rootHasCycleGuard;
  let hasWebSrcCycleGuard = rootHasCycleGuard;
  for (const item of overrides) {
    if (!isObject(item)) continue;
    if (Object.hasOwn(item, "plugins")) {
      const overridePlugins = Array.isArray(item.plugins) ? item.plugins : [];
      if (!overridePlugins.includes("import")) {
        throw new Error("oxlint config override disables plugin: import");
      }
    }
    const files = Array.isArray(item.files) ? item.files : [];
    const rules = isObject(item.rules) ? item.rules : {};
    const status = assertNoWeakProtectedRules(rules);
    const hasExclude = Object.hasOwn(item, "excludeFiles")
      && (!Array.isArray(item.excludeFiles) || item.excludeFiles.length > 0);
    const hasNegatedFile = files.some(file => typeof file !== "string" || file.startsWith("!"));
    if (status.hasImportCycle && !hasExclude && !hasNegatedFile) {
      if (files.includes("src/**/*")) hasSrcCycleGuard = true;
      if (files.includes("web/src/**/*")) hasWebSrcCycleGuard = true;
    }
  }
  if (!hasSrcCycleGuard || !hasWebSrcCycleGuard) {
    throw new Error("oxlint config weakens required rule: import/no-cycle");
  }
}

function verifyOxlintConfig(): void {
  const parsed: unknown = JSON.parse(readFileSync(resolve(root, ".oxlintrc.json"), "utf8"));
  if (!isObject(parsed) || !isObject(parsed.rules)) {
    throw new Error("oxlint config must define rules");
  }
  if (Object.hasOwn(parsed, "extends")) {
    throw new Error("oxlint config must not use extends");
  }
  const plugins = Array.isArray(parsed.plugins) ? parsed.plugins : [];
  if (!plugins.includes("import")) {
    throw new Error("oxlint config must enable plugin: import");
  }
  const ignorePatterns = Array.isArray(parsed.ignorePatterns) ? parsed.ignorePatterns : [];
  verifyOxlintIgnorePatternsNotExpanded(ignorePatterns);
  const rootStatus = assertNoWeakProtectedRules(parsed.rules);
  if (!rootStatus.hasNestedTernary) {
    throw new Error("oxlint config weakens required rule: no-nested-ternary");
  }
  if (!rootStatus.hasMaxDepth) {
    throw new Error("oxlint config weakens required rule: max-depth");
  }
  if (!rootStatus.hasNoElseReturn) {
    throw new Error("oxlint config weakens required rule: no-else-return");
  }
  const overrides = Array.isArray(parsed.overrides) ? parsed.overrides : [];
  verifyOxlintOverrideRules(overrides, rootStatus.hasImportCycle);
}

const protectedInlineRulePattern = /(?:^|\/)(?:no-nested-ternary|no-else-return|max-depth|no-cycle)$/;
const rustWhitespacePattern = /\p{White_Space}/u;
const rustTrimStartPattern = /^\p{White_Space}+/u;
const unusedDisableDirectiveMessagePattern = /^Unused (?:oxlint|eslint)-disable directive\b/;
const unusedEnableDirectiveMessagePattern = /^Unused (?:oxlint|eslint)-enable directive\b/;
// `tests/async-context-runtime/prepare-probe.ts` asserts this exact 5-line fixture contains
// neither "eval", "await", nor "yield", so it cannot name `no-eval` in its comment.
const escapedCallsiteExactText = [
  "export function escapedCallsite(code, als) {",
  "  void als;",
  "  // oxlint-disable-next-line -- Keep the intrinsic identifier escaped for this grammar regression.",
  "  return e\\u0076al(code);",
  "}",
  "",
].join("\n");

function isRustWhitespace(ch: string | undefined): boolean {
  return ch !== undefined && rustWhitespacePattern.test(ch);
}

function stripCommentPrefix(raw: string): { body: string; bodyByteStart: number } {
  const withoutClose = raw.startsWith("/*") && raw.endsWith("*/") ? raw.slice(0, -2) : raw;
  const delimLen = raw.startsWith("/*") || raw.startsWith("//") ? 2 : 0;
  const afterDelim = withoutClose.slice(delimLen);
  const leadingWs = rustTrimStartPattern.exec(afterDelim)?.[0] ?? "";
  return {
    body: afterDelim.slice(leadingWs.length),
    bodyByteStart: delimLen + Buffer.byteLength(leadingWs, "utf8"),
  };
}

// Mirrors oxc_linter's match_directive + collect_rule_names (oxlint v1.88.0) so
// whitespace (Rust char::is_whitespace = Unicode White_Space, excluding U+FEFF)
// and description separators (`--` anywhere, or single `-` surrounded by White_Space)
// match Oxlint's own parser identically.
function matchOxlintDirectiveRest(body: string): { rest: string; restByteOffset: number; isEnable: boolean } | undefined {
  let prefixLen = 0;
  if (body.startsWith("oxlint-")) prefixLen = "oxlint-".length;
  if (prefixLen === 0 && body.startsWith("eslint-")) prefixLen = "eslint-".length;
  if (prefixLen === 0) return undefined;
  const rest = body.slice(prefixLen);
  let matchedKind: string | undefined;
  for (const kind of ["disable-next-line", "disable-line", "disable", "enable"]) {
    if (rest.startsWith(kind)) {
      matchedKind = kind;
      break;
    }
  }
  if (matchedKind === undefined) return undefined;
  const after = rest.slice(matchedKind.length);
  if (after.length > 0 && !isRustWhitespace(Array.from(after)[0])) return undefined;
  return { rest: after, restByteOffset: prefixLen + matchedKind.length, isEnable: matchedKind === "enable" };
}

type ParsedDirectiveRule = {
  readonly name: string;
  readonly byteStart: number;
  readonly byteEnd: number;
};

function parseDirectiveRuleNames(rest: string, baseByteOffset: number): ParsedDirectiveRule[] {
  const chars = Array.from(rest);
  const rules: ParsedDirectiveRule[] = [];
  let bytePos = baseByteOffset;
  let ruleStart: number | undefined;
  let ruleStartByte = baseByteOffset;
  let ruleEnd = chars.length;
  let ruleEndByte = baseByteOffset;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    const chBytes = Buffer.byteLength(ch, "utf8");
    const prev = i > 0 ? chars[i - 1] : undefined;
    const next = i + 1 < chars.length ? chars[i + 1] : undefined;
    const isDescStart = ch === "-" && (next === "-" || (isRustWhitespace(prev) && isRustWhitespace(next)));
    if (isDescStart) {
      ruleEnd = i;
      ruleEndByte = bytePos;
      break;
    }
    if (ch === "," || isRustWhitespace(ch)) {
      if (ruleStart !== undefined) {
        rules.push({ name: chars.slice(ruleStart, i).join(""), byteStart: ruleStartByte, byteEnd: bytePos });
        ruleStart = undefined;
      }
      bytePos += chBytes;
      continue;
    }
    if (ruleStart === undefined) {
      ruleStart = i;
      ruleStartByte = bytePos;
    }
    bytePos += chBytes;
    ruleEndByte = bytePos;
  }
  if (ruleStart !== undefined) {
    rules.push({ name: chars.slice(ruleStart, ruleEnd).join(""), byteStart: ruleStartByte, byteEnd: ruleEndByte });
  }
  return rules;
}

function checkDisableDirectiveSpan(
  filename: string,
  bytes: Buffer,
  span: Span,
  unmatchedEnableSpans: ReadonlySet<string>,
): string | undefined {
  if (filename === "tests/async-context-runtime/escaped-callsite.mjs" && bytes.toString("utf8") === escapedCallsiteExactText) {
    return undefined;
  }
  const raw = bytes.subarray(span.offset, span.offset + span.length).toString("utf8");
  const { body, bodyByteStart } = stripCommentPrefix(raw);
  const matched = matchOxlintDirectiveRest(body);
  if (!matched) {
    return `${filename}: disallowed inline lint suppression (${body.split(/\r?\n/)[0]!.trim()})`;
  }
  const parsed = parseDirectiveRuleNames(matched.rest, span.offset + bodyByteStart + matched.restByteOffset);
  const rules = matched.isEnable
    ? parsed.filter(rule => !unmatchedEnableSpans.has(`${rule.byteStart}:${rule.byteEnd}`))
    : parsed;
  const hasProtected = rules.length === 0 || rules.some(rule => protectedInlineRulePattern.test(rule.name));
  if (hasProtected) {
    return `${filename}: disallowed inline lint suppression (${body.split(/\r?\n/)[0]!.trim()})`;
  }
  return undefined;
}

function collectDirectiveFailures(diagnostics: readonly Diagnostic[]): string[] {
  const bytesCache = new Map<string, Buffer>();
  const unmatchedByFile = new Map<string, Set<string>>();
  for (const diagnostic of diagnostics) {
    if (!unusedEnableDirectiveMessagePattern.test(diagnostic.message)) continue;
    const span = diagnostic.labels?.[0]?.span;
    if (!span || span.offset < 0 || span.length <= 0) continue;
    let spans = unmatchedByFile.get(diagnostic.filename);
    if (!spans) {
      spans = new Set<string>();
      unmatchedByFile.set(diagnostic.filename, spans);
    }
    spans.add(`${span.offset}:${span.offset + span.length}`);
  }
  const emptySpans = new Set<string>();
  const failures: string[] = [];
  for (const diagnostic of diagnostics) {
    if (!unusedDisableDirectiveMessagePattern.test(diagnostic.message)) continue;
    const span = diagnostic.labels?.[0]?.span;
    if (!span || span.offset < 0 || span.length <= 0) {
      failures.push(`${diagnostic.filename}: disallowed inline lint suppression`);
      continue;
    }
    let bytes = bytesCache.get(diagnostic.filename);
    if (!bytes) {
      bytes = readFileSync(resolve(root, diagnostic.filename));
      bytesCache.set(diagnostic.filename, bytes);
    }
    const err = checkDisableDirectiveSpan(
      diagnostic.filename,
      bytes,
      span,
      unmatchedByFile.get(diagnostic.filename) ?? emptySpans,
    );
    if (err) failures.push(err);
  }
  return failures;
}

function verifyNoDisallowedInlineDirectives(oxlint: string, files: readonly string[]): void {
  const candidates = files.filter(filename => readFileSync(resolve(root, filename), "utf8").includes("disable"));
  if (candidates.length === 0) return;
  const scratch = mkdtempSync(join(tmpdir(), "bun-wasm-oxlint-directives-"));
  try {
    const emptyConfig = join(scratch, "empty.json");
    writeFileSync(emptyConfig, '{"categories":{"correctness":"off"},"rules":{}}\n');
    const args = [
      "--config", emptyConfig, "--disable-nested-config", "--no-ignore", "-A", "all",
      "--report-unused-disable-directives-severity=error", "--format", "json", "--",
    ].concat(candidates);
    const result = spawnSync(oxlint, args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    if (result.error) throw result.error;
    if (!result.stdout.trim()) {
      if (result.status !== 0) {
        process.stderr.write(result.stderr);
        process.exit(result.status ?? 1);
      }
      return;
    }
    const parsed = JSON.parse(result.stdout) as { diagnostics?: Diagnostic[]; number_of_files?: number };
    if (!Array.isArray(parsed.diagnostics)) throw new Error("Unexpected oxlint directive JSON output");
    if (parsed.number_of_files !== candidates.length) {
      throw new Error(
        `oxlint skipped lintable file(s) during directive check (expected ${candidates.length}, linted ${String(parsed.number_of_files)})`,
      );
    }
    const failures = collectDirectiveFailures(parsed.diagnostics);
    if (failures.length > 0) throw new Error(failures.join("\n"));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function runOxlint(): { diagnostics: Diagnostic[]; files: string[] } {
  verifyNoRootExtraOxlintFiles();
  verifyNoNestedConfigs(oxlintConfigNames, "oxlint config");
  verifyOxlintConfig();
  const files = collectLintableFiles(loadOxlintIgnoreMatchers());
  const oxlint = resolve(root, "node_modules/.bin/oxlint");
  verifyNoDisallowedInlineDirectives(oxlint, files);
  const args = [
    "--config", resolve(root, ".oxlintrc.json"), "--disable-nested-config", "--no-ignore", "--type-aware",
    "--deny-warnings", "--format", "json", "--",
  ].concat(files);
  const result = spawnSync(oxlint, args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (!result.stdout.trim()) {
    if (result.status !== 0) {
      process.stderr.write(result.stderr);
      process.exit(result.status ?? 1);
    }
    return { diagnostics: [], files };
  }
  const parsed = JSON.parse(result.stdout) as { diagnostics?: Diagnostic[]; number_of_files?: number };
  if (!Array.isArray(parsed.diagnostics)) throw new Error("Unexpected oxlint JSON output");
  if (parsed.number_of_files !== files.length) {
    throw new Error(
      `oxlint skipped lintable file(s) (expected ${files.length}, linted ${String(parsed.number_of_files)})`,
    );
  }
  return { diagnostics: parsed.diagnostics, files };
}

// Playwright's waitForFunction does not await its predicate. An async predicate returns a
// Promise, which is truthy, so the wait ends after one evaluation whatever the Promise resolves
// to. A predicate that must await polls from Node instead, with pollPage in web/tests/page-poll.ts.
const WAIT_PROGRAM_OPTIONS: ts.CompilerOptions = {
  target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
  lib: ["lib.esnext.d.ts", "lib.dom.d.ts"], types: [], allowJs: true, allowImportingTsExtensions: true,
  jsx: ts.JsxEmit.Preserve, noEmit: true, skipLibCheck: true, strictBindCallApply: true,
};

function asyncWaitPredicateFailures(files: readonly string[]): string[] {
  const candidates = files.filter(file => readFileSync(file, "utf8").includes("waitForFunction"));
  if (candidates.length === 0) return [];
  const program = ts.createProgram(candidates, WAIT_PROGRAM_OPTIONS);
  const checker = program.getTypeChecker();
  return candidates.flatMap(file => {
    const sourceFile = program.getSourceFile(file);
    return sourceFile ? asyncWaitPredicates(sourceFile, checker) : [];
  });
}

/** The waitForFunction calls in `sourceFile` whose predicate can return a Promise. */
function asyncWaitPredicates(sourceFile: ts.SourceFile, checker: ts.TypeChecker): string[] {
  const failures: string[] = [];
  const visit = (node: ts.Node): void => {
    const predicate = waitPredicate(node, checker);
    if (predicate && returnsPromise(predicate, checker)) {
      const { line, character } = sourceFile.getLineAndCharacterOfPosition(predicate.getStart(sourceFile));
      failures.push(`${relative(process.cwd(), resolve(sourceFile.fileName))}:${line + 1}:${character + 1}: waitForFunction does not await an async predicate; poll with pollPage from web/tests/page-poll.ts`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return failures;
}

const PLAYWRIGHT_TYPES = /[\\/]playwright-core[\\/]types[\\/]types\.d\.ts$/;

/**
 * The predicate of a call that resolves to Playwright's waitForFunction, by the callee's type, so
 * an alias, a bound or destructured method, bracket access, `.call` and `.apply` all count.
 */
function waitPredicate(node: ts.Node, checker: ts.TypeChecker): ts.Expression | undefined {
  if (!ts.isCallExpression(node)) return undefined;
  const callee = withoutWrappers(node.expression);
  const forwarded = forwardedCall(node, callee, checker);
  if (forwarded) return forwarded.target && isPlaywrightWait(forwarded.target, checker) ? forwarded.predicate : undefined;
  if (!isPlaywrightWait(callee, checker) && !isUntypedWait(callee, checker)) return undefined;
  const predicate = node.arguments[0];
  return predicate && withoutWrappers(predicate);
}

type Forwarded = { target?: ts.Expression; predicate?: ts.Expression };

/** For `f.call(self, a)` and `f.apply(self, [a])` on a function `f`: `f` and `a`. */
function forwardedCall(node: ts.CallExpression, callee: ts.Expression, checker: ts.TypeChecker): Forwarded | undefined {
  const method = calledMember(callee);
  if (!method || (method.name !== "call" && method.name !== "apply")) return undefined;
  const declaration = checker.getResolvedSignature(node)?.declaration;
  const owner = declaration?.parent;
  if (!owner || !ts.isInterfaceDeclaration(owner) || !/^(CallableFunction|Function)$/.test(owner.name.text)) return undefined;
  const target = withoutWrappers(method.object);
  if (method.name === "call") return { target, predicate: node.arguments[1] && withoutWrappers(node.arguments[1]) };
  const list = node.arguments[1] && withoutWrappers(node.arguments[1]);
  const first = list && ts.isArrayLiteralExpression(list) ? list.elements[0] : undefined;
  return { target, predicate: first && withoutWrappers(first) };
}

/** The object and member name of `a.b` or `a["b"]`. */
function calledMember(callee: ts.Expression): { object: ts.Expression; name: string } | undefined {
  if (ts.isPropertyAccessExpression(callee)) return { object: callee.expression, name: callee.name.text };
  if (ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression)) {
    return { object: callee.expression, name: callee.argumentExpression.text };
  }
  return undefined;
}

/**
 * `page.waitForFunction` on an untyped receiver, as in plain JavaScript files: the checker cannot
 * resolve it, so the name decides.
 */
function isUntypedWait(callee: ts.Expression, checker: ts.TypeChecker): boolean {
  const member = calledMember(callee);
  if (member?.name !== "waitForFunction") return false;
  return (checker.getTypeAtLocation(member.object).flags & ts.TypeFlags.Any) !== 0;
}

/** Whether calling `callee` runs a waitForFunction that Playwright's type declarations declare. */
function isPlaywrightWait(callee: ts.Expression, checker: ts.TypeChecker): boolean {
  return checker.getTypeAtLocation(callee).getCallSignatures().some(signature => {
    const declaration = signature.getDeclaration() as ts.SignatureDeclaration | undefined;
    if (!declaration?.name || !ts.isIdentifier(declaration.name) || declaration.name.text !== "waitForFunction") return false;
    return PLAYWRIGHT_TYPES.test(declaration.getSourceFile().fileName);
  });
}

/** `node` without the parentheses and type assertions around it. */
function withoutWrappers(node: ts.Expression): ts.Expression {
  let inner = node;
  while (ts.isParenthesizedExpression(inner) || ts.isAsExpression(inner) || ts.isSatisfiesExpression(inner)) inner = inner.expression;
  return inner;
}

/**
 * Whether the predicate can return a Promise: source text that starts with `async`, or a function
 * whose bound declaration, wherever it is, has a call signature returning a thenable.
 */
function returnsPromise(predicate: ts.Expression, checker: ts.TypeChecker): boolean {
  if (ts.isStringLiteralLike(predicate)) return /^\s*async\b/.test(predicate.text);
  if (ts.isTemplateExpression(predicate)) return /^\s*async\b/.test(predicate.head.text);
  const signatures = checker.getTypeAtLocation(predicate).getCallSignatures();
  return signatures.some(signature => isThenable(checker.getReturnTypeOfSignature(signature), checker));
}

function isThenable(type: ts.Type, checker: ts.TypeChecker): boolean {
  const members = type.isUnion() ? type.types : [type];
  return members.some(member => checker.getPropertyOfType(member, "then") !== undefined);
}

function parseFileFingerprints(filename: string, hashes: unknown, label: string): string[] {
  if (!Array.isArray(hashes) || hashes.length === 0) {
    throw new Error(`${label}.files[${filename}] must be a nonempty array`);
  }
  for (const hash of hashes) {
    if (typeof hash !== "string" || !fingerprintPattern.test(hash)) {
      throw new Error(`${label}.files[${filename}] has malformed fingerprint: ${String(hash)}`);
    }
  }
  return hashes.slice();
}

function parseBaseline(value: unknown, label = "nested-ternary baseline"): NestedTernaryBaseline {
  if (!isObject(value)) throw new Error(`${label} must be an object`);
  if (typeof value.reason !== "string" || value.reason.length === 0 || value.reason !== value.reason.trim()) {
    throw new Error(`${label}.reason must be a trimmed, nonempty string`);
  }
  if (/[\r\n\u2028\u2029]/.test(value.reason)) throw new Error(`${label}.reason must be single-line`);
  if (!isObject(value.files)) throw new Error(`${label}.files must be an object`);
  const files: Record<string, string[]> = {};
  for (const [filename, hashes] of Object.entries(value.files)) {
    files[filename] = parseFileFingerprints(filename, hashes, label);
  }
  return { reason: value.reason, files };
}

function loadBaseline(): NestedTernaryBaseline {
  return parseBaseline(JSON.parse(readFileSync(baselinePath, "utf8")));
}

function countMap(values: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return counts;
}

function compareFileAllowances(
  filename: string,
  hashes: readonly string[],
  baseHashes: readonly string[] | undefined,
): void {
  if (!baseHashes) {
    throw new Error(`nested-ternary baseline adds allowance for file ${filename}`);
  }
  const baseCounts = countMap(baseHashes);
  for (const [hash, count] of countMap(hashes).entries()) {
    const baseCount = baseCounts.get(hash);
    if (baseCount === undefined) {
      throw new Error(`nested-ternary baseline adds allowance ${filename}:${hash}`);
    }
    if (count > baseCount) {
      throw new Error(`nested-ternary baseline increases allowance ${filename}:${hash}: ${baseCount} -> ${count}`);
    }
  }
}

function compareAllowances(
  current: Readonly<Record<string, readonly string[]>>,
  base: Readonly<Record<string, readonly string[]>>,
): void {
  for (const [filename, hashes] of Object.entries(current)) {
    compareFileAllowances(filename, hashes, base[filename]);
  }
}

function readCommittedBaselineFile(ref: string, relativePath: string): string | undefined {
  try {
    return execFileSync("git", ["show", `${ref}:${relativePath}`], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return undefined;
  }
}

export function loadComparisonFile(relativePath: string, explicitEnvKey: string): string | undefined {
  const explicitRef = process.env[explicitEnvKey];
  const env = explicitRef === undefined ? process.env : { ...process.env, JSCPD_BASE_REF: explicitRef };
  const baseRef = resolveBaseRef(root, env);
  const baseSource = readCommittedBaselineFile(baseRef, relativePath);
  if (baseSource !== undefined) return baseSource;
  if (explicitRef !== undefined) {
    throw new Error(`Unable to read ${relativePath} from comparison commit ${baseRef}`);
  }
  return readCommittedBaselineFile("HEAD", relativePath);
}

function verifyBaselineMonotonic(current: NestedTernaryBaseline): void {
  const baseSource = loadComparisonFile(baselineFilename, "LINT_BASE_REF");
  if (baseSource === undefined) return;
  const base = parseBaseline(JSON.parse(baseSource), "comparison nested-ternary baseline");
  compareAllowances(current.files, base.files);
}

function writeBaseline(diagnostics: readonly Diagnostic[]): void {
  const fileCache = new Map<string, CachedFile>();
  const grouped = new Map<string, string[]>();
  for (const diagnostic of diagnostics) {
    if (diagnostic.code !== nestedTernaryCode) {
      console.error(formatDiagnostic(diagnostic));
      process.exit(1);
    }
    const hash = spanHash(fileCache, diagnostic.filename, diagnostic.labels?.[0]?.span);
    const list = grouped.get(diagnostic.filename) ?? [];
    list.push(hash);
    grouped.set(diagnostic.filename, list);
  }
  const files: Record<string, string[]> = {};
  for (const name of Array.from(grouped.keys()).toSorted()) {
    files[name] = grouped.get(name)!.toSorted();
  }
  const baseline: NestedTernaryBaseline = {
    reason: "Pre-existing Oxlint no-nested-ternary diagnostics grandfathered when enabling no-nested-ternary (tracked for removal under B9). Each hash binds one diagnostic span to its enclosing declaration path and exact span bytes, and CI rejects any baseline growth or stale entries.",
    files,
  };
  writeFileSync(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`);
  console.log(`Wrote ${diagnostics.length} nested-ternary hashes across ${Object.keys(files).length} files`);
}

function collectStaleBaselineFailures(remaining: ReadonlyMap<string, ReadonlyMap<string, number>>): string[] {
  const stale: string[] = [];
  for (const [file, counts] of remaining.entries()) {
    for (const [hash, left] of counts.entries()) {
      if (left > 0) {
        stale.push(`stale nested-ternary baseline entry ${file}:${hash} (${left} unused); run bun scripts/quality-lint.ts --write-baseline`);
      }
    }
  }
  return stale;
}

function checkDiagnostics(diagnostics: readonly Diagnostic[], failures: string[]): void {
  const baseline = loadBaseline();
  verifyBaselineMonotonic(baseline);
  const fileCache = new Map<string, CachedFile>();
  const remaining = new Map<string, Map<string, number>>();
  for (const [file, hashes] of Object.entries(baseline.files)) {
    remaining.set(file, countMap(hashes));
  }
  for (const diagnostic of diagnostics) {
    if (diagnostic.code !== nestedTernaryCode) {
      failures.push(formatDiagnostic(diagnostic));
      continue;
    }
    const hash = spanHash(fileCache, diagnostic.filename, diagnostic.labels?.[0]?.span);
    const allowed = remaining.get(diagnostic.filename);
    const left = allowed?.get(hash) ?? 0;
    if (left > 0) {
      allowed!.set(hash, left - 1);
      continue;
    }
    failures.push(`${formatDiagnostic(diagnostic)} [new nested ternary, span ${hash}]`);
  }
  const allFailures = failures.concat(collectStaleBaselineFailures(remaining));
  if (allFailures.length === 0) return;
  for (const line of allFailures) console.error(line);
  process.exit(1);
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    const { diagnostics, files } = runOxlint();
    if (args.length === 1 && args[0] === "--write-baseline") {
      writeBaseline(diagnostics);
    } else if (args.length === 0) {
      checkDiagnostics(diagnostics, asyncWaitPredicateFailures(files));
    } else {
      throw new Error("Usage: quality-lint [--write-baseline]");
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
