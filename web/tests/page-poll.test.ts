import { expect, test } from "bun:test";
import { pollPage } from "./page-poll";

/** A page whose evaluate runs the predicate here, as Playwright's evaluate awaits it in the page. */
const page = { evaluate: async (predicate: (arg: unknown) => unknown, arg: unknown) => await predicate(arg) } as unknown as Parameters<typeof pollPage>[0];

test("waits until an async predicate resolves truthy, and returns that value", async () => {
  let calls = 0;
  const value = await pollPage(page, async (step: number) => ++calls >= 3 && calls * step, 10, { timeout: 5_000, interval: 1 });
  expect(value).toBe(30);
  expect(calls).toBe(3);
});

test("a predicate that stays falsy fails at the timeout", async () => {
  await expect(pollPage(page, async () => false, undefined, { timeout: 50, interval: 1 })).rejects.toThrow("stayed falsy for 50 ms");
});

test("an evaluation still pending at the deadline fails the poll", async () => {
  await expect(pollPage(page, () => new Promise<boolean>(() => {}), undefined, { timeout: 50 })).rejects.toThrow("still pending after 50 ms");
});

test("a predicate that throws fails the poll at once", async () => {
  let calls = 0;
  await expect(pollPage(page, async () => { calls++; throw new Error("escaped"); }, undefined, { timeout: 5_000 })).rejects.toThrow("escaped");
  expect(calls).toBe(1);
});
