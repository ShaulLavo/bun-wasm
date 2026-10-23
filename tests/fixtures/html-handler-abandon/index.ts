import { strict as assert } from "node:assert";

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 1));
async function collect() { await tick(); Bun.gc(true); await tick(); }

async function abandon() {
  const handler = { async element() { await new Promise(() => {}); } };
  const held = new WeakRef(handler);
  const body = new HTMLRewriter().on("p", handler).transform(new Response("<p>x</p>")).text();
  return { held, outcome: body.then(() => "resolved", error => String(error)) };
}

const cases = await Promise.all(Array.from({ length: 8 }, () => abandon()));
const results: string[] = [];
for (const item of cases) void item.outcome.then(result => results.push(result));
for (let attempt = 0; attempt < 80 && results.length < cases.length; attempt++) await collect();
assert.equal(results.length, cases.length, "unreachable handler promises must abandon every body");
assert.equal(results.every(result => result.includes("will never settle")), true);
for (let attempt = 0; attempt < 8; attempt++) await collect();
assert.equal(cases.every(item => item.held.deref() === undefined), true, "abandoned handlers must be released");
console.log("abandoned promises reject and release handlers");

let finish: (() => void) | undefined;
const reachable = new Promise<void>(resolve => { finish = resolve; });
let completed = false;
const delayed = new HTMLRewriter().on("p", { element() { return reachable; } }).transform(new Response("<p>x</p>")).text();
void delayed.then(() => { completed = true; });
for (let attempt = 0; attempt < 4; attempt++) await collect();
assert.equal(completed, false, "a reachable resolver must keep its promise alive");
finish!();
assert.equal(await delayed, "<p>x</p>");
console.log("reachable handler promises settle normally");

const thenable = new HTMLRewriter().on("p", { element() {
  return { then(resolve: () => void) { setTimeout(resolve, 10); } };
} }).transform(new Response("<p>thenable</p>"));
assert.equal(await thenable.text(), "<p>thenable</p>");
console.log("thenable resolvers keep assimilation alive");
