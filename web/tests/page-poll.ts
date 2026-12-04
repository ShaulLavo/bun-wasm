import type { Page } from "playwright";

type PollOptions = { readonly timeout: number; readonly interval?: number };

/**
 * Evaluates `predicate` in the page until it returns a truthy value, and returns that value.
 *
 * Use it for a predicate that must await something in the page. Playwright's `waitForFunction`
 * does not await the predicate's result: the returned Promise is truthy, so an async predicate
 * ends the wait after one evaluation whatever it resolves to. `evaluate` awaits it. A predicate
 * that throws fails the poll at once.
 */
export async function pollPage<R, Arg>(
  page: Pick<Page, "evaluate">,
  predicate: (arg: Arg) => R | Promise<R>,
  arg: Arg,
  { timeout, interval = 100 }: PollOptions,
): Promise<R> {
  const deadline = Date.now() + timeout;
  for (;;) {
    // `arg` is a plain serializable value, which Playwright passes to the predicate unchanged;
    // its types unwrap element handles, which no caller passes here.
    const value = await beforeDeadline(page.evaluate(predicate as (arg: unknown) => R | Promise<R>, arg), deadline, timeout);
    if (value) return value;
    if (Date.now() >= deadline) throw new Error(`pollPage: the predicate stayed falsy for ${timeout} ms`);
    await new Promise(resolve => setTimeout(resolve, interval));
  }
}

/** `evaluation`, or a timeout error if it is still pending at `deadline`. */
async function beforeDeadline<T>(evaluation: Promise<T>, deadline: number, timeout: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  // An evaluation abandoned at the deadline may still reject later, when the page closes.
  evaluation.catch(() => {});
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`pollPage: an evaluation was still pending after ${timeout} ms`)), Math.max(0, deadline - Date.now()));
  });
  try {
    return await Promise.race([evaluation, expired]);
  } finally {
    clearTimeout(timer);
  }
}
