// A module parsed with the least stack left: retry require() one level further
// up after each RangeError. QuickJS's lookahead used to swallow the overflow,
// then report a SyntaxError from the abandoned parse.
import { writeFileSync } from "node:fs";
import { join } from "node:path";

// Each attempt loads a fresh module, so no failed load is cached.
let attempt = 0;
let value: number | undefined;
function load() {
  const path = join(process.cwd(), `stack-parse-${attempt++}.ts`);
  writeFileSync(path, "interface P { x: number }\nconst p: P = { x: 1 };\nexport const value: number = p.x + 1;\n");
  return require(path).value as number;
}
function retry(depth: number) {
  try { retry(depth + 1); } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    if (value === undefined) value = load();
  }
}
retry(0);
console.log("require near the limit loaded", value);

// Bun's transpiler throws or finishes; it must not run out of host stack.
const nested = "[".repeat(200000) + "]".repeat(200000);
try {
  new Bun.Transpiler({ loader: "js" }).transformSync(`export const x = ${nested};`);
} catch {}
console.log("deep transpile settled");
