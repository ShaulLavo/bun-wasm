import { expect, setSystemTime, test } from "bun:test";
import { ObservationTimeout } from "../../scripts/goals-matrix/playground.ts";
import { pollPage } from "./page-poll";

type PollPage = Parameters<typeof pollPage>[0];

/** A page whose evaluate runs the predicate here, as Playwright's evaluate awaits it in the page. */
const page = { evaluate: async (predicate: (arg: unknown) => unknown, arg: unknown) => await predicate(arg) } as unknown as PollPage;

/** A page whose evaluations first fail with each of `errors`, then run the predicate. */
function failingFirst(...errors: Error[]): { page: PollPage; calls: () => number } {
  let calls = 0;
  const evaluate = async (predicate: (arg: unknown) => unknown, arg: unknown) => {
    const error = errors[calls++];
    if (error) throw error;
    return await predicate(arg);
  };
  return { page: { evaluate } as unknown as PollPage, calls: () => calls };
}

test("waits until an async predicate resolves truthy, and returns that value", async () => {
  let calls = 0;
  const value = await pollPage(page, async (step: number) => ++calls >= 3 && calls * step, 10, { timeout: 5_000 });
  expect(value).toBe(30);
  expect(calls).toBe(3);
});

/**
 * A page on a controlled clock: each evaluation returns the next of `values` and takes `step` ms.
 * It records the clock when each evaluation is dispatched.
 */
function clocked(step: number, values: readonly unknown[]): { page: PollPage; dispatched: number[] } {
  let now = 1_000_000;
  setSystemTime(now);
  const dispatched: number[] = [];
  const evaluate = async () => {
    dispatched.push(now - 1_000_000);
    const value = values[dispatched.length - 1];
    now += step;
    setSystemTime(now);
    return value;
  };
  return { page: { evaluate } as unknown as PollPage, dispatched };
}

async function onClock(run: () => Promise<void>): Promise<void> {
  try { await run(); } finally { setSystemTime(); }
}

test("a falsy predicate fails at the deadline with its last accepted value, and nothing is evaluated after it", () => onClock(async () => {
  // Evaluations start at 0, 40 and 80 ms. The third settles at 120 ms, after the 100 ms deadline,
  // so its truthy value is not accepted, and no fourth evaluation starts.
  const { page: slow, dispatched } = clocked(40, [false, 0, "late"]);
  const poll = pollPage(slow, () => undefined, undefined, { timeout: 100 });
  await expect(poll).rejects.toBeInstanceOf(ObservationTimeout);
  await expect(poll).rejects.toThrow("Timed out after 100 ms; last observation: 0");
  expect(dispatched).toEqual([0, 40, 80]);
}));

test("the timeout error serializes an empty string as the last value", () => onClock(async () => {
  const { page: slow, dispatched } = clocked(60, ["", "late"]);
  await expect(pollPage(slow, () => undefined, undefined, { timeout: 100 })).rejects.toThrow('last observation: ""');
  expect(dispatched).toEqual([0, 60]);
}));

test("an evaluation still pending at the deadline fails the poll", async () => {
  await expect(pollPage(page, () => new Promise<boolean>(() => {}), undefined, { timeout: 50 })).rejects.toBeInstanceOf(ObservationTimeout);
});

test("a navigation that replaces the document keeps polling in the new one", async () => {
  // Playwright 1.64's messages: Chromium and Firefox end with a period, WebKit does not.
  const navigated = failingFirst(
    new Error("evaluate: Execution context was destroyed, most likely because of a navigation."),
    new Error("evaluate: Execution context was destroyed, most likely because of a navigation"),
  );
  expect(await pollPage(navigated.page, async () => "ready", undefined, { timeout: 5_000 })).toBe("ready");
  expect(navigated.calls()).toBe(3);
});

test("a predicate error that only resembles the navigation error fails the poll at once", async () => {
  const lookalikes = [
    "evaluate: Error: Execution context was destroyed by the test predicate",
    // A predicate rejecting with Playwright's own text, as Chromium reports it: prefix, name and stack.
    "evaluate: Error: Execution context was destroyed, most likely because of a navigation\n    at eval (eval at evaluate (:370:30), <anonymous>:3:15)",
    "evaluate: \"Execution context was destroyed, most likely because of a navigation\"",
  ];
  for (const message of lookalikes) {
    const thrown = failingFirst(new Error(message));
    await expect(pollPage(thrown.page, async () => "ready", undefined, { timeout: 5_000 })).rejects.toThrow(message);
    expect(thrown.calls()).toBe(1);
  }
});

test("a closed page ends the poll at once", async () => {
  const closed = failingFirst(new Error("page.evaluate: Target page, context or browser has been closed"));
  await expect(pollPage(closed.page, async () => "ready", undefined, { timeout: 5_000 })).rejects.toThrow("has been closed");
  expect(closed.calls()).toBe(1);
});

test("a predicate that throws fails the poll at once", async () => {
  let calls = 0;
  await expect(pollPage(page, async () => { calls++; throw new Error("escaped"); }, undefined, { timeout: 5_000 })).rejects.toThrow("escaped");
  expect(calls).toBe(1);
});
