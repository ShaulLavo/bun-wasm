import assert from "node:assert/strict";
import { defaultInterruptionEngines, interruptionProofs, nativeStopProofNames, type FunctionalCaseOutcome, type InterruptionEngine } from "./engine-interruption-cases";

/** One named proof the page reports as run. */
interface PageCheck { engine: string; route: string; name: string }
/**
 * The page's published `engineInterruptionResult` after JSON transport. Every field is optional:
 * admission must reject a page that omits one rather than trust its shape.
 */
export interface PageResult {
  ok?: boolean;
  checks?: PageCheck[];
  outcomes?: Partial<FunctionalCaseOutcome>[];
  benchmarks?: unknown[];
  functionalComplete?: boolean;
  incomplete?: boolean;
  incompleteReason?: string;
  error?: string;
  cleanup?: { safe?: boolean; activeWorkers?: number; errors?: unknown; [resource: string]: unknown };
  /** WebDriver JSON cloning turns an absent field into null. */
  unsafeCleanup?: string | null;
  pageErrors?: unknown;
  [field: string]: unknown;
}
/** A transported list field, or empty when the page omitted or mangled it. */
function list<T>(value: T[] | undefined): T[];
function list(value: unknown): unknown[];
function list(value: unknown): unknown[] { return Array.isArray(value) ? value : []; }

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
  result: PageResult,
  benchmark: boolean,
  engines: readonly InterruptionEngine[] = defaultInterruptionEngines,
  pm = false,
): void {
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.cleanup?.safe, true, "page execution quiescence and cleanup");
  // WebDriver JSON cloning represents an absent undefined page field as null.
  assert.equal(result.unsafeCleanup ?? undefined, undefined, "page unsafe cleanup");
  assert.ok(Array.isArray(result.outcomes) && result.outcomes.length > 0, "page functional outcomes");
  assert.ok(result.outcomes.every(outcome => outcome.ok === true && outcome.cleanup?.safe === true), "all page functional cases passed safely");
  assert.deepEqual(result.pageErrors ?? [], [], "page errors");
  const expected = interruptionProofs(engines, pm);
  const identity = (check: { engine: string; route: string; name: string }) => JSON.stringify([check.engine, check.route, check.name]);
  const checks = result.checks ?? [];
  assert.equal(checks.length, expected.length, "all selected paired and Browser/Preview1 proofs");
  const nativeStops = engines.reduce((sum, engine) => sum + nativeStopProofNames(engine).length, 0);
  assert.equal(checks.filter(check => check.route === "runtimeProcess").length, 8 * engines.length + nativeStops + 1, "selected new-route proofs");
  assert.deepEqual(checks.map(identity).toSorted(), expected.map(identity).toSorted(), "exact selected named proofs");
  assert.equal(new Set(checks.map(identity)).size, expected.length, "all named proofs are distinct");
  assert.equal(result.cleanup?.activeWorkers, 0, "worker cleanup");
  if (benchmark) assert.equal(result.benchmarks?.length, engines.length, "per-engine overhead measurements");
}

