import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const directory = resolve(import.meta.dir, "../crates/bunwasm-runtime/src/adapters");
const source = readFileSync(`${directory}/nitro_repeated_work.ts`, "utf8");
const start = source.indexOf("export function createNitroWorkScope");
if (start < 0) throw new Error("Missing Nitro work scope factory");
const transpiler = new Bun.Transpiler({ loader: "ts", minifyWhitespace: true });
const output = transpiler.transformSync(`globalThis.factory = ${source.slice(start).replace("export function", "function")}`);
const prefix = "globalThis.factory=";
if (!output.startsWith(prefix) || !output.endsWith(";")) throw new Error("Unexpected Nitro factory output");
const generated = output.slice(prefix.length, -1) + "\n";
const target = `${directory}/nitro_repeated_work.inc`;
if (process.argv.includes("--check")) {
  if (readFileSync(target, "utf8") !== generated) throw new Error("Run bun scripts/generate-nitro-repeated-work.ts");
} else {
  writeFileSync(target, generated);
}
