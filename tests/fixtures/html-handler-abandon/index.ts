// Bun's html-rewriter-leak.test.ts abandonment cases. A handler promise that is
// collected unsettled rejects the output and closes its native parser session.
import { strict as assert } from "node:assert";
import { htmlRewriterCount } from "bun:internal-for-testing";

const encoder = new TextEncoder();
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 1));
async function collect() { await tick(); Bun.gc(true); await tick(); }
const reason = (error: unknown) => error instanceof Error ? error.message : String(error);
const never = { async element() { await new Promise(() => {}); } };

async function settled(outcomes: Promise<string>[]) {
  const results = new Map<number, string>();
  outcomes.forEach((outcome, index) => void outcome.then(result => results.set(index, result)));
  for (let attempt = 0; attempt < 100 && results.size < outcomes.length; attempt++) await collect();
  assert.equal(results.size, outcomes.length, "every unreachable handler promise must be abandoned");
  assert.ok(Array.from(results.values()).every(result => result.includes("will never settle")), "abandonment reports the real reason");
}

async function released(baseline: number, held: WeakRef<object>[]) {
  // A rewrite closes after its rejection runs, so collect again before checking.
  const done = () => htmlRewriterCount() === baseline && held.every(item => item.deref() === undefined);
  for (let attempt = 0; attempt < 20 && !done(); attempt++) await collect();
  assert.equal(htmlRewriterCount(), baseline, "abandoned rewrites close their native sessions");
  assert.ok(held.every(item => item.deref() === undefined), "abandoned handlers are released");
}

function buffered() {
  const handler = { element: never.element };
  const body = new HTMLRewriter().on("p", handler).transform(new Response("<p>x</p>")).text();
  return { held: new WeakRef(handler), outcome: body.then(() => "resolved", reason) };
}

function streamed() {
  const handler = { element: never.element };
  const input = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(encoder.encode("<p>a</p><p>b</p>")); controller.close(); } });
  const body = new HTMLRewriter().on("p", handler).transform(new Response(input)).text();
  return { held: new WeakRef(handler), outcome: body.then(() => "resolved", reason) };
}

const baseline = htmlRewriterCount();
const cases = Array.from({ length: 8 }, buffered);
assert.equal(htmlRewriterCount(), baseline + cases.length, "suspended rewrites keep their sessions");
await settled(cases.map(item => item.outcome));
await released(baseline, cases.map(item => item.held));
console.log("abandoned buffered rewrites reject and release their sessions");

const streams = Array.from({ length: 8 }, streamed);
await settled(streams.map(item => item.outcome));
await released(baseline, streams.map(item => item.held));
console.log("abandoned streamed rewrites reject and release their sessions");

const reader = new HTMLRewriter().on("p", never).transform(new Response("<p>x</p>")).body!.getReader();
await settled([reader.read().then(() => "resolved", reason)]);
await released(baseline, []);
console.log("a held reader's read rejects when its handler promise is collected");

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
await released(baseline, []);
console.log("thenable resolvers keep assimilation alive");
