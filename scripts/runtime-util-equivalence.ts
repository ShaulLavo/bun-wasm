import { createHash } from "node:crypto";
import ts from "typescript-api";
import { withoutPrimordials } from "./runtime-syntax.ts";

function parseRuntime(text: string): ts.SourceFile {
  return ts.createSourceFile("util.js", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
}

function syntax(source: ts.SourceFile): string {
  function visit(node: ts.Node): unknown {
    if (ts.isParenthesizedExpression(node)) return visit(node.expression);
    const children = node.getChildren(source);
    return children.length ? [node.kind, children.map(visit)] : [node.kind, node.getText(source)];
  }
  return JSON.stringify(visit(source));
}

export function astHash(text: string): string {
  return createHash("sha256").update(syntax(parseRuntime(text))).digest("hex");
}

function declarations(source: ts.SourceFile, name: string, scope: ts.Node = source): ts.VariableDeclaration {
  const found: ts.VariableDeclaration[] = [];
  function visit(node: ts.Node): void {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === name) found.push(node);
    ts.forEachChild(node, visit);
  }
  visit(scope);
  if (found.length !== 1 || !found[0]) throw new Error(`Expected exactly one ${name}`);
  return found[0];
}

function statement(node: ts.VariableDeclaration): ts.VariableStatement {
  const list = node.parent;
  if (!ts.isVariableDeclarationList(list) || list.declarations.length !== 1 || !(list.flags & ts.NodeFlags.Const)) throw new Error("Expected single const destination");
  if (!ts.isVariableStatement(list.parent)) throw new Error("Expected destination statement");
  return list.parent;
}

function identifier(node: ts.Node | undefined, name: string): void {
  if (!node || !ts.isIdentifier(node) || node.text !== name) throw new Error(`Expected ${name} identifier`);
}

function concatReceiver(node: ts.Node | undefined): ts.Identifier {
  if (!node || !ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) throw new Error("Expected concat call");
  if (node.expression.name.text !== "concat" || !ts.isIdentifier(node.expression.expression)) throw new Error("Expected destination.concat");
  return node.expression.expression;
}

function constructorReceiver(node: ts.NewExpression): ts.Identifier {
  const outer = node.arguments?.[0];
  if (node.arguments?.length !== 1 || !outer || !ts.isCallExpression(outer) || !ts.isPropertyAccessExpression(outer.expression)) throw new Error("Expected constructor concat chain");
  if (outer.expression.name.text !== "concat") throw new Error("Expected second concat");
  return concatReceiver(outer.expression.expression);
}

interface Edit { start: number; end: number; text: string }

function omitBunComparisonChanges(text: string): string {
  const source = parseRuntime(text);
  const functions = new Set(["bunCompareArrays", "arraySymbols", "bunArraySymbols", "arrayBuffersEqual", "isDetachedBuffer", "bunCompareSpecial", "arrayIndex", "bunCompareWebObjects", "equalSearchParams", "headerCount", "equalHeaders", "isUrl", "isSearchParams", "isHeaders", "webKind"]);
  const constants = new Set(["emptyArrayIndex", "urlHref", "searchParamsSize"]);
  const matches: ts.Node[] = [];
  function approved(node: ts.Node): boolean {
    if (ts.isFunctionDeclaration(node)) return functions.has(node.name?.text ?? "");
    if (!ts.isVariableStatement(node) || node.declarationList.declarations.length !== 1) return false;
    return constants.has(node.declarationList.declarations[0]!.name.getText(source));
  }
  function visit(node: ts.Node): void {
    if (approved(node)) { matches.push(node); return; }
    ts.forEachChild(node, visit);
  }
  visit(source);
  matches.sort((left, right) => right.getStart(source) - left.getStart(source));
  for (const node of matches) text = text.slice(0, node.getStart(source)) + text.slice(node.end);
  return text;
}

function restoreAdditions(text: string): string {
  const source = parseRuntime(text);
  const names = new Set(["parseEnv", "expectEquals", "expectSettle", "expectEvery", "expectSome", "expectEq", "expectMemo", "expectArrays", "expectArraySymbols", "expectSets", "expectMapEntry", "expectMaps", "expectErrors", "expectObjects", "expectProperties", "expectExtraProperties"]);
  const exports = new Set(["parseEnv", "expectEquals"]);
  const matches: ts.Node[] = [];
  function visit(node: ts.Node): void {
    if (ts.isFunctionDeclaration(node) && names.has(node.name?.text ?? "")) matches.push(node);
    if (ts.isShorthandPropertyAssignment(node) && exports.has(node.name.text)) matches.push(node);
    ts.forEachChild(node, visit);
  }
  visit(source);
  const declarations = matches.filter(ts.isFunctionDeclaration);
  const declared = new Set(declarations.map(node => node.name?.text));
  if (matches.length !== names.size + exports.size || declared.size !== names.size) throw new Error("Expected exactly the approved parseEnv and private equality declarations and exports");
  for (const node of matches.toSorted((left, right) => right.getStart(source) - left.getStart(source))) {
    const end = ts.isShorthandPropertyAssignment(node) && text[node.end] === "," ? node.end + 1 : node.end;
    text = text.slice(0, node.getStart(source)) + text.slice(end);
  }
  return text;
}

// Restore the Node migration after excluding separately tested Bun additions.
export function restoreDestinations(text: string): string {
  text = restoreAdditions(withoutPrimordials(text));
  text = omitBunComparisonChanges(text);
  const source = parseRuntime(text);
  const capture = declarations(source, "ConstructorSet");
  const array = declarations(source, "constructors");
  const set = declarations(source, "wellKnownConstructors");
  const captureStatement = statement(capture);
  const arrayStatement = statement(array);
  const setStatement = statement(set);
  identifier(capture.initializer, "Set");
  if (!array.initializer || !ts.isArrayLiteralExpression(array.initializer)) throw new Error("Expected literal constructor destination");
  if (captureStatement.end > arrayStatement.getStart(source) || arrayStatement.end > setStatement.getStart(source)) throw new Error("Destination statements are out of order");
  if (!/^\s*$/.test(text.slice(captureStatement.end, arrayStatement.getStart(source))) || !/^\s*$/.test(text.slice(arrayStatement.end, setStatement.getStart(source)))) throw new Error("Set must be captured before the constructor array, immediately before construction");
  if (captureStatement.parent !== setStatement.parent || arrayStatement.parent !== setStatement.parent) throw new Error("Constructor statements must share scope");
  const construct = set.initializer;
  if (!construct || !ts.isNewExpression(construct)) throw new Error("Expected constructor expression");
  identifier(construct.expression, "ConstructorSet");
  const receiver = constructorReceiver(construct);
  identifier(receiver, "constructors");
  const functions: ts.FunctionDeclaration[] = [];
  function findKeys(node: ts.Node): void {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "ownEnumerableKeys") functions.push(node);
    ts.forEachChild(node, findKeys);
  }
  findKeys(source);
  if (functions.length !== 1 || !functions[0]) throw new Error("Expected ownEnumerableKeys");
  const keys = declarations(source, "keys", functions[0]);
  const keysStatement = statement(keys);
  const body = keysStatement.parent;
  if (!ts.isBlock(body) || !ts.isFunctionDeclaration(body.parent) || body.parent.name?.text !== "ownEnumerableKeys" || body.statements.length !== 2 || body.statements[0] !== keysStatement) throw new Error("Expected local keys destination and return only");
  const returned = body.statements[1];
  if (!returned || !ts.isReturnStatement(returned) || !keys.initializer) throw new Error("Expected keys return");
  const keyReceiver = concatReceiver(returned.expression);
  identifier(keyReceiver, "keys");
  const edits: Edit[] = [
    { start: captureStatement.getStart(source), end: captureStatement.end, text: "" },
    { start: arrayStatement.getStart(source), end: arrayStatement.end, text: "" },
    { start: construct.expression.getStart(source), end: construct.expression.end, text: "Set" },
    { start: receiver.getStart(source), end: receiver.end, text: `(${array.initializer.getText(source)})` },
    { start: keysStatement.getStart(source), end: keysStatement.end, text: "" },
    { start: keyReceiver.getStart(source), end: keyReceiver.end, text: `(${keys.initializer.getText(source)})` },
  ];
  edits.sort((a, b) => b.start - a.start);
  let restored = text;
  for (const edit of edits) restored = restored.slice(0, edit.start) + edit.text + restored.slice(edit.end);
  return restored;
}

export function constructorCode(text: string, extracted: boolean): string {
  const source = parseRuntime(text);
  const set = statement(declarations(source, "wellKnownConstructors"));
  const start = extracted ? statement(declarations(source, "ConstructorSet")).getStart(source) : set.getStart(source);
  return text.slice(start, set.end) + "\nwellKnownConstructors;";
}

export function keysCode(text: string): string {
  const source = parseRuntime(text);
  const found: string[] = [];
  function visit(node: ts.Node): void {
    if (ts.isFunctionDeclaration(node) && ["ownEnumerableKeys", "enumerableSymbols"].includes(node.name?.text ?? "")) found.push(node.getText(source));
    ts.forEachChild(node, visit);
  }
  visit(source);
  if (found.length !== 2) throw new Error("Expected both original key helpers");
  return statement(declarations(source, "isEnumerable")).getText(source) + "\n" + found.join("\n") + "\nownEnumerableKeys(obj);";
}
