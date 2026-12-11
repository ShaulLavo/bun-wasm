import ts from "typescript-api";

export function runtimeSyntax(text: string): string {
  const source = ts.createSourceFile("runtime.js", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  function visit(node: ts.Node): unknown {
    if (ts.isParenthesizedExpression(node)) return visit(node.expression);
    const children = node.getChildren(source);
    return children.length ? [node.kind, children.map(visit)] : [node.kind, node.getText(source)];
  }
  return JSON.stringify(visit(source));
}

/** Drops a runtime module's captured-builtins line, so pins of older sources compare everything else. */
export function withoutPrimordials(text: string): string {
  return text.replace(/\n *const \{ Boolean \} = internal\.primordials;/, "");
}
