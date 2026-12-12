import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browserTestRun, type TestProcess } from "./browser-test-run.ts";

function fakeProcess() {
  const listeners: [string, () => void][] = [];
  const exits: number[] = [];
  const host: TestProcess = {
    on(signal, listener) { listeners.push([signal, listener]); },
    exit(code) { exits.push(code); },
  };
  const signal = (name: "SIGINT" | "SIGTERM") => { for (const [registered, listener] of listeners) if (registered === name) listener(); };
  return { host, exits, signal };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function resources(events: string[], close: () => Promise<void> = async () => {}) {
  const scratch = mkdtempSync(join(tmpdir(), "bun-wasm-browser-test-run-"));
  return {
    scratch,
    server: { stop(force?: boolean) { events.push(`server.stop(${force})`); } },
    browser: { async close() { events.push("browser.close"); await close(); } },
  };
}

test("closes the browser before stopping the server, then removes scratch", async () => {
  const events: string[] = [];
  const { scratch, server, browser } = resources(events);
  const run = browserTestRun("ordered", 60_000, fakeProcess().host);
  Object.assign(run, { scratch, server, browserLaunch: Promise.resolve(browser) });
  await run.finish();
  expect(events).toEqual(["browser.close", "server.stop(true)"]);
  expect(existsSync(scratch)).toBe(false);
});

test("cleanup during a pending launch waits for the launch and closes its browser", async () => {
  const events: string[] = [];
  const { scratch, server, browser } = resources(events);
  const launch = deferred<typeof browser>();
  const run = browserTestRun("pending", 60_000, fakeProcess().host);
  Object.assign(run, { scratch, server, browserLaunch: launch.promise });
  const cleanup = run.cleanup();
  await Promise.resolve();
  expect(events).toEqual([]);
  launch.resolve(browser);
  await cleanup;
  expect(events).toEqual(["browser.close", "server.stop(true)"]);
  await run.finish();
});

test("a rejected launch is handled only by cleanup and still releases the rest", async () => {
  const events: string[] = [];
  const { scratch, server } = resources(events);
  const launch = deferred<never>();
  const run = browserTestRun("rejected", 60_000, fakeProcess().host);
  Object.assign(run, { scratch, server, browserLaunch: launch.promise });
  launch.reject(new Error("launch failed"));
  await run.finish();
  expect(events).toEqual(["server.stop(true)"]);
  expect(existsSync(scratch)).toBe(false);
  // The test's own await still sees the original failure.
  await expect(launch.promise).rejects.toThrow("launch failed");
});

test("a failing browser close still stops the server and removes scratch", async () => {
  const events: string[] = [];
  const failure = new Error("close failed");
  const { scratch, server, browser } = resources(events, async () => { throw failure; });
  const run = browserTestRun("close failure", 60_000, fakeProcess().host);
  Object.assign(run, { scratch, server, browserLaunch: Promise.resolve(browser) });
  await expect(run.finish()).rejects.toBe(failure);
  expect(events).toEqual(["browser.close", "server.stop(true)"]);
  expect(existsSync(scratch)).toBe(false);
});

test("cleanup is idempotent and releases each resource once", async () => {
  const events: string[] = [];
  const { scratch, server, browser } = resources(events);
  const run = browserTestRun("idempotent", 60_000, fakeProcess().host);
  Object.assign(run, { scratch, server, browserLaunch: Promise.resolve(browser) });
  const first = run.cleanup();
  expect(run.cleanup()).toBe(first);
  await Promise.all([first, run.finish(), run.cleanup()]);
  expect(events).toEqual(["browser.close", "server.stop(true)"]);
});

test("cleanup with nothing started succeeds", async () => {
  await browserTestRun("empty", 60_000, fakeProcess().host).finish();
});

for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
  test(`${signal} cleans up and then exits ${code}`, async () => {
    const events: string[] = [];
    const { scratch, server, browser } = resources(events);
    const fake = fakeProcess();
    const run = browserTestRun(signal, 60_000, fake.host);
    Object.assign(run, { scratch, server, browserLaunch: Promise.resolve(browser) });
    fake.signal(signal);
    await run.cleanup();
    await Promise.resolve();
    expect(events).toEqual(["browser.close", "server.stop(true)"]);
    expect(fake.exits).toEqual([code]);
    await run.finish();
  });
}

test("a repeated signal during teardown keeps the first status and releases each resource once", async () => {
  const events: string[] = [];
  const { scratch, server, browser } = resources(events);
  const launch = deferred<typeof browser>();
  const fake = fakeProcess();
  const run = browserTestRun("repeated", 60_000, fake.host);
  Object.assign(run, { scratch, server, browserLaunch: launch.promise });
  fake.signal("SIGINT");
  fake.signal("SIGINT");
  fake.signal("SIGTERM");
  launch.resolve(browser);
  await run.cleanup();
  await Promise.resolve();
  expect(events).toEqual(["browser.close", "server.stop(true)"]);
  expect(fake.exits).toEqual([130]);
  await run.finish();
});

test("each run has its own deadline, which cleans up and exits 1", async () => {
  const events: string[] = [];
  const { scratch, server } = resources(events);
  const fake = fakeProcess();
  const errors: unknown[] = [];
  const error = console.error;
  console.error = (...values: unknown[]) => { errors.push(values.join(" ")); };
  try {
    const late = browserTestRun("Late smoke", 10, fake.host);
    const finished = browserTestRun("Finished smoke", 10, fakeProcess().host);
    Object.assign(late, { scratch, server });
    await finished.finish();
    const deadline = Date.now() + 5_000;
    while (fake.exits.length === 0 && Date.now() < deadline) await Bun.sleep(5);
  } finally {
    console.error = error;
  }
  expect(errors).toEqual(["Late smoke exceeded 0.01 seconds"]);
  expect(events).toEqual(["server.stop(true)"]);
  expect(fake.exits).toEqual([1]);
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function* lines(stream: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of stream) {
    pending += decoder.decode(chunk, { stream: true });
    const parts = pending.split("\n");
    pending = parts.pop()!;
    yield* parts;
  }
}

// A real process: the second SIGINT arrives while the first one's teardown waits for a launch.
const repeatedSignalChild = `
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browserTestRun } from ${JSON.stringify(new URL("./browser-test-run.ts", import.meta.url).pathname)};
const run = browserTestRun("repeated signal");
run.scratch = mkdtempSync(join(tmpdir(), "bun-wasm-browser-test-run-signal-"));
// Stands in for Playwright's detached browser launcher.
const launcher = spawn("sleep", ["120"], { detached: true, stdio: "ignore" });
const browser = { close: () => new Promise(done => { launcher.once("exit", done); launcher.kill("SIGKILL"); }) };
// The launch handshake completes only when the parent says so, after its second signal.
run.browserLaunch = new Promise(resolve => process.stdin.once("data", () => resolve(browser)));
process.once("SIGINT", () => console.log("first signal"));
console.log(JSON.stringify({ scratch: run.scratch, launcher: launcher.pid }));
`;

test("a second SIGINT during a pending launch still closes the launcher, removes scratch and exits 130", async () => {
  const child = Bun.spawn([process.execPath, "-e", repeatedSignalChild], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  const output = lines(child.stdout);
  const started = JSON.parse((await output.next()).value!) as { scratch: string; launcher: number };
  try {
    child.kill("SIGINT");
    expect((await output.next()).value).toBe("first signal");
    child.kill("SIGINT");
    await child.stdin.write("launched\n");
    await child.stdin.flush();
    expect(await child.exited).toBe(130);
    expect(child.signalCode).toBeNull();
    expect(existsSync(started.scratch)).toBe(false);
    expect(alive(started.launcher)).toBe(false);
  } finally {
    child.kill("SIGKILL");
    if (alive(started.launcher)) process.kill(started.launcher, "SIGKILL");
    rmSync(started.scratch, { recursive: true, force: true });
  }
});
