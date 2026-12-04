import { execFileSync } from "node:child_process";
import { verifiedCheckManifestsAt } from "./ci-check-inputs";
import { changedPaths } from "./ci-changes";
import { coverageBatches, parseBrowserGuestSelection, type BrowserGuestSelection } from "./browser-guest-catalogue";
import { selectBrowserGuestCoverage, type CoverageManifestSnapshot } from "./browser-guest-selection";
import { namedCheckBatches } from "./test-checks";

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
    case "11-workspace-owner": return "storage";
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

function batchBudget(name: string) {
  const group = groupForBatch(name);
  return name.startsWith("2")
    ? { name, group, jobSeconds: 3600, commandSeconds: 3240 }
    : { name, group, jobSeconds: 600, commandSeconds: 900 };
}

function browserGuestMatrix(names: readonly string[]) {
  const shards = Map.groupBy(names.map(batchBudget), batch => shardForBatch(batch.name));
  const include = Array.from(shards, ([shard, batches]) => {
    const groups = Map.groupBy(batches, batch => batch.group);
    const timeoutSeconds = Math.max(...Array.from(groups.values(), group => group.reduce((sum, batch) => sum + batch.jobSeconds, 0)));
    const timeoutMinutes = Math.min(360, Math.max(20, Math.ceil(timeoutSeconds / 60)));
    return ["chromium", "webkit"].map(browser => ({ browser, batch: shard, batches, timeoutMinutes }));
  }).flat();
  return { include };
}

export function browserCoverageOutputs(selection: BrowserGuestSelection): string {
  const selected = new Set<string>(selection.map(item => coverageBatches[item.owner]));
  const batches = namedCheckBatches("browser-guest").filter(batch => !Object.values(coverageBatches).some(name => name === batch.name) || selected.has(batch.name));
  return [`matrix=${JSON.stringify(browserGuestMatrix(batches.map(batch => batch.name)))}`, `selection=${JSON.stringify(selection)}`,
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
