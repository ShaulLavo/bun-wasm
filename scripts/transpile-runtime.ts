import { readFileSync, writeFileSync } from "node:fs";
const [source, destination, ...options] = process.argv.slice(2);
if (!source || !destination) throw new Error("Usage: node scripts/transpile-runtime.ts <source.ts> <output.js> [--minify-whitespace]");

const input = readFileSync(source, "utf8");
if (!options.includes("--minify-whitespace")) {
  const { stripTypeScriptTypes } = await import("node:module");
  writeFileSync(destination, stripTypeScriptTypes(input, { mode: "strip" }));
} else {
  if (typeof Bun === "undefined") throw new Error("--minify-whitespace requires Bun");
  const prefix = "globalThis.factory=";
  const output = new Bun.Transpiler({ loader: "ts", minifyWhitespace: true })
    .transformSync(`globalThis.factory = ${input}`);
  if (!output.startsWith(prefix) || !output.endsWith(";")) throw new Error("Unexpected compact runtime output");
  const factory = output.slice(prefix.length, -1);
  const openingBrace = factory.indexOf("{");
  const inputOpeningBrace = input.indexOf("{");
  if (openingBrace < 0 || inputOpeningBrace < 0) throw new Error("Unexpected compact runtime factory");
  const strictDirective = (body: string) => body.match(/^(["'])use strict\1;/)?.[0];
  const directive = strictDirective(input.slice(inputOpeningBrace + 1).trimStart());
  const body = factory.slice(openingBrace + 1).trimStart();
  const emitted = directive && !strictDirective(body)
    ? `${factory.slice(0, openingBrace + 1)}${directive}${factory.slice(openingBrace + 1)}`
    : factory;
  writeFileSync(destination, `(${emitted})\n`);
}
