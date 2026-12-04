import { expect, test } from "bun:test";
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

test("a predicate that stays falsy fails at the timeout and reports its last value", async () => {
  const zero = pollPage(page, async () => 0, undefined, { timeout: 50 });
  await expect(zero).rejects.toBeInstanceOf(ObservationTimeout);
  await expect(zero).rejects.toThrow("Timed out after 50 ms; last observation: 0");
  await expect(pollPage(page, async () => "", undefined, { timeout: 50 })).rejects.toThrow('last observation: ""');
});

test("an evaluation still pending at the deadline fails the poll", async () => {
  await expect(pollPage(page, () => new Promise<boolean>(() => {}), undefined, { timeout: 50 })).rejects.toBeInstanceOf(ObservationTimeout);
});

test("nothing dispatched after the deadline is accepted", async () => {
  // Truthy only when evaluated after the poll's deadline, which a poller must never do.
  const late = Date.now() + 220;
  await expect(pollPage(page, async () => Date.now() >= late, undefined, { timeout: 200 })).rejects.toBeInstanceOf(ObservationTimeout);
});

test("a navigation that replaces the document keeps polling in the new one", async () => {
  const navigated = failingFirst(new Error("page.evaluate: Execution context was destroyed, most likely because of a navigation"));
  expect(await pollPage(navigated.page, async () => "ready", undefined, { timeout: 5_000 })).toBe("ready");
  expect(navigated.calls()).toBe(2);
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
