import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { extname, relative, resolve } from "node:path";
import ts from "typescript-api";
import { resolveBaseRef } from "./quality-duplicates";

type Span = { offset: number; length: number; line: number; column: number };
type Diagnostic = { code?: string; message: string; severity?: string; filename: string; labels?: { span?: Span }[] };
type CachedFile = {
  readonly bytes: Buffer;
  readonly sourceFile: ts.SourceFile;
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
  const cached = fileCache.get(filename);
  if (cached) return cached;
  const bytes = readFileSync(resolve(root, filename));
  const text = bytes.toString("utf8");
  const sourceFile = ts.createSourceFile(filename, text, ts.ScriptTarget.Latest, true, scriptKindFor(filename));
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
  const utf16Offset = bytes.subarray(0, span.offset).toString("utf8").length;
  const enclosing = enclosingDeclarationPath(sourceFile, utf16Offset);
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

const astLintableExtensions = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const oxlintExtensions = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte", ".astro"]);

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

function visitFunctionLikeChildren(
  node: ts.SignatureDeclaration,
  inConditional: boolean,
  visit: (child: ts.Node, childInConditional: boolean) => void,
): void {
  ts.forEachChild(node, child => {
    if ((child === node.name && ts.isComputedPropertyName(child)) || ts.isDecorator(child)) {
      visit(child, inConditional);
      return;
    }
    if (ts.isParameter(child)) {
      ts.forEachChild(child, paramChild => visit(paramChild, ts.isDecorator(paramChild) ? inConditional : false));
      return;
    }
    visit(child, false);
  });
}

type ScriptSlice = {
  readonly code: string;
  readonly byteOffset: number;
  readonly lineOffset: number;
  readonly scriptKind: ts.ScriptKind;
};

function lineOffsetAt(text: string, utf16Index: number): number {
  let lines = 0;
  for (let i = 0; i < utf16Index; i++) {
    if (text.charCodeAt(i) === 10) lines++;
  }
  return lines;
}

function componentScriptKindFromLang(filename: string, lang: string): ts.ScriptKind {
  const normalized = lang.toLowerCase();
  if (normalized === "tsx") return ts.ScriptKind.TSX;
  if (normalized === "jsx") return ts.ScriptKind.JSX;
  if (normalized === "ts" || (normalized === "" && extname(filename).toLowerCase() === ".astro")) {
    return ts.ScriptKind.TS;
  }
  return ts.ScriptKind.JS;
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isTagNameChar(code: number): boolean {
  return isAsciiLetter(code) || (code >= 48 && code <= 57) || code === 45 || code === 58 || code === 95;
}

function isHtmlSpace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 12 || code === 13;
}

function skipHtmlSpace(text: string, pos: number): number {
  let i = pos;
  while (i < text.length && isHtmlSpace(text.charCodeAt(i))) i++;
  return i;
}

function readAttrValue(text: string, pos: number): { value: string; next: number } {
  const quote = text.charCodeAt(pos);
  if (quote === 34 || quote === 39) {
    const end = text.indexOf(String.fromCharCode(quote), pos + 1);
    if (end === -1) return { value: text.slice(pos + 1), next: text.length };
    return { value: text.slice(pos + 1, end), next: end + 1 };
  }
  let end = pos;
  while (end < text.length && !isHtmlSpace(text.charCodeAt(end)) && text.charCodeAt(end) !== 62) end++;
  return { value: text.slice(pos, end), next: end };
}

function parseOpenTag(text: string, startAfterName: number): { end: number; selfClosing: boolean; lang: string } {
  let i = startAfterName;
  let lang = "";
  while (i < text.length) {
    i = skipHtmlSpace(text, i);
    if (i >= text.length) break;
    const ch = text.charCodeAt(i);
    if (ch === 62) return { end: i + 1, selfClosing: false, lang };
    if (ch === 47 && text.charCodeAt(i + 1) === 62) return { end: i + 2, selfClosing: true, lang };
    const nameStart = i;
    while (i < text.length && !isHtmlSpace(text.charCodeAt(i)) && text.charCodeAt(i) !== 61 && text.charCodeAt(i) !== 62 && text.charCodeAt(i) !== 47) {
      i++;
    }
    if (i === nameStart) {
      i++;
      continue;
    }
    const attrName = text.slice(nameStart, i).toLowerCase();
    i = skipHtmlSpace(text, i);
    if (text.charCodeAt(i) !== 61) continue;
    i = skipHtmlSpace(text, i + 1);
    const parsed = readAttrValue(text, i);
    if (attrName === "lang") lang = parsed.value;
    i = parsed.next;
  }
  return { end: text.length, selfClosing: true, lang };
}

function findRawEndTag(text: string, from: number, tagName: string): { contentEnd: number; afterTag: number } {
  const lower = text.toLowerCase();
  const needle = `</${tagName}`;
  let search = from;
  while (search < lower.length) {
    const idx = lower.indexOf(needle, search);
    if (idx === -1) return { contentEnd: text.length, afterTag: text.length };
    const afterName = idx + needle.length;
    const nextCode = afterName < lower.length ? lower.charCodeAt(afterName) : 62;
    if (nextCode === 62 || isHtmlSpace(nextCode)) {
      const closeGt = lower.indexOf(">", afterName);
      return { contentEnd: idx, afterTag: closeGt === -1 ? text.length : closeGt + 1 };
    }
    search = afterName;
  }
  return { contentEnd: text.length, afterTag: text.length };
}

const rawHtmlElements = new Set(["style", "textarea", "title"]);

function extractComponentScriptSlices(filename: string, text: string): ScriptSlice[] {
  const ext = extname(filename).toLowerCase();
  const slices: ScriptSlice[] = [];
  let i = 0;
  if (ext === ".astro") {
    const frontmatter = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---(?=[ \t]*(?:\r?\n|$))/.exec(text);
    if (frontmatter) {
      const code = frontmatter[1]!;
      const startIndex = frontmatter[0].indexOf(code);
      slices.push({
        code,
        byteOffset: Buffer.byteLength(text.slice(0, startIndex), "utf8"),
        lineOffset: lineOffsetAt(text, startIndex),
        scriptKind: ts.ScriptKind.TS,
      });
      i = frontmatter[0].length;
    }
  }
  let vueTemplateDepth = 0;
  while (i < text.length) {
    const lt = text.indexOf("<", i);
    if (lt === -1) break;
    if (text.startsWith("<!--", lt)) {
      const end = text.indexOf("-->", lt + 4);
      i = end === -1 ? text.length : end + 3;
      continue;
    }
    if (text.startsWith("<![CDATA[", lt)) {
      const end = text.indexOf("]]>", lt + 9);
      i = end === -1 ? text.length : end + 3;
      continue;
    }
    if (text.charCodeAt(lt + 1) === 47) {
      let nameEnd = lt + 2;
      while (nameEnd < text.length && isTagNameChar(text.charCodeAt(nameEnd))) nameEnd++;
      const closeName = text.slice(lt + 2, nameEnd).toLowerCase();
      if (ext === ".vue" && closeName === "template" && vueTemplateDepth > 0) vueTemplateDepth--;
      const gt = text.indexOf(">", nameEnd);
      i = gt === -1 ? text.length : gt + 1;
      continue;
    }
    if (!isAsciiLetter(text.charCodeAt(lt + 1))) {
      i = lt + 1;
      continue;
    }
    let nameEnd = lt + 1;
    while (nameEnd < text.length && isTagNameChar(text.charCodeAt(nameEnd))) nameEnd++;
    const tagName = text.slice(lt + 1, nameEnd).toLowerCase();
    const tag = parseOpenTag(text, nameEnd);
    i = tag.end;
    if (tag.selfClosing) continue;
    if (ext === ".vue" && tagName === "template") {
      vueTemplateDepth++;
      continue;
    }
    if (rawHtmlElements.has(tagName)) {
      i = findRawEndTag(text, i, tagName).afterTag;
      continue;
    }
    if (tagName === "script" && vueTemplateDepth === 0) {
      const end = findRawEndTag(text, i, "script");
      slices.push({
        code: text.slice(i, end.contentEnd),
        byteOffset: Buffer.byteLength(text.slice(0, i), "utf8"),
        lineOffset: lineOffsetAt(text, i),
        scriptKind: componentScriptKindFromLang(filename, tag.lang),
      });
      i = end.afterTag;
    }
  }
  return slices;
}

function collectAstNestedTernariesInSourceFile(
  filename: string,
  sourceFile: ts.SourceFile,
  byteOffset: number,
  lineOffset: number,
  out: Diagnostic[],
): void {
  const text = sourceFile.text;
  const visit = (node: ts.Node, inConditional: boolean): void => {
    if (ts.isConditionalExpression(node)) {
      if (inConditional) {
        const start = node.getStart(sourceFile);
        const end = node.getEnd();
        const pos = sourceFile.getLineAndCharacterOfPosition(start);
        const offset = byteOffset + Buffer.byteLength(text.slice(0, start), "utf8");
        const length = Buffer.byteLength(text.slice(start, end), "utf8");
        out.push({
          code: nestedTernaryCode,
          message: "Do not nest ternary expressions.",
          filename,
          labels: [{ span: { offset, length, line: lineOffset + pos.line + 1, column: pos.character + 1 } }],
        });
      }
      ts.forEachChild(node, child => visit(child, true));
      return;
    }
    if (ts.isFunctionLike(node)) {
      visitFunctionLikeChildren(node, inConditional, visit);
      return;
    }
    ts.forEachChild(node, child => visit(child, inConditional));
  };
  visit(sourceFile, false);
}

function collectAstNestedTernariesInFile(
  fileCache: Map<string, CachedFile>,
  filename: string,
  out: Diagnostic[],
): void {
  const raw = readFileSync(resolve(root, filename), "utf8");
  if (!raw.includes("?")) return;
  if (!astLintableExtensions.has(extname(filename).toLowerCase())) {
    for (const slice of extractComponentScriptSlices(filename, raw)) {
      if (!slice.code.includes("?")) continue;
      const sf = ts.createSourceFile(filename, slice.code, ts.ScriptTarget.Latest, true, slice.scriptKind);
      collectAstNestedTernariesInSourceFile(filename, sf, slice.byteOffset, slice.lineOffset, out);
    }
    return;
  }
  const { sourceFile } = loadCachedFile(fileCache, filename);
  collectAstNestedTernariesInSourceFile(filename, sourceFile, 0, 0, out);
}

function collectAllNestedTernaries(fileCache: Map<string, CachedFile>, files: readonly string[]): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  for (const filename of files) {
    collectAstNestedTernariesInFile(fileCache, filename, diagnostics);
  }
  return diagnostics;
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

function runOxlint(): Diagnostic[] {
  verifyNoRootExtraOxlintFiles();
  verifyNoNestedConfigs(oxlintConfigNames, "oxlint config");
  verifyOxlintConfig();
  const files = collectLintableFiles(loadOxlintIgnoreMatchers());
  const oxlint = resolve(root, "node_modules/.bin/oxlint");
  const args = ["--config", resolve(root, ".oxlintrc.json"), "--no-ignore", "--deny-warnings", "--format", "json", "--"]
    .concat(files);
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
    return collectAllNestedTernaries(new Map(), files);
  }
  const parsed = JSON.parse(result.stdout) as { diagnostics?: Diagnostic[] };
  if (!Array.isArray(parsed.diagnostics)) throw new Error("Unexpected oxlint JSON output");
  const astTernaries = collectAllNestedTernaries(new Map(), files);
  const astKeys = new Set(
    astTernaries.map(d => `${d.filename}:${d.labels?.[0]?.span?.offset ?? -1}`),
  );
  const keptOxlint = parsed.diagnostics.filter(diagnostic => {
    if (diagnostic.code !== nestedTernaryCode) return true;
    if (astLintableExtensions.has(extname(diagnostic.filename).toLowerCase())) return false;
    return !astKeys.has(`${diagnostic.filename}:${diagnostic.labels?.[0]?.span?.offset ?? -1}`);
  });
  return keptOxlint.concat(astTernaries);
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
  for (const name of Array.from(grouped.keys()).sort()) {
    files[name] = grouped.get(name)!.toSorted();
  }
  const baseline: NestedTernaryBaseline = {
    reason: "Pre-existing nested ternaries grandfathered when enabling no-nested-ternary (tracked for removal under B9). Each hash binds one diagnostic span to its AST enclosing declaration path and neighboring lines, and CI rejects any baseline growth against the comparison commit.",
    files,
  };
  writeFileSync(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`);
  console.log(`Wrote ${diagnostics.length} nested-ternary AST hashes across ${Object.keys(files).length} files`);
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

function checkDiagnostics(diagnostics: readonly Diagnostic[]): void {
  const baseline = loadBaseline();
  verifyBaselineMonotonic(baseline);
  const fileCache = new Map<string, CachedFile>();
  const failures: string[] = [];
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
    const diagnostics = runOxlint();
    if (args.length === 1 && args[0] === "--write-baseline") {
      writeBaseline(diagnostics);
    } else if (args.length === 0) {
      checkDiagnostics(diagnostics);
    } else {
      throw new Error("Usage: quality-lint [--write-baseline]");
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
