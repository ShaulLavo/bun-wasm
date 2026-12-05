import { execFileSync } from "node:child_process";
import { verifiedCheckManifestsAt } from "./ci-check-inputs";
import { changedPaths } from "./ci-changes";
import { coverageBatches, parseBrowserGuestSelection, type BrowserGuestSelection } from "./browser-guest-catalogue";
import { selectBrowserGuestCoverage, type CoverageManifestSnapshot } from "./browser-guest-selection";
import { namedCheckBatches } from "./test-checks";
import { browserGuestSeconds } from "./browser-guest-seconds";

function git(args: readonly string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", timeout: 5_000 }).trim();
}
export function browserCoverageSnapshot(ref: string, role: CoverageManifestSnapshot["role"], cwd = process.cwd()): CoverageManifestSnapshot {
  if (!/^[a-f0-9]{40}$/.test(ref)) throw new Error("Expected full coverage snapshot commit");
  if (/^0+$/.test(ref)) return { ref, role, manifests: [] };
  const manifests = verifiedCheckManifestsAt(ref, cwd);
  return { ref, role, manifests };
}
export function selectCiBrowserCoverage(base: string, head: string, options: { pullRequest: boolean; full: boolean }): BrowserGuestSelection {
  const ancestor = options.pullRequest && !/^0+$/.test(base) ? git(["merge-base", base, head], process.cwd()) : base;
  return selectBrowserGuestCoverage({ changedPaths: changedPaths(base, head, options.pullRequest), full: options.full,
    snapshots: [browserCoverageSnapshot(base, "base"), browserCoverageSnapshot(head, "head"), browserCoverageSnapshot(ancestor, "merge-ancestor")] });
}

function groupForBatch(name: string): string {
  switch (name) {
    case "10-storage":
    case "11-multitab": return "storage";
    case "21-subprocess-aliases":
    case "23-engine-interruption": return "runtime";
    case "12-playground-demos":
    case "20-installer-links":
    case "22-preview-websocket-headers":
    case "24-worker-modules":
    case "25-terminal-stdin":
    case "26-tools-integrity":
    case "default": return "playground";
    default: return name;
  }
}

function shardForBatch(name: string): string {
  const group = groupForBatch(name);
  return group === "runtime" || group === "playground" ? "suite" : group;
}

/** A batch may take twice its measured time: a 40% slower runner times the ~1.3x spread between main runs. */
const HEADROOM = 2;
/** The least a batch gets, for browser launch and the first site load on a cold runner. */
const MIN_BATCH_SECONDS = 120;
/** Job setup before the first batch and diagnostics after the last; measured setup is 50-105 s. */
const JOB_OVERHEAD_SECONDS = 900;
/**
 * Storage-only steps after the batches, at their own limits (ci.yml): two artifact downloads of
 * five minutes each, a one-minute step that verifies the browser program and installs the transfer
 * fixture, then the source-cache and transfer checks (300 s and 120 s per browser), which the
 * Chromium job runs for Chromium and Firefox.
 */
const STORAGE_STEPS_SECONDS = 2 * 300 + 60 + 2 * (300 + 120);
/** GitHub's longest job timeout. */
const MAX_JOB_MINUTES = 360;

/** A batch's deadline: its checks' measured seconds, with headroom for a slow runner. */
export function batchSeconds(paths: readonly string[], measured: Readonly<Record<string, number>> = browserGuestSeconds): number {
  const total = paths.reduce((sum, path) => {
    const seconds = measured[path];
    if (seconds === undefined) throw new Error(`Missing measured seconds for browser-guest check ${path}: add it to scripts/browser-guest-seconds.ts`);
    return sum + seconds;
  }, 0);
  return Math.max(MIN_BATCH_SECONDS, Math.ceil(HEADROOM * total));
}

/** Each group runs its batches one after another, and a job's groups run side by side. */
export function browserGuestMatrix(batches: readonly { name: string; paths: readonly string[] }[], measured: Readonly<Record<string, number>> = browserGuestSeconds) {
  const entries = batches.map(batch => ({ name: batch.name, group: groupForBatch(batch.name), seconds: batchSeconds(batch.paths, measured) }));
  const shards = Map.groupBy(entries, batch => shardForBatch(batch.name));
  const include = Array.from(shards, ([shard, batches]) => {
    const groups = Map.groupBy(batches, batch => batch.group);
    const longest = Math.max(...Array.from(groups.values(), group => group.reduce((sum, batch) => sum + batch.seconds, 0)));
    const steps = shard === "storage" ? STORAGE_STEPS_SECONDS : 0;
    const timeoutMinutes = Math.min(MAX_JOB_MINUTES, Math.ceil((JOB_OVERHEAD_SECONDS + longest + steps) / 60));
    return ["chromium", "webkit"].map(browser => ({ browser, batch: shard, batches, timeoutMinutes }));
  }).flat();
  return { include };
}

export function browserCoverageOutputs(selection: BrowserGuestSelection): string {
  const selected = new Set<string>(selection.map(item => coverageBatches[item.owner]));
  const batches = namedCheckBatches("browser-guest").filter(batch => !Object.values(coverageBatches).some(name => name === batch.name) || selected.has(batch.name));
  return [`matrix=${JSON.stringify(browserGuestMatrix(batches))}`, `selection=${JSON.stringify(selection)}`,
    `needed=${selection.length > 0}`, `jsc=${selection.some(item => item.engines.includes("jsc"))}`].join("\n");
}
if (import.meta.main) {
  const [base, head] = process.argv.slice(2);
  if (!base || !head) throw new Error("Usage: ci-browser-coverage.ts <base-sha> <head-sha>");
  const cumulative = process.env.BROWSER_COVERAGE_SELECTION;
  if (process.env.GITHUB_EVENT_NAME === "push" && process.env.GITHUB_REF === "refs/heads/main" && !cumulative) throw new Error("Missing cumulative browser selection");
  console.log(browserCoverageOutputs(cumulative ? parseBrowserGuestSelection(JSON.parse(cumulative)) : selectCiBrowserCoverage(base, head, {
    pullRequest: process.env.GITHUB_EVENT_NAME === "pull_request", full: process.env.BROWSER_COVERAGE_FULL === "true" || process.env.GITHUB_EVENT_NAME === "workflow_dispatch",
  })));
}
