import { expect, test } from "bun:test";
import { apiFailure, approvalFailure, approveAssignedJob, eligibleQueuedJob, type GitHubApi, type Session } from "./policy.ts";

function fixture() {
  const session: Session = { runnerId: 303 };
  const hint = { runId: 202, attempt: 3 };
  const job = { id: 102, run_id: 202, run_attempt: 3, head_sha: "a".repeat(40), status: "in_progress", conclusion: null, runner_id: 303, labels: ["self-hosted", "linux", "x64", "pc", "bun-wasm"] };
  const candidate = { ...job, id: 101, status: "queued", runner_id: 0 };
  const jobs = [candidate, job];
  const repo = { full_name: "ShaulLavo/bun-wasm" };
  const run = { id: 202, run_attempt: 3, event: "pull_request", head_sha: job.head_sha, head_branch: "feature", status: "in_progress", conclusion: null, repository: repo, head_repository: repo, pull_requests: [{ number: 404 }] };
  const otherRun = { ...run, id: 505, run_attempt: 1, head_sha: "b".repeat(40), pull_requests: [{ number: 606 }] };
  const pr = { state: "open", head: { repo, sha: job.head_sha }, base: { repo } };
  const otherPr = { ...pr, head: { repo, sha: otherRun.head_sha } };
  const ref = { ref: "refs/heads/main", object: { type: "commit", sha: job.head_sha } };
  const comparison = {
    url: `https://api.github.com/repos/ShaulLavo/bun-wasm/compare/${job.head_sha}...${"b".repeat(40)}`,
    base_commit: { sha: job.head_sha }, merge_base_commit: { sha: job.head_sha },
    status: "ahead", ahead_by: 1, behind_by: 0, total_commits: 1, commits: [],
  };
  const calls: string[] = [];
  const api: GitHubApi = async path => {
    calls.push(path);
    const inventory = /\/actions\/runs\/(\d+)\/attempts\/(\d+)\/jobs\?per_page=100$/.exec(path);
    if (inventory) {
      const selected = jobs.filter(item => item.run_id === Number(inventory[1]) && item.run_attempt === Number(inventory[2]));
      return structuredClone({ total_count: selected.length, jobs: selected });
    }
    if (path.endsWith(`/actions/jobs/${job.id}`)) return structuredClone(job);
    if (path.endsWith(`/actions/jobs/${candidate.id}`)) return structuredClone(candidate);
    if (path.endsWith("/actions/runs/202")) return structuredClone(run);
    if (path.endsWith("/actions/runs/505")) return structuredClone(otherRun);
    if (path.endsWith("/pulls/404")) return structuredClone(pr);
    if (path.endsWith("/pulls/606")) return structuredClone(otherPr);
    if (path.endsWith("/git/ref/heads/main")) return structuredClone(ref);
    if (path === `${comparison.url.replace("https://api.github.com", "")}?page=2&per_page=1`) return structuredClone(comparison);
    throw new Error("Unexpected API lookup");
  };
  return { session, hint, candidate, job, jobs, run, otherRun, pr, otherPr, ref, comparison, api, calls };
}

function mainFixture() {
  const f = fixture();
  f.run.event = "push";
  f.run.head_branch = "main";
  return f;
}

test("two eligible queued jobs do not reserve assignment order", async () => {
  const f = fixture();
  f.job.status = "queued";
  f.job.runner_id = 0;
  const admission = await eligibleQueuedJob(f.api, f.candidate.id);
  await eligibleQueuedJob(f.api, f.job.id);
  f.job.status = "in_progress";
  f.job.runner_id = f.session.runnerId;
  expect(await approveAssignedJob(f.api, f.session, f.hint)).toEqual({ ...admission, jobId: 102, runnerId: 303 });
  expect(f.candidate.status).toBe("queued");
});

test("actual assignment may belong to another current trusted run", async () => {
  const f = fixture();
  const admission = await eligibleQueuedJob(f.api, f.candidate.id);
  f.job.run_id = f.otherRun.id;
  f.job.run_attempt = f.otherRun.run_attempt;
  f.job.head_sha = f.otherRun.head_sha;
  const assignment = await approveAssignedJob(f.api, f.session, { runId: 505, attempt: 1 });
  expect(assignment).toEqual({ jobId: 102, runId: 505, attempt: 1, headSha: f.otherRun.head_sha, runnerId: 303 });
  expect(assignment.runId).not.toBe(admission.runId);
  expect(f.calls.filter(path => path.includes("/pulls/606"))).toHaveLength(2);
});

test("candidate hints cannot approve an assignment in another run", async () => {
  const f = fixture();
  f.job.run_id = 505;
  f.job.run_attempt = 1;
  f.job.head_sha = f.otherRun.head_sha;
  await expect(approveAssignedJob(f.api, f.session, f.hint)).rejects.toThrow();
});

test("allocation requires a server-validated queued unassigned job", async () => {
  const f = fixture();
  await expect(eligibleQueuedJob(f.api, f.job.id)).rejects.toThrow();
  expect(await eligibleQueuedJob(f.api, f.candidate.id)).toEqual({ jobId: 101, runId: 202, attempt: 3, headSha: f.run.head_sha });
  f.candidate.runner_id = 999;
  await expect(eligibleQueuedJob(f.api, f.candidate.id)).rejects.toThrow();
});

test.each(["pending", "queued"])("workflow %s does not hide a current job assignment", async status => {
  const f = fixture();
  f.run.status = status;
  await eligibleQueuedJob(f.api, f.candidate.id);
  await approveAssignedJob(f.api, f.session, f.hint);
});

for (const changed of ["wrong-runner", "fork-run", "fork-pr-head", "fork-pr-base", "repository", "attempt", "cancel", "conclusion", "stale-head", "event", "non-main-push", "pool", "queued", "completed", "job-conclusion"] as const) test(`rejects ${changed} before approval`, async () => {
  const f = fixture();
  if (changed === "wrong-runner") f.job.runner_id = 999;
  if (changed === "fork-run") f.run.head_repository = { full_name: "fork/bun-wasm" };
  if (changed === "fork-pr-head") f.pr.head.repo = { full_name: "fork/bun-wasm" };
  if (changed === "fork-pr-base") f.pr.base.repo = { full_name: "fork/bun-wasm" };
  if (changed === "repository") f.run.repository = { full_name: "other/repo" };
  if (changed === "attempt") f.run.run_attempt++;
  if (changed === "cancel") f.run.status = "completed";
  if (changed === "conclusion") Object.assign(f.run, { conclusion: "cancelled" });
  if (changed === "stale-head") f.pr.head.sha = "b".repeat(40);
  if (changed === "event") f.run.event = "workflow_dispatch";
  if (changed === "non-main-push") f.run.event = "push";
  if (changed === "pool") f.job.labels = ["bun-wasm"];
  if (changed === "queued") f.job.status = "queued";
  if (changed === "completed") f.job.status = "completed";
  if (changed === "job-conclusion") Object.assign(f.job, { conclusion: "cancelled" });
  const failure = await approveAssignedJob(f.api, f.session, f.hint).then(() => null, approvalFailure);
  const reasons: Record<typeof changed, ReturnType<typeof approvalFailure>["reason"]> = {
    "wrong-runner": "assignment-not-unique-active", "fork-run": "untrusted-run-repository", "fork-pr-head": "untrusted-or-stale-pr",
    "fork-pr-base": "untrusted-or-stale-pr", repository: "untrusted-run-repository", attempt: "stale-job-run", cancel: "stale-job-run",
    conclusion: "stale-job-run", "stale-head": "untrusted-or-stale-pr", event: "ineligible-event", "non-main-push": "ineligible-event",
    pool: "wrong-pool", queued: "assignment-not-unique-active", completed: "assignment-not-unique-active", "job-conclusion": "unbound-assignment",
  };
  const reason = reasons[changed];
  expect(failure).toEqual({ reason, stage: reason === "assignment-not-unique-active" ? "initial-inventory" : "initial-facts" });
});

test.each(["fork", "manual", "non-main", "stale", "cancelled"])("preallocation still rejects %s", async changed => {
  const f = fixture();
  if (changed === "fork") f.run.head_repository = { full_name: "fork/bun-wasm" };
  if (changed === "manual") f.run.event = "workflow_dispatch";
  if (changed === "non-main") f.run.event = "push";
  if (changed === "stale") f.pr.head.sha = "b".repeat(40);
  if (changed === "cancelled") f.run.status = "completed";
  await expect(eligibleQueuedJob(f.api, f.candidate.id)).rejects.toThrow();
});

test("current main push uses the captured server ref without a comparison", async () => {
  const f = mainFixture();
  await eligibleQueuedJob(f.api, f.candidate.id);
  await approveAssignedJob(f.api, f.session, f.hint);
  expect(f.calls.filter(path => path.endsWith("/git/ref/heads/main"))).toHaveLength(3);
  expect(f.calls.some(path => path.includes("/compare/"))).toBe(false);
});

test("main advance before admission still admits and releases an ancestor run", async () => {
  const f = mainFixture();
  f.ref.object.sha = "b".repeat(40);
  const admission = await eligibleQueuedJob(f.api, f.candidate.id);
  expect(await approveAssignedJob(f.api, f.session, f.hint)).toEqual({ ...admission, jobId: f.job.id, runnerId: f.session.runnerId });
  const path = `/repos/ShaulLavo/bun-wasm/compare/${f.run.head_sha}...${f.ref.object.sha}?page=2&per_page=1`;
  expect(f.calls.filter(call => call.includes("/compare/"))).toEqual([path, path, path]);
});

test.each([
  null, {}, { jobs: [], total_count: 1 }, { jobs: [], total_count: "0" },
  { jobs: [], total_count: 101 }, { jobs: [], total_count: 0.5 },
])("incomplete or malformed inventories reject: %j", async inventory => {
  const f = fixture();
  const api: GitHubApi = async path => path.includes("/attempts/") ? inventory : f.api(path);
  const failure = await approveAssignedJob(api, f.session, f.hint).then(() => null, approvalFailure);
  expect(failure).toEqual({ reason: inventory === null ? "invalid-object" : "incomplete-inventory", stage: "initial-inventory" });
});

test.each(["duplicate", "ambiguous", "truncated", "over-limit", "run", "attempt", "runner", "status"] as const)("inventory rejects %s", async changed => {
  const f = fixture();
  let jobs: unknown[] = f.jobs;
  if (changed === "duplicate") jobs = [f.job, f.job];
  if (changed === "ambiguous") f.candidate.runner_id = f.session.runnerId;
  if (changed === "over-limit") jobs = Array.from({ length: 101 }, (_, index) => ({ ...f.candidate, id: index + 1000 })).concat([f.job]);
  if (changed === "run") f.candidate.run_id++;
  if (changed === "attempt") f.candidate.run_attempt++;
  if (changed === "runner") Object.assign(f.candidate, { runner_id: undefined });
  if (changed === "status") Object.assign(f.candidate, { status: undefined });
  const inventory = { total_count: jobs.length + (changed === "truncated" ? 1 : 0), jobs };
  const api: GitHubApi = async path => path.includes("/attempts/") ? inventory : f.api(path);
  const reasons: Record<typeof changed, ReturnType<typeof approvalFailure>["reason"]> = { duplicate: "invalid-inventory", ambiguous: "assignment-not-unique-active", truncated: "incomplete-inventory", "over-limit": "incomplete-inventory", run: "invalid-inventory", attempt: "invalid-inventory", runner: "invalid-inventory-runner", status: "invalid-inventory" };
  expect(await approveAssignedJob(api, f.session, f.hint).then(() => null, approvalFailure)).toEqual({ reason: reasons[changed], stage: "initial-inventory" });
});

test.each(["identity", "head"])("malformed %s retains only its fixed denial code", async changed => {
  const f = fixture();
  if (changed === "identity") f.candidate.id = 0;
  if (changed === "head") f.job.head_sha = f.run.head_sha = "private-invalid-head";
  const reason = changed === "identity" ? "invalid-identity" : "invalid-run-head";
  const stage = changed === "identity" ? "initial-inventory" : "initial-facts";
  expect(await approveAssignedJob(f.api, f.session, f.hint).then(() => null, approvalFailure)).toEqual({ reason, stage });
});

test.each(["runner", "cancel", "attempt", "head", "trust", "inventory", "replacement"] as const)("fresh release recheck rejects changed %s", async changed => {
  const f = fixture();
  let inventories = 0;
  let exactJobs = 0;
  const api: GitHubApi = async path => {
    if (path.includes("/attempts/")) inventories++;
    if (path.endsWith("/actions/jobs/102")) exactJobs++;
    if (inventories === 2 && changed === "inventory") f.candidate.runner_id = f.session.runnerId;
    if (inventories === 2 && changed === "replacement") Object.assign(f.candidate, { runner_id: 303, status: "in_progress" });
    if (inventories === 2 && changed === "replacement") f.job.runner_id = 999;
    if (exactJobs === 2 && changed === "runner") f.job.runner_id = 999;
    if (exactJobs === 2 && changed === "cancel") f.run.status = "completed";
    if (exactJobs === 2 && changed === "attempt") f.run.run_attempt++;
    if (exactJobs === 2 && changed === "head") Object.assign(f.job, { head_sha: "b".repeat(40) });
    if (exactJobs === 2 && changed === "head") f.run.head_sha = f.pr.head.sha = f.job.head_sha;
    if (exactJobs === 2 && changed === "trust") f.pr.head.repo = { full_name: "fork/bun-wasm" };
    return f.api(path);
  };
  const failure = await approveAssignedJob(api, f.session, f.hint).then(() => null, approvalFailure);
  const reasons: Record<typeof changed, ReturnType<typeof approvalFailure>["reason"]> = { runner: "unbound-assignment", cancel: "stale-job-run", attempt: "stale-job-run", head: "changed-head", trust: "untrusted-or-stale-pr", inventory: "assignment-not-unique-active", replacement: "changed-assignment" };
  const stage = changed === "inventory" ? "fresh-inventory" : changed === "replacement" ? "fresh-assignment" : changed === "head" ? "fresh-head" : "fresh-facts";
  expect(failure).toEqual({ reason: reasons[changed], stage });
});

test.each(["current", "ancestor"])("fresh release recheck proves main ancestry after %s ref movement", async initial => {
  const f = mainFixture();
  if (initial === "ancestor") f.ref.object.sha = "b".repeat(40);
  let refs = 0;
  const api: GitHubApi = async path => {
    if (path.endsWith("/git/ref/heads/main") && ++refs === 2) {
      f.ref.object.sha = "c".repeat(40);
      f.comparison.url = `https://api.github.com/repos/ShaulLavo/bun-wasm/compare/${f.run.head_sha}...${f.ref.object.sha}`;
      f.comparison.ahead_by = f.comparison.total_commits = 2;
    }
    return f.api(path);
  };
  expect((await approveAssignedJob(api, f.session, f.hint)).headSha).toBe(f.run.head_sha);
  const heads = initial === "ancestor" ? ["b", "c"] : ["c"];
  expect(f.calls.filter(path => path.includes("/compare/"))).toEqual(heads.map(sha => `/repos/ShaulLavo/bun-wasm/compare/${f.run.head_sha}...${sha.repeat(40)}?page=2&per_page=1`));
});

for (const phase of ["queued", "initial", "fresh"] as const) {
  test.each([
    "behind", "diverged", "identical", "unknown-status", "foreign-url", "reversed-url", "wrong-target", "wrong-base", "unrelated-history",
    "missing-base", "missing-merge-base", "missing-ahead", "string-ahead", "zero-ahead", "negative-ahead", "fractional-ahead", "unsafe-ahead",
    "nonzero-behind", "missing-behind", "string-behind", "wrong-total", "missing-total", "string-total", "null", "array", "empty",
  ] as const)(`${phase} rejects invalid main ancestry proof: %s`, async changed => {
    const f = mainFixture();
    f.ref.object.sha = "b".repeat(40);
    let comparisons = 0;
    const api: GitHubApi = async path => {
      if (!path.includes("/compare/") || ++comparisons !== (phase === "fresh" ? 2 : 1)) return f.api(path);
      if (changed === "null") return null;
      if (changed === "array") return [];
      if (changed === "empty") return {};
      if (changed === "behind" || changed === "diverged" || changed === "identical") f.comparison.status = changed;
      if (changed === "unknown-status") f.comparison.status = "unknown";
      if (changed === "foreign-url") f.comparison.url = f.comparison.url.replace("ShaulLavo", "fork");
      if (changed === "reversed-url") f.comparison.url = `https://api.github.com/repos/ShaulLavo/bun-wasm/compare/${f.ref.object.sha}...${f.run.head_sha}`;
      if (changed === "wrong-target") f.comparison.url = f.comparison.url.replace("b".repeat(40), "c".repeat(40));
      if (changed === "wrong-base") f.comparison.base_commit.sha = "c".repeat(40);
      if (changed === "unrelated-history") f.comparison.merge_base_commit.sha = "c".repeat(40);
      if (changed === "missing-base") Object.assign(f.comparison, { base_commit: undefined });
      if (changed === "missing-merge-base") Object.assign(f.comparison, { merge_base_commit: undefined });
      if (changed === "missing-ahead") Object.assign(f.comparison, { ahead_by: undefined });
      if (changed === "string-ahead") Object.assign(f.comparison, { ahead_by: "1" });
      if (changed === "zero-ahead") f.comparison.ahead_by = 0;
      if (changed === "negative-ahead") f.comparison.ahead_by = -1;
      if (changed === "fractional-ahead") f.comparison.ahead_by = 1.5;
      if (changed === "unsafe-ahead") f.comparison.ahead_by = Number.MAX_SAFE_INTEGER + 1;
      if (changed === "nonzero-behind") f.comparison.behind_by = 1;
      if (changed === "missing-behind") Object.assign(f.comparison, { behind_by: undefined });
      if (changed === "string-behind") Object.assign(f.comparison, { behind_by: "0" });
      if (changed === "wrong-total") f.comparison.total_commits = 2;
      if (changed === "missing-total") Object.assign(f.comparison, { total_commits: undefined });
      if (changed === "string-total") Object.assign(f.comparison, { total_commits: "1" });
      return structuredClone(f.comparison);
    };
    const approval = phase === "queued" ? eligibleQueuedJob(api, f.candidate.id) : approveAssignedJob(api, f.session, f.hint);
    await expect(approval).rejects.toThrow();
    expect(comparisons).toBe(phase === "fresh" ? 2 : 1);
  });

  test.each(["ref", "type", "sha", "missing-sha", "missing-object"])(`${phase} rejects malformed main ref: %s`, async changed => {
    const f = mainFixture();
    let refs = 0;
    const api: GitHubApi = async path => {
      if (!path.endsWith("/git/ref/heads/main") || ++refs !== (phase === "fresh" ? 2 : 1)) return f.api(path);
      if (changed === "ref") f.ref.ref = "refs/heads/other";
      if (changed === "type") f.ref.object.type = "tag";
      if (changed === "sha") f.ref.object.sha = "main";
      if (changed === "missing-sha") Object.assign(f.ref.object, { sha: undefined });
      if (changed === "missing-object") Object.assign(f.ref, { object: undefined });
      return f.api(path);
    };
    await expect(phase === "queued" ? eligibleQueuedJob(api, f.candidate.id) : approveAssignedJob(api, f.session, f.hint)).rejects.toThrow();
  });

  test.each(["main-ref", "main-compare"] as const)(`${phase} fails closed on %s API uncertainty`, async operation => {
    const f = mainFixture();
    f.ref.object.sha = "b".repeat(40);
    let reads = 0;
    const api: GitHubApi = async path => {
      const selected = operation === "main-ref" ? path.endsWith("/git/ref/heads/main") : path.includes("/compare/");
      if (selected && ++reads === (phase === "fresh" ? 2 : 1)) throw apiFailure("api-request-failed");
      return f.api(path);
    };
    const approval = phase === "queued" ? eligibleQueuedJob(api, f.candidate.id) : approveAssignedJob(api, f.session, f.hint);
    expect(await approval.then(() => null, approvalFailure)).toEqual({ reason: "api-request-failed", stage: `${phase}-${operation}-api` });
  });
}

test.each(["runner", "cancel", "conclusion", "attempt", "head", "fork", "repository", "manual", "non-main", "pool"] as const)("fresh main ancestry cannot hide changed %s", async changed => {
  const f = mainFixture();
  f.ref.object.sha = "b".repeat(40);
  let jobs = 0;
  const api: GitHubApi = async path => {
    if (!path.endsWith("/actions/jobs/102") || ++jobs !== 2) return f.api(path);
    if (changed === "runner") f.job.runner_id = 999;
    if (changed === "cancel") f.run.status = "completed";
    if (changed === "conclusion") Object.assign(f.run, { conclusion: "cancelled" });
    if (changed === "attempt") f.job.run_attempt = ++f.run.run_attempt;
    if (changed === "head") f.job.head_sha = f.run.head_sha = f.comparison.base_commit.sha = f.comparison.merge_base_commit.sha = "c".repeat(40);
    if (changed === "head") f.comparison.url = `https://api.github.com/repos/ShaulLavo/bun-wasm/compare/${f.run.head_sha}...${f.ref.object.sha}`;
    if (changed === "fork") f.run.head_repository = { full_name: "fork/bun-wasm" };
    if (changed === "repository") f.run.repository = { full_name: "other/repo" };
    if (changed === "manual") f.run.event = "workflow_dispatch";
    if (changed === "non-main") f.run.head_branch = "feature";
    if (changed === "pool") f.job.labels = ["bun-wasm"];
    return f.api(path);
  };
  const reasons: Record<typeof changed, ReturnType<typeof approvalFailure>["reason"]> = {
    runner: "unbound-assignment", cancel: "stale-job-run", conclusion: "stale-job-run", attempt: "unbound-assignment", head: "changed-head",
    fork: "untrusted-run-repository", repository: "untrusted-run-repository", manual: "ineligible-event", "non-main": "ineligible-event", pool: "wrong-pool",
  };
  expect(await approveAssignedJob(api, f.session, f.hint).then(() => null, approvalFailure)).toEqual({ reason: reasons[changed], stage: changed === "head" ? "fresh-head" : "fresh-facts" });
});

test("lookup is bounded and API uncertainty rejects", async () => {
  const f = fixture();
  await approveAssignedJob(f.api, f.session, f.hint);
  expect(f.calls).toHaveLength(8);
  await expect(approveAssignedJob(async () => { throw new Error("offline"); }, f.session, f.hint)).rejects.toThrow();
});
