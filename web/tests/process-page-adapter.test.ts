import { expect, test } from "bun:test";
import ts from "typescript-api";
import {
  afterProcessFinally,
  checkProcessResult,
  processResultForTransport,
  evaluateProcessObservation,
  openProcessFilesystem,
  processCheckLabels,
  processCommandDeadline,
  processCommandLimits,
  processFilesystemName,
  type ProcessObservation,
} from "./process-page-adapter";
import { automaticChecks } from "../../scripts/test-checks";

const pageSource = await Bun.file(new URL("./process-browser-main.ts", import.meta.url)).text();
const runnerSource = await Bun.file(new URL("./browser-process.ts", import.meta.url)).text();
const pageAST = ts.createSourceFile("process-browser-main.ts", pageSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const pageTry = pageAST.statements.find(ts.isTryStatement);
if (!pageTry?.finallyBlock) throw new Error("original process command finally missing");
const finallySource = pageTry.finallyBlock.getText(pageAST);

function success(): ProcessObservation {
  return { result: { ok: true, checks: processCheckLabels.slice(), errors: [], cleanup: { activeWorkers: 0 } }, progress: { currentTest: processCheckLabels.at(-1) }, pageErrors: [] };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail; });
  return { promise, resolve, reject };
}

// Execute the original finally unchanged, with only its runtime and Worker consumers isolated.
function runOriginalFinally(options: { observation: ProcessObservation; dispose: () => Promise<void>; events: string[] }) {
  const localGlobal = { processResult: options.observation.result, Worker: "tracked Worker" };
  const checks = processCheckLabels.slice();
  const activeWorkers = new Set([{ terminate() { options.events.push("terminate"); } }]);
  const execute = new Function("activeRuntime", "activeWorkers", "NativeWorker", "checks", "globalThis",
    `return (async () => { try {} finally ${finallySource} })();`);
  const completion: Promise<unknown> = execute({ dispose: options.dispose }, activeWorkers, "original Worker", checks, localGlobal);
  return { completion, localGlobal, observe: () => ({ ...options.observation, result: localGlobal.processResult }) };
}

function isRegistration(statement: ts.Statement): boolean {
  if (ts.isForOfStatement(statement)) return true;
  if (!ts.isExpressionStatement(statement) || !ts.isAwaitExpression(statement.expression)) return false;
  const expression = statement.expression.expression;
  return ts.isCallExpression(expression) && ts.isIdentifier(expression.expression) && expression.expression.text === "test";
}

test("all 23 original registrations produce the exact ordered labels without running their bodies", async () => {
  const statements = pageTry.tryBlock.statements.filter(isRegistration);
  const source = statements.map(statement => statement.getText(pageAST)).join("\n");
  const body = ts.transpileModule(`async function collect(test) { ${source} }`, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;
  const collect = new Function("test", `${body}; return collect(test);`);
  const labels: string[] = [];
  await collect(async (label: string) => { labels.push(label); });
  expect(labels).toHaveLength(23);
  expect<readonly string[]>(labels).toEqual(processCheckLabels);
});

test("only an exact successful result can pass", () => {
  for (const result of [undefined, null, [], {}, { ok: false, checks: processCheckLabels }, { ok: 1, checks: processCheckLabels }]) {
    expect(evaluateProcessObservation({ ...success(), result }).status).toBe("fail");
  }
  expect(evaluateProcessObservation(success()).status).toBe("pass");
});

test("count alone cannot pass duplicate, substituted, reordered, partial or extra checks", () => {
  const swapped = processCheckLabels.slice();
  swapped.reverse();
  const wrong = [
    Array.from({ length: 23 }, () => processCheckLabels[0]),
    processCheckLabels.slice(0, 22).concat(["substituted label"]),
    swapped,
    processCheckLabels.slice(0, 22),
    processCheckLabels.concat(["artifact must not count"]),
    Array(23),
    "23",
    null,
  ];
  for (const checks of wrong) {
    const evaluation = evaluateProcessObservation({ ...success(), result: { ok: true, checks } });
    expect(evaluation.status).toBe("fail");
  }
});

test("an early failure retains partial checks and currentTest and leaves successors not-run", () => {
  const checks = processCheckLabels.slice(0, 2);
  const currentTest = "cpu-default-signal-15-status-143";
  const result = { ok: false, checks, error: "assertion failed" };
  const evaluation = evaluateProcessObservation({ result, progress: { checks, currentTest }, pageErrors: [] });
  expect(evaluation.checks).toEqual(checks);
  expect(evaluation.currentTest).toBe(currentTest);
  expect(evaluation.result).toEqual(result);
  expect<readonly string[]>(evaluation.cases.map(entry => entry.status)).toEqual(["pass", "pass", "fail"].concat(Array.from({ length: 20 }, () => "not-run")));
});

test("missing results retain diagnostic progress but cannot pass", () => {
  const checks = processCheckLabels.slice(0, 1);
  const evaluation = evaluateProcessObservation({ result: undefined, progress: { checks, currentTest: "startup" }, pageErrors: [] });
  expect(evaluation.status).toBe("fail");
  expect(evaluation.checks).toEqual(checks);
  expect(evaluation.cases.filter(entry => entry.status === "pass")).toHaveLength(1);
});

test("out-of-order checks never turn later successors into passes", () => {
  const evaluation = evaluateProcessObservation({ ...success(), result: { ok: false, checks: [processCheckLabels[0], processCheckLabels[4]] } });
  expect(evaluation.cases.filter(entry => entry.status === "pass")).toHaveLength(1);
  expect(evaluation.cases[4]?.status).toBe("not-run");
});

test("pageerror messages stay distinct from transport and cleanup errors", () => {
  const pageErrors = ["page fault"];
  const evaluation = evaluateProcessObservation({ ...success(), result: { ok: true, checks: processCheckLabels, errors: pageErrors } });
  pageErrors.push("later observation");
  expect(evaluation.status).toBe("fail");
  expect(evaluation.pageErrors).toEqual(["page fault"]);
  expect(evaluation.issues).toEqual(["pageerror.message array must deep-equal []"]);
  expect(evaluateProcessObservation({ ...success(), result: { ok: true, checks: processCheckLabels } }).status).toBe("fail");
});

test("the actual original deferred finalizer blocks observation and restores Workers before observation", async () => {
  const disposed = deferred<void>();
  const entered = deferred<void>();
  const events: string[] = [];
  const fixture = runOriginalFinally({ observation: success(), events, async dispose() { entered.resolve(); await disposed.promise; events.push("dispose"); } });
  const result = afterProcessFinally({ completion: fixture.completion, observe() { events.push("observe"); expect(fixture.localGlobal.Worker).toBe("original Worker"); return fixture.observe(); } });
  await entered.promise;
  await Promise.resolve();
  expect(events).toEqual([]);
  disposed.resolve();
  expect((await result).status).toBe("pass");
  expect(events).toEqual(["dispose", "terminate", "observe"]);
});

test("the actual original finally replaces provisional success on cleanup failure", async () => {
  const fixture = runOriginalFinally({ observation: success(), events: [], async dispose() { throw new Error("runtime disposal failed"); } });
  const evaluation = await afterProcessFinally(fixture);
  expect(evaluation.status).toBe("fail");
  expect(evaluation.result).toMatchObject({ ok: false, cleanupError: "Error: runtime disposal failed" });
  expect(evaluation.cases.every(entry => entry.status === "pass")).toBe(true);
  expect(fixture.localGlobal.Worker).toBe("original Worker");
});

test("an error after provisional success survives until the original finally settles", async () => {
  const disposed = deferred<void>();
  const entered = deferred<void>();
  const pageErrors: string[] = [];
  const fixture = runOriginalFinally({ observation: { ...success(), pageErrors }, events: [], async dispose() { entered.resolve(); await disposed.promise; } });
  const evaluation = afterProcessFinally(fixture);
  await entered.promise;
  pageErrors.push("late pageerror.message");
  disposed.resolve();
  expect((await evaluation).pageErrors).toEqual(["late pageerror.message"]);
  expect((await evaluation).status).toBe("fail");
});

test("a rejected completion propagates to the shared-host seam without inventing page errors", async () => {
  const failure = new Error("host import or finalization failed");
  let observed = false;
  await expect(afterProcessFinally({ completion: Promise.reject(failure), observe() { observed = true; return success(); } })).rejects.toBe(failure);
  expect(observed).toBe(false);
});

const run = "run_0123456789abcdef";
const requestedName = processFilesystemName(run);
const pageURL = "http://127.0.0.1:4186/current/?native";

test("allocation ACK precedes the first filesystem open and uses the published name option", async () => {
  const ack = deferred<unknown>();
  const registered = deferred<void>();
  const events: string[] = [];
  const opened = openProcessFilesystem({ run, requestedName, pageURL,
    async register(exactName) { events.push(`register ${exactName}`); registered.resolve(); return ack.promise; },
    open(options) { events.push("open"); expect(options.name).toBe(requestedName); expect(String(options.workerURL)).toBe("http://127.0.0.1:4186/current/fs-worker.js"); expect("mode" in options).toBe(false); return options; },
  });
  await registered.promise;
  await Promise.resolve();
  expect(events).toEqual([`register ${requestedName}`]);
  ack.resolve(requestedName);
  await opened;
  expect(events).toEqual([`register ${requestedName}`, "open"]);
});

test("a rejected or missing allocation ACK never opens a filesystem", async () => {
  let opens = 0;
  const open = () => { opens++; };
  await expect(openProcessFilesystem({ run, requestedName, pageURL, register: async () => { throw new Error("registration rejected"); }, open })).rejects.toThrow("registration rejected");
  for (const ack of [undefined, null, true, processFilesystemName("another-run")]) {
    await expect(openProcessFilesystem({ run, requestedName, pageURL, register: async () => ack, open })).rejects.toThrow("not acknowledged");
  }
  expect(opens).toBe(0);
});

test("foreign names and invalid runs are rejected before registration or open", async () => {
  const events: string[] = [];
  for (const foreign of ["waffle-workspace", "", requestedName + "-extra", requestedName + "-1", requestedName + "-128", `bun-wasm-process-${run}-workspace`, processFilesystemName("another-run")]) {
    await expect(openProcessFilesystem({ run, requestedName: foreign, pageURL,
      register: async () => { events.push("register"); }, open: () => { events.push("open"); },
    })).rejects.toThrow("does not belong to this run");
  }
  for (const invalid of ["", "../foreign", "with spaces", "x".repeat(129), "line\nbreak"]) expect(() => processFilesystemName(invalid)).toThrow("invalid process run ID");
  expect(events).toEqual([]);
});

test("sequential scopes reuse only the acknowledged name in an isolated storage seam", async () => {
  const foreignName = processFilesystemName("another-run");
  const storage = new Map([["waffle-workspace", "owner data"], [foreignName, "another run"]]);
  const opened: string[] = [];
  function open(filesystem: { name?: string }) {
    if (!filesystem.name) throw new Error("unqualified filesystem open");
    opened.push(filesystem.name);
    storage.set(filesystem.name, "fixture data");
  }
  const options = { run, requestedName, pageURL, register: async (exactName: string) => exactName, open };
  await openProcessFilesystem(options);
  await openProcessFilesystem(options);
  expect(opened).toEqual([requestedName, requestedName]);
  expect(storage.get("waffle-workspace")).toBe("owner data");
  expect(storage.get(foreignName)).toBe("another run");
  expect(storage.get(requestedName)).toBe("fixture data");
  expect(storage.size).toBe(3);
});

test("absolute command deadline includes port probing and bundling, not a fresh budget after startup", () => {
  const deadline = processCommandDeadline(1_000, 1_000);
  expect(deadline.expiresAt).toBe(121_000);
  expect(deadline.resultWait(1_001, 1_001)).toBe(90_000);
  expect(deadline.remaining(111_000)).toBe(10_000);
  expect(deadline.resultWait(31_000, 111_000)).toBe(10_000);
  for (const now of [121_000, 122_000, 511_000]) {
    expect(deadline.remaining(now)).toBe(0);
    expect(deadline.resultWait(31_000, now)).toBe(0);
  }
  expect(processCommandLimits).toEqual({ commandMs: 120_000, resultMs: 90_000, pageWaitMs: 10_000 });
  expect(() => processCommandDeadline(NaN)).toThrow("invalid process command start time");
});

test("the unchanged original command arms its deadline before port probing and bundling", () => {
  expect(runnerSource).toContain("benchmark ? 360_000 : 120_000");
  expect(runnerSource.indexOf("const deadline =")).toBeLessThan(runnerSource.indexOf("await freePort();"));
  expect(runnerSource.indexOf("await freePort();")).toBeLessThan(runnerSource.indexOf('await processBundle("supervisor", out)'));
  expect(runnerSource).toContain("timeout: 90_000");
  expect(pageSource).toContain("const end = performance.now() + 10_000;");
  expect(runnerSource).toContain('page.on("pageerror", error => errors.push(error.message))');
  expect(runnerSource).toContain("assert.deepEqual(errors, [])");
});

test("the focused test retains the existing automatic Web check owner without a second manifest", () => {
  expect(automaticChecks()).toContainEqual({ owner: "web", path: "web/tests/process-page-adapter.test.ts" });
});

test("the approved ownedDatabase name is exactly bun-process followed by the run", () => {
  expect(processFilesystemName(run)).toBe(`bun-process-${run}`);
});

test("transported results require their own actual errors array", () => {
  for (const errors of [undefined, null, {}, "", ["page fault"]]) {
    const result = { ok: true, checks: processCheckLabels, errors };
    expect(evaluateProcessObservation({ ...success(), result }).status).toBe("fail");
    expect(() => checkProcessResult(result)).toThrow("pageerror.message array");
  }
  expect(() => checkProcessResult(success().result)).not.toThrow();
});

test("missing required result is protocol failure while present null is a test failure", () => {
  expect(evaluateProcessObservation({ ...success(), result: undefined })).toMatchObject({ status: "fail", failure: "protocol" });
  expect(evaluateProcessObservation({ ...success(), result: null })).toMatchObject({ status: "fail", failure: "test" });
});

test("future same-process command timestamps are rejected", () => {
  expect(() => processCommandDeadline(performance.now() + 1_000)).toThrow("invalid process command start time");
});


test("transport carries only actual observed pageerror messages and preserves partial failure evidence", () => {
  const pageErrors = ["observed pageerror.message"];
  const checks = processCheckLabels.slice(0, 2);
  const progress = { checks, currentTest: "cpu-default-signal-15-status-143" };
  const result = processResultForTransport({ result: { ok: false, checks, error: "assertion" }, progress, pageErrors });
  pageErrors.push("later page error");
  expect(result).toEqual({ ok: false, checks, error: "assertion", currentTest: progress.currentTest, errors: ["observed pageerror.message"] });
  expect(processResultForTransport({ result: undefined, progress, pageErrors })).toBeUndefined();
  expect(() => checkProcessResult(processResultForTransport({ ...success(), pageErrors: undefined }))).toThrow("pageerror.message array");
});

test("the result calculation starts its 90-second wait at navigation completion", () => {
  const deadline = processCommandDeadline(1_000, 1_000);
  expect(deadline.resultWait(20_000, 20_000)).toBe(90_000);
  expect(deadline.resultWait(20_000, 109_999)).toBe(1);
  expect(deadline.resultWait(20_000, 110_000)).toBe(0);
  expect(deadline.remaining(110_000)).toBe(11_000);
  expect(deadline.resultWait(50_000, 120_999)).toBe(1);
  expect(deadline.resultWait(50_000, 121_000)).toBe(0);
  expect(() => deadline.resultWait(500, 2_000)).toThrow("precedes process command start");
  expect(() => deadline.resultWait(3_000, 2_000)).toThrow("invalid process navigation completion time");
  for (const startedAt of [Infinity, -Infinity, NaN, 2_001]) expect(() => processCommandDeadline(startedAt, 2_000)).toThrow("invalid process command start time");
});
