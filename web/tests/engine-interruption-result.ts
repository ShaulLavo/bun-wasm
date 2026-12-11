import assert from "node:assert/strict";
import { defaultInterruptionEngines, interruptionProofs, nativeStopProofNames, type InterruptionEngine } from "./engine-interruption-cases";

type PageResult = Record<string, any>;
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];

/** The URL of the fresh page that runs only the busy-guest stop proofs, after the main page. */
export function busyPhaseUrl(url: string): string { return `${url}${url.includes("?") ? "&" : "?"}phase=busy`; }

/**
 * Runs the main page, then the busy-stop page only after a safe main page. `received` keeps the
 * main result in the live report before the busy page starts. A busy page that never returns
 * keeps the main page's outcomes and fails the gate with its error.
 */
export async function runPhasePages(url: string, run: (target: string) => Promise<PageResult>, beforeBusy: () => void,
  received: (main: PageResult) => void): Promise<PageResult> {
  const main = await run(url);
  received(main);
  if (main.cleanup?.safe !== true) return main;
  beforeBusy();
  try { return mergePhaseResults(main, await run(busyPhaseUrl(url))); }
  catch (error) {
    const busy = error instanceof Error ? error.stack ?? error.message : String(error);
    return { ...main, ok: false, functionalComplete: false, incomplete: true,
      incompleteReason: "The busy-stop page did not return a result.", error: main.error ?? `busy-stop page: ${busy}` };
  }
}

/** One gate result from the main page and the fresh busy-stop page: green only if both are. */
export function mergePhaseResults(main: PageResult, busy: PageResult): PageResult {
  const complete = main.functionalComplete === true && busy.functionalComplete === true;
  return { ...main,
    ok: main.ok === true && busy.ok === true,
    checks: list(main.checks).concat(list(busy.checks)),
    outcomes: list(main.outcomes).concat(list(busy.outcomes)),
    functionalComplete: complete, incomplete: !complete,
    incompleteReason: main.incompleteReason ?? busy.incompleteReason,
    error: main.error ?? busy.error,
    cleanup: { ...main.cleanup, safe: main.cleanup?.safe === true && busy.cleanup?.safe === true,
      activeWorkers: (main.cleanup?.activeWorkers ?? 0) + (busy.cleanup?.activeWorkers ?? 0),
      errors: list(main.cleanup?.errors).concat(list(busy.cleanup?.errors)), busyPage: busy.cleanup },
    unsafeCleanup: main.unsafeCleanup ?? busy.unsafeCleanup,
    pageErrors: list(main.pageErrors).concat(list(busy.pageErrors)),
  };
}

export function assertEngineInterruptionResult(
  result: Record<string, any>,
  benchmark: boolean,
  engines: readonly InterruptionEngine[] = defaultInterruptionEngines,
  pm = false,
): void {
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.cleanup?.safe, true, "page execution quiescence and cleanup");
  // WebDriver JSON cloning represents an absent undefined page field as null.
  assert.equal(result.unsafeCleanup ?? undefined, undefined, "page unsafe cleanup");
  assert.ok(Array.isArray(result.outcomes) && result.outcomes.length > 0, "page functional outcomes");
  assert.ok(result.outcomes.every((outcome: any) => outcome.ok === true && outcome.cleanup?.safe === true), "all page functional cases passed safely");
  assert.deepEqual(result.pageErrors ?? [], [], "page errors");
  const expected = interruptionProofs(engines, pm);
  const identity = (check: { engine: string; route: string; name: string }) => JSON.stringify([check.engine, check.route, check.name]);
  assert.equal(result.checks.length, expected.length, "all selected paired and Browser/Preview1 proofs");
  const nativeStops = engines.reduce((sum, engine) => sum + nativeStopProofNames(engine).length, 0);
  assert.equal(result.checks.filter((check: { route: string }) => check.route === "runtimeProcess").length, 8 * engines.length + nativeStops + 1, "selected new-route proofs");
  assert.deepEqual(result.checks.map(identity).toSorted(), expected.map(identity).toSorted(), "exact selected named proofs");
  assert.equal(new Set(result.checks.map(identity)).size, expected.length, "all named proofs are distinct");
  assert.equal(result.cleanup.activeWorkers, 0, "worker cleanup");
  if (benchmark) assert.equal(result.benchmarks.length, engines.length, "per-engine overhead measurements");
}

