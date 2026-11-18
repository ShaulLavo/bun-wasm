async function rejected(name) {
  try { await import(name); } catch (error) { return error; }
  throw new Error("expected rejection");
}
function required(name) {
  try { require(name); } catch (error) { return error; }
  throw new Error("expected require rejection");
}
async function requireFirst(label, name) {
  const first = required(name);
  console.log(label, first === required(name), first === await rejected(name), first.constructor.name);
}
async function main() {
  globalThis.runs = {};
  await requireFirst("ordinary", "./ordinary.mjs");
  const imported = await rejected("./import-first.mjs");
  console.log("import first", imported === await rejected("./import-first.mjs"), imported === required("./import-first.mjs"));
  await requireFirst("user range", "./user-range.mjs");
  await requireFirst("body overflow", "./overflow.mjs");
  const overflow = await rejected("./import-overflow.mjs");
  console.log("import overflow", overflow === required("./import-overflow.mjs"), overflow.constructor.name);
  try { (function recurse() { recurse(); })(); } catch (error) { globalThis.saved = error; }
  await requireFirst("rethrow", "./rethrow.mjs");
  console.log("saved", required("./rethrow.mjs") === globalThis.saved);
  const cycle = required("./cyc-a.mjs");
  console.log("cycle", cycle === required("./cyc-a.mjs"), cycle === await rejected("./cyc-b.mjs"));
  const dependency = await rejected("./dep-fail.mjs");
  console.log("inherited", dependency === required("./parent.mjs"));
  require("node:fs").writeFileSync("parent.mjs", "export const rewritten = true;");
  console.log("rewrite cached", dependency === required("./parent.mjs"));
  console.log("pending", required("./tla.mjs").constructor.name);
  await new Promise(resolve => setTimeout(resolve, 20));
  console.log("pending cached", (await rejected("./tla.mjs")) === globalThis.tlaError);
  const slow = rejected("./slow.mjs");
  console.log("import pending", required("./uses-slow.mjs").constructor.name);
  console.log("import pending cached", (await slow) === await rejected("./uses-slow.mjs"));
  console.log("runs", JSON.stringify(globalThis.runs));
}
main();
