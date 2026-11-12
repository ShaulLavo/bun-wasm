// Host controls for the QuickJS stack guard trace, evaluated by scripts/fixtures/quickjs-stack-guard-trace.c
// after scripts/check-quickjs-stack-guard-trace.ts strips the types. Globals from the driver: print,
// flush, traceEnabled, nativeBudget. Every error here is thrown fresh; none is formatted before it is read.
"use strict";

declare function print(text: string): void;
declare function flush(): string;
declare const traceEnabled: boolean;
declare const nativeBudget: number;

// The bun-wasm runtime keeps this identity callback in the native slot (stack_trace.ts), which is
// why a refused formatter call leaves an error with a null stack.
(Error as unknown as { prepareStackTrace: unknown }).prepareStackTrace = (_error: unknown, sites: unknown) => sites;

// The shape of Ajv 8.17.1 codegen: a getter that reduces over child getters.
type Names = Record<string, number>;
function addNames(names: Names, from: Names): Names {
  for (const key in from) names[key] = (names[key] || 0) + (from[key] || 0);
  return names;
}
class Leaf {
  name: string;
  constructor(name: string) { this.name = name; }
  get names(): Names { return { [this.name]: 1 }; }
}
class ParentNode {
  nodes: (Leaf | ParentNode)[];
  constructor(nodes: (Leaf | ParentNode)[]) { this.nodes = nodes; }
  get names(): Names { return this.nodes.reduce((names: Names, n) => addNames(names, n.names), {}); }
}
function tree(depth: number): Leaf | ParentNode {
  let node: Leaf | ParentNode = new Leaf("leaf");
  for (let i = 0; i < depth; i++) node = new ParentNode([new Leaf("flag"), node]);
  return node;
}

let failures = 0;
function check(label: string, ok: boolean): void {
  if (!ok) failures++;
  print(`${ok ? "ok" : "FAIL"} ${label}`);
}
function refusal(run: () => unknown): unknown {
  try {
    run();
    return null;
  } catch (error) {
    return error;
  }
}
function isStackError(error: unknown): boolean {
  return error instanceof RangeError && error.message === "Maximum call stack size exceeded";
}
const smallTree = () => JSON.stringify(tree(2).names) === JSON.stringify({ flag: 2, leaf: 1 });

// The smallest tree depth the native guard refuses. The check asserts it is the same for the
// unchanged engine, the changed engine with the trace off, and with it on.
function threshold(): number {
  for (let depth = 1; depth <= 4096; depth++) {
    if (refusal(() => tree(depth).names)) return depth;
  }
  return 0;
}
const limit = threshold();
print(`threshold=${limit}`);
flush();
check("the getter and reduce shape reaches the native guard", limit > 1);
check("a tree one level under the threshold still evaluates",
  JSON.stringify(tree(limit - 1).names) === JSON.stringify({ flag: limit - 1, leaf: 1 }));

// An earlier throw that is caught and never inspected.
const ignored = refusal(() => tree(limit + 8).names);
const ignoredEvents = flush();
check("the ignored refusal is the known error", isStackError(ignored));
check("continuation after the ignored refusal", smallTree());

// An incidental throw whose stack a handler reads before execution continues. Its read
// identifies that object, not a fatal error.
const incidental = refusal(() => tree(limit + 8).names);
const incidentalEvents = flush();
function inspect(error: unknown): unknown {
  return (error as Error).stack;
}
inspect(incidental);
const incidentalReadEvents = flush();
check("continuation after the read incidental refusal", smallTree());

// The separately reported error, whose stack a reporter reads as Angular's logger does.
const reported = refusal(() => tree(limit + 8).names);
const reportedEvents = flush();
function reporter(error: unknown): unknown {
  return (error as Error).stack;
}
const reportedStack = reporter(reported);
const readEvents = flush();
check("the formatter was refused, leaving no frames", reportedStack === null);
check("continuation after the reported refusal", smallTree());

// Plain recursion with 512 locals per frame: only the frame-stack limit can refuse it, and it does
// so well inside the 1,024-frame walk, so the trace stays complete.
const guardDeep = Function("n", `var ${Array.from({ length: 512 }, (_, i) => `a${i}`).join(",")}; return guardDeep(n + 1) + 1;`) as (n: number) => number;
const frameError = refusal(() => guardDeep(0));
const frameEvents = flush();
check("plain recursion ends in the same error text", isStackError(frameError));
check("continuation after the frame-stack refusal", smallTree());

// Recursive JSON parsing: a parser guard with the same text.
const jsonError = refusal(() => JSON.parse("[".repeat(200000)));
const jsonEvents = flush();
check("deep JSON ends in the same error text", isStackError(jsonError));

type GuardEvent = { sequence: number; kind: string; site: number; used: number; budget: number; line: string };
function events(text: string, kind: string): GuardEvent[] {
  const pattern = /^\[stack-guard\] #(\d+) (\S+) site=(\d+) native=(\d+)\/(\d+) .*$/gm;
  return Array.from(text.matchAll(pattern), match => ({
    sequence: Number(match[1]), kind: match[2] ?? "", site: Number(match[3]), used: Number(match[4]),
    budget: Number(match[5]), line: match[0],
  })).filter(event => event.kind === kind);
}
function statusOf(text: string): string {
  return /^\[stack-guard\] status (.*)$/m.exec(text)?.[1] ?? "missing";
}

function traceChecks(): void {
  const first = events(ignoredEvents, "throw")[0];
  // 19069 guards a bytecode function entered from C, 18782 the native function that calls back.
  check("the ignored refusal is a throw event at a native entry guard", !!first && (first.site === 19069 || first.site === 18782));
  check("the event carries the configured native budget", !!first && first.budget === nativeBudget);
  // Observer-time shadow-stack use: sampled below the guard, so near but not exactly the guard's use.
  check("its observer-time native use is near the budget", !!first && first.used + 1024 > first.budget);
  check("its newest frames name the getter and reduce", !!first && /newest:.*(native<reduce>|<get names>).*<get names>/.test(first.line));
  const entered = /from-c=(\d+),inline=(\d+)/.exec(first ? first.line : "");
  check("most of its bytecode activations were entered from C", !!entered && Number(entered[1]) > Number(entered[2]));
  const format = events(ignoredEvents, "format-throw")[0];
  check("the refused formatter is a separate format-throw event", !!format && format.site === 19069 && !!first && format.sequence !== first.sequence);
  check("nobody read the ignored error's stack", events(ignoredEvents + incidentalEvents + reportedEvents, "stack-read").length === 0);

  const incidentalThrow = events(incidentalEvents, "throw")[0];
  const incidentalRead = events(incidentalReadEvents, "stack-read")[0];
  const reportedThrow = events(reportedEvents, "throw")[0];
  const reportedRead = events(readEvents, "stack-read")[0];
  check("the incidental read names the incidental refusal and its reader",
    !!incidentalThrow && !!incidentalRead && incidentalRead.sequence === incidentalThrow.sequence
      && incidentalRead.site === 1 && /newest: native<get stack>\S* \S+<inspect>/.test(incidentalRead.line));
  check("the reported read names the reported refusal and its reader",
    !!reportedThrow && !!reportedRead && reportedRead.sequence === reportedThrow.sequence
      && reportedRead.site === 1 && /newest: native<get stack>\S* \S+<reporter>/.test(reportedRead.line));
  check("the two reads have distinct refusal identities",
    !!incidentalRead && !!reportedRead && incidentalRead.sequence !== reportedRead.sequence
      && (!first || (incidentalRead.sequence !== first.sequence && reportedRead.sequence !== first.sequence)));

  const frame = /^\[stack-guard\] #\d+ throw site=(\d+) native=(\d+)\/(\d+) frames=(\d+)\/(\d+)\/(\d+) live:native=\d+,from-c=\d+,inline=(\d+),coroutine=\d+,truncated=(\d+)/m.exec(frameEvents);
  check("plain recursion is refused by the frame-stack limit, under the native budget",
    !!frame && frame[1] === "3802" && Number(frame[2]) < Number(frame[3]));
  check("its walk is complete: not truncated, more than a hundred inline activations",
    !!frame && frame[8] === "0" && Number(frame[7]) > 100 && Number(frame[7]) < 1024);
  const json = events(jsonEvents, "throw")[0];
  check("deep JSON is refused at a parser guard", !!json && ![19069, 18782, 3802].includes(json.site));
  const all = [ignoredEvents, incidentalEvents, incidentalReadEvents, reportedEvents, readEvents, frameEvents, jsonEvents];
  check("every take reported a complete, valid trace", all.every(text => /^enabled=1 invalid=0 dropped=0 /.test(statusOf(text))));
}
if (traceEnabled) traceChecks();
const allEvents = ignoredEvents + incidentalEvents + incidentalReadEvents + reportedEvents + readEvents + frameEvents + jsonEvents;
check("no events appear when the trace is off", traceEnabled || allEvents === "");
print(`failures=${failures}`);
if (failures) throw new Error(`${failures} checks failed`);
