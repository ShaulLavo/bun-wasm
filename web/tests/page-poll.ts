import type { Page } from "playwright";
import { until } from "../../scripts/goals-matrix/playground.ts";

/**
 * Playwright's whole message when a navigation replaced the document an evaluation ran in. It
 * ends with a period in Chromium and Firefox, and without one in WebKit. A predicate's own error
 * reaches Node with its text after the same `evaluate: ` prefix, so only the whole message counts.
 */
const CONTEXT_REPLACED = /^evaluate: Execution context was destroyed, most likely because of a navigation\.?$/;

/**
 * Evaluates `predicate` in the page until it returns a truthy value, and returns that value.
 *
 * Use it for a predicate that must await something in the page. Playwright's `waitForFunction`
 * does not await the predicate's result: the returned Promise is truthy, so an async predicate
 * ends the wait after one evaluation whatever it resolves to. `evaluate` awaits it.
 *
 * The deadline and polling are `until`'s: nothing is dispatched or accepted after the deadline,
 * and the timeout error carries the last value. A navigation that replaces the page's document
 * counts as one falsy result, so polling goes on in the new document. A closed page or a
 * predicate that throws ends the poll at once.
 */
export async function pollPage<R, Arg>(
  page: Pick<Page, "evaluate">,
  predicate: (arg: Arg) => R | Promise<R>,
  arg: Arg,
  { timeout }: { readonly timeout: number },
): Promise<R> {
  return until(() => evaluateOnce(page, predicate, arg), (value): value is R => Boolean(value), timeout);
}

/** One evaluation, or `undefined` when a navigation replaced the document it ran in. */
async function evaluateOnce<R, Arg>(page: Pick<Page, "evaluate">, predicate: (arg: Arg) => R | Promise<R>, arg: Arg): Promise<R | undefined> {
  try {
    // `arg` is a plain serializable value, which Playwright passes to the predicate unchanged;
    // its types unwrap element handles, which no caller passes here.
    return await page.evaluate(predicate as (arg: unknown) => R | Promise<R>, arg);
  } catch (error) {
    if (error instanceof Error && CONTEXT_REPLACED.test(error.message)) return undefined;
    throw error;
  }
}
