import { withAdmission, withScoped } from "./scope-fixture";
import { expect, jest, test } from "bun:test";
import { mkdtemp, chmod, writeFile, readFile, appendFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bounded } from "./execute";
import { createIphoneTransport } from "./iphone-transport";
import { recordIphoneClickTrace } from "./iphone-click";
import type { IphoneSettlement } from "./iphone-bus";
import { tabAgentScript } from "./iphone-tab-fixture";
import { object } from "./evidence";
import { Scope } from "./scope";

const arm = { ready: true, before: "0", label: "Increment", url: "http://127.0.0.1:1234/task", timeOrigin: 10, nonce: "task-nonce" };
const hangCapMs = 10_000;
const good = { trusted: true, sameTarget: true, url: arm.url, timeOrigin: arm.timeOrigin, nonce: arm.nonce, after: "1" };

async function control(observation: Record<string, unknown> | "pending", save?: (text: string) => Promise<void>, arms = [arm], holdSnapshot = false, beforeNative?: (signal: AbortSignal) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "bun-wasm-click-"));
  const agent = join(root, "agent-device");
  const release = Promise.withResolvers<IphoneSettlement | undefined>();
  const snapshotStarted = Promise.withResolvers<number>();
  const armRequested = Promise.withResolvers<void>();
  const observationRequested = Promise.withResolvers<void>();
  const observationRepeated = Promise.withResolvers<void>();
  const clickFinished = Promise.withResolvers<Record<string, unknown>>();
  const rows: Record<string, unknown>[] = [];
  const sources: string[] = [];
  let arming = 0;
  let observations = 0;
  const commands: string[][] = [];
  const closed = join(root, "closed");
  const deviceLog = join(root, "device.jsonl");
  await writeFile(agent, tabAgentScript({ closed, title: "Goals task-nonce", unrelated: "fixture owner", log: deviceLog }));
  await chmod(agent, 0o755);
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/snapshot") { snapshotStarted.resolve(Number(await request.text())); await release.promise; return new Response(); }
    if (path.endsWith("/configure")) return Response.json(arm.url);
    if (path.endsWith("/state")) return Response.json({ ...arm, visible: true, userAgent: "iPhone Safari", previewFocus: { presentation: "frame-id", presented: true, focused: true } });
    const row = object(await request.json());
    if (typeof row.source !== "string") throw new Error("Missing click expression");
    if (row.source.includes("function presentIphonePreview")) return Response.json({ settled: true, ok: true, value: "frame-id" });
    if (row.source.includes("function iphonePreviewLoad")) return Response.json({ settled: true, ok: true, value: { loaded: true, readyState: "complete" } });
    sources.push(row.source);
    if (row.source.includes("function armIphoneClick")) {
      armRequested.resolve();
      return Response.json({ settled: true, ok: true, value: arms[Math.min(arming++, arms.length - 1)] });
    }
    const repeated = observations++ > 0;
    // A second request proves the first observation did not complete the click.
    if (repeated) observationRepeated.resolve();
    else observationRequested.resolve();
    if (observation === "pending" || repeated) {
      const reply = await release.promise;
      if (reply) return Response.json(reply);
    }
    return Response.json({ settled: true, ok: true, value: observation === "pending" ? good : observation });
  } });
  if (holdSnapshot) await writeFile(agent, `#!${process.execPath}\nif(process.argv[2]==='snapshot')await fetch(${JSON.stringify(server.url.origin + "/snapshot")},{method:'POST',body:String(process.pid)});console.log('@e1 [button] "Increment"');\n`);
  const transport = await createIphoneTransport({ control: server.url.origin + "/__goals_iphone/" + "a".repeat(64), agent, deviceUDID: "fixture", timeoutMs: 1000, beforeNative,
    async saveNative(text) {
      const row = object(JSON.parse(text));
      if (Array.isArray(row.command)) commands.push(row.command.slice(1));
      else rows.push(row);
      if (row.event === "iphone-click" && ["passed", "failed", "cancelled", "deadline"].includes(String(row.stage))) clickFinished.resolve(row);
      await save?.(text);
    },
  });
  // Native input is only accepted for a preview that opened: loaded, then focused.
  await withScoped(transport, page => page.openPreview(arm.url));
  return {
    transport, rows, sources, commands, closed, deviceLog,
    snapshotStarted: snapshotStarted.promise, armRequested: armRequested.promise,
    observationRequested: observationRequested.promise, observationRepeated: observationRepeated.promise, clickFinished: clickFinished.promise,
    failObservation(error: string) { release.resolve({ settled: true, ok: false, error }); },
    async close() {
      release.resolve(undefined);
      try { await transport.close(); }
      finally { await server.stop(true); await rm(root, { recursive: true, force: true }); }
    },
  };
}

async function waitForClickEvent(event: Promise<void>, clicking: Promise<unknown>): Promise<void> {
  await Promise.race([event, clicking.then(() => { throw new Error("Click returned before the expected observer request"); })]);
}

async function cancelOuterClick(fixture: Awaited<ReturnType<typeof control>>, event: Promise<void>) {
  const waiter = new AbortController();
  const cancelled = new Error("Click caller stopped waiting");
  const clicking = bounded(() => withAdmission(
    admission => fixture.transport.nativeClick!("button", "output", admission), hangCapMs,
  ), hangCapMs, waiter.signal);
  try {
    await waitForClickEvent(event, clicking);
    waiter.abort(cancelled);
    await expect(clicking).rejects.toBe(cancelled);
    await fixture.transport.close();
    return await bounded(() => fixture.clickFinished, hangCapMs);
  } finally { waiter.abort(); }
}

test("snapshot in flight at scope cancellation remains owned and is reaped without a later press", async () => {
  const fixture = await control(good, undefined, [arm], true);
  const scope = Scope.open(1000);
  try {
    const clicking = fixture.transport.nativeClick!("button", "output", scope);
    const pid = await fixture.snapshotStarted;
    scope.close(new Error("click phase ended"));
    await expect(clicking).rejects.toThrow("click phase ended");
    await expect(fixture.transport.close()).rejects.toThrow("T3 device command failed");
    expect(() => process.kill(pid, 0)).toThrow();
    expect(fixture.commands).toEqual([["snapshot", "-i"]]);
  } finally { scope.close(); await fixture.close().catch(() => {}); }
});

test("cancelling a click during its FIFO probe never dispatches the press", async () => {
  const verifyingPress = Promise.withResolvers<void>();
  const verified = Promise.withResolvers<void>();
  const attemptedPress = Promise.withResolvers<void>();
  let probes = 0;
  let clickingStarted = false;
  const fixture = await control(good, async text => {
    if (JSON.parse(text).command?.[1] === "press") attemptedPress.resolve();
  }, [arm], false, async () => {
    if (!clickingStarted || ++probes !== 2) return;
    verifyingPress.resolve();
    await verified.promise;
  });
  const scope = Scope.open(2000);
  try {
    await fixture.transport.navigate(arm.url, scope);
    clickingStarted = true;
    const clicking = fixture.transport.nativeClick!("button", "output", scope);
    await verifyingPress.promise;
    scope.close(new Error("click was cancelled"));
    await expect(clicking).rejects.toThrow("click was cancelled");
    verified.resolve();
    await attemptedPress.promise;
    const dispatched = (await readFile(fixture.deviceLog, "utf8")).trim().split("\n").map(line => JSON.parse(line).args);
    expect(dispatched.at(-1)).toEqual(["snapshot", "-i"]);
    expect(dispatched.some(args => args[0] === "press")).toBe(false);
    expect(await fixture.transport.cleanup?.(10_000)).toMatchObject({ browserClosed: true });
    expect(await readFile(fixture.closed, "utf8")).toBe("closed");
  } finally { scope.close(); verified.resolve(); await fixture.close().catch(() => {}); }
});

test("native input waits for hydration before arming and presses exactly once", async () => {
  const fixture = await control(good, undefined, [{ ...arm, ready: false }, arm]);
  try {
    expect(await withScoped(fixture.transport, page => page.nativeClick!("button", "output", 1000))).toMatchObject({ before: "0", after: "1", trusted: true });
    expect(fixture.sources.filter(source => source.includes("function armIphoneClick"))).toHaveLength(2);
    expect(fixture.commands).toEqual([["snapshot", "-i"], ["press", "@e1"]]);
  } finally { await fixture.close(); }
});

test("an expired unhydrated click leaves native input untouched", async () => {
  const fixture = await control(good, undefined, [{ ...arm, ready: false }]);
  const scope = Scope.open(hangCapMs);
  let expired = false;
  const expiredClick = new Error("Click deadline expired");
  try {
    const clicking = fixture.transport.nativeClick!("button", "output", {
      signal: scope.signal,
      get deadline() { return expired ? 0 : scope.deadline; },
      expiryReason: expiredClick,
    });
    await waitForClickEvent(fixture.armRequested, clicking);
    expired = true;
    await expect(clicking).rejects.toBe(expiredClick);
    expect(fixture.commands).toEqual([]);
    expect(fixture.rows.some(row => row.stage === "armed")).toBe(false);
  } finally { scope.close(); await fixture.close(); }
});

test("click failure evidence survives outer cancellation with the exact false predicate", async () => {
  const fixture = await control({ ...good, trusted: false });
  try {
    const final = await cancelOuterClick(fixture, fixture.observationRepeated);
    expect(fixture.rows).toContainEqual(expect.objectContaining({ event: "iphone-click", stage: "armed", expectation: expect.objectContaining({ nonce: arm.nonce, after: "1" }) }));
    expect(fixture.rows).toContainEqual(expect.objectContaining({ stage: "observed", predicates: { trusted: false, sameTarget: true, url: true, timeOrigin: true, nonce: true, after: true } }));
    expect(final).toMatchObject({ stage: "cancelled", progress: expect.any(String) });
    expect(fixture.commands).toEqual([["snapshot", "-i"], ["press", "@e1"]]);
  } finally { await fixture.close(); }
});

test("cancelling a click with a pending observation retains progress without inventing a DOM reply", async () => {
  const fixture = await control("pending");
  const scope = Scope.open(hangCapMs);
  try {
    const clicking = fixture.transport.nativeClick!("button", "output", scope);
    await waitForClickEvent(fixture.observationRequested, clicking);
    const cancelled = new Error("Click scope cancelled");
    scope.close(cancelled);
    await expect(clicking).rejects.toBe(cancelled);
    expect(await bounded(() => fixture.clickFinished, hangCapMs)).toMatchObject({ stage: "failed", progress: "observation-pending", polls: 1 });
    expect(fixture.rows.some(row => row.stage === "observed")).toBe(false);
    expect(fixture.sources).toHaveLength(2);
  } finally { scope.close(); await fixture.close(); }
});

for (const [predicate, value] of Object.entries({ trusted: false, sameTarget: false, url: "http://unrelated.invalid/private", timeOrigin: 11, nonce: "other-nonce", after: "0" })) {
  test(`only the ${predicate} predicate rejects the click and is retained`, async () => {
    const fixture = await control({ ...good, [predicate]: value });
    try {
      await cancelOuterClick(fixture, fixture.observationRepeated);
      const observed = fixture.rows.find(row => row.stage === "observed");
      expect(observed).toMatchObject({ predicates: { trusted: true, sameTarget: true, url: true, timeOrigin: true, nonce: true, after: true, [predicate]: false } });
      expect(JSON.stringify(fixture.rows)).not.toContain("unrelated.invalid");
      expect(JSON.stringify(fixture.rows)).not.toContain("other-nonce");
    } finally { await fixture.close(); }
  });
}

test("outer cancellation retains the pending observer without an extra read", async () => {
  const fixture = await control("pending");
  try {
    const final = await cancelOuterClick(fixture, fixture.observationRequested);
    expect(final).toMatchObject({ stage: "cancelled", progress: "observation-pending", polls: 1 });
    expect(fixture.sources).toHaveLength(2);
  } finally { await fixture.close(); }
});

for (const mode of ["reject", "stall"] as const) {
  test(`a ${mode}ing evidence writer cannot change the click or block native teardown`, async () => {
    const fixture = await control(good, () => mode === "reject" ? Promise.reject(new Error("log write failed")) : new Promise(() => {}));
    try {
      await withScoped(fixture.transport, page => page.navigate(arm.url));
      expect(await bounded(() => withScoped(fixture.transport, page => page.nativeClick!("button", "output", 1000)), 1000)).toMatchObject({ before: "0", after: "1", trusted: true });
      expect(await bounded(() => fixture.transport.cleanup!(1000), 1000)).toMatchObject({ browserClosed: true });
      expect(await readFile(fixture.closed, "utf8")).toBe("closed");
    } finally { await fixture.close(); }
  });
}

test("changing observations are capped but the final predicate snapshot stays current", async () => {
  const signal = new AbortController();
  const { trace, rows, final } = recordIphoneClickTrace(hangCapMs, signal.signal);
  try {
    for (let index = 0; index < 1000; index++) {
      trace.observing();
      trace.observed({ trusted: index % 2 === 1, sameTarget: true, url: true, timeOrigin: true, nonce: true, after: false });
    }
    signal.abort();
    trace.observing();
    expect(await final).toMatchObject({ stage: "cancelled", polls: 1000, predicates: { trusted: true, after: false } });
    expect(rows.filter(row => row.stage === "observed")).toHaveLength(12);
    expect(rows).toHaveLength(15);
  } finally { trace.finish("failed"); }
});

test("the existing append-only native evidence hook persists failure records before teardown", async () => {
  const root = await mkdtemp(join(tmpdir(), "bun-wasm-click-log-"));
  const log = join(root, "task.native.jsonl");
  let writes = Promise.resolve();
  const fixture = await control({ ...good, after: "0" }, text => {
    writes = writes.then(() => appendFile(log, text));
    return writes;
  });
  try {
    const failure = "Fixture observer failed after the first reading";
    const clicking = withAdmission(admission => fixture.transport.nativeClick!("button", "output", admission), hangCapMs);
    await waitForClickEvent(fixture.observationRepeated, clicking);
    fixture.failObservation(failure);
    await expect(clicking).rejects.toThrow(failure);
    await writes;
    const saved = (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line)).filter(row => row.event === "iphone-click");
    expect(saved).toContainEqual(expect.objectContaining({ stage: "observed", predicates: expect.objectContaining({ after: false }) }));
    expect(saved.at(-1)).toMatchObject({ stage: "failed", progress: "observation-pending", polls: 2, predicates: { after: false } });
    expect(saved.every(row => typeof row.clickId === "string")).toBe(true);
  } finally { await fixture.close(); await rm(root, { recursive: true, force: true }); }
});

test("the diagnostic deadline snapshots retained progress and seals the trace", async () => {
  jest.useFakeTimers();
  const { trace, rows, final } = recordIphoneClickTrace(20, new AbortController().signal);
  try {
    trace.observing();
    jest.advanceTimersByTime(20);
    expect(await final).toMatchObject({ stage: "deadline", progress: "observation-pending", polls: 1 });
    trace.observing();
    trace.armed(arm, "1");
    trace.observed({ trusted: true, sameTarget: true, url: true, timeOrigin: true, nonce: true, after: true });
    trace.finish("passed");
    await Promise.resolve();
    expect(rows).toHaveLength(3);
    expect(rows.at(-1)?.stage).toBe("deadline");
  } finally { trace.finish("failed"); jest.useRealTimers(); }
});

test("a recorded trace resolves its final row on cancellation and failure", async () => {
  const lifetime = new AbortController();
  const cancelled = recordIphoneClickTrace(5000, lifetime.signal);
  lifetime.abort();
  expect(await cancelled.final).toMatchObject({ stage: "cancelled" });
  const failed = recordIphoneClickTrace(5000, new AbortController().signal);
  failed.trace.finish("failed");
  expect(await failed.final).toMatchObject({ stage: "failed", progress: "arm-pending" });
});
