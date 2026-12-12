import { expandedCiWorkflow } from "./fixtures/ci-jsc-workflow";
import { expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { captureObjects } from "./ci-sccache-cache";

// Tests here start real processes or browsers. The limit only catches a hang.
setDefaultTimeout(120_000);

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected YAML object");
  return Object.fromEntries(Object.entries(value));
}

function steps(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new Error("Expected YAML steps");
  return value.map(record);
}

const github = resolve(import.meta.dir, "../.github");
const files = Array.from(new Bun.Glob("**/*").scanSync({ cwd: github })).filter(file => /^(?:workflows\/[^/]+|actions\/.+\/action)\.ya?ml$/.test(file)).toSorted();
const groups = files.flatMap(file => {
  const document = record(Bun.YAML.parse(readFileSync(resolve(github, file), "utf8")));
  if (document.runs) return [{ file, job: "composite", steps: steps(record(document.runs).steps) }];
  return Object.entries(record(document.jobs)).map(([job, value]) => ({ file, job, steps: steps(record(value).steps) }));
});
const caches = groups.flatMap(group => group.steps.filter(step => /^actions\/cache(?:\/|@)/.test(String(step.uses))).map(step => ({ ...group, step, label: String(step.name ?? step.id ?? step.uses) })));
const expandedJobs = record(record(Bun.YAML.parse(expandedCiWorkflow())).jobs);
const jobSteps = (id: string) => steps(record(expandedJobs[id]).steps);
const writers = caches.filter(({ step }) => step.uses !== "actions/cache/restore@v4");

function allows(step: Record<string, unknown>, event: string, ref: string, hit = "false", changed = "true"): boolean {
  const values: Record<string, string> = { "github.event_name": event, "github.ref": ref, "inputs.cache-hit": hit, "inputs.sysroot": "build", "inputs.shared-native": "true", "inputs.jsc": "true", "inputs.mode": "native", "inputs.cargo-matched": "", "steps.native-seed.outputs.cargo-matched": "", "steps.budget.outputs.fits": "true", "steps.publish.outcome": "success" };
  // A YAML boolean such as `if: false` keeps its value; a missing condition always runs.
  const condition: unknown = step.if ?? "true";
  const expression = (typeof condition === "string" ? condition : JSON.stringify(condition)).replace(/^\$\{\{\s*|\s*\}\}$/g, "")
    .replace(/success\(\)/g, "true").replace(/cancelled\(\)/g, "false")
    .replace(/(?:github|steps|needs|inputs)\.[\w.-]+/g, name => {
      if (name in values) return JSON.stringify(values[name]);
      if (name.endsWith(".cache-hit") || name.endsWith(".legacy-hit")) return JSON.stringify(hit);
      if (name.endsWith(".cache-matched-key")) return JSON.stringify("");
      if (name.endsWith(".changed")) return JSON.stringify(changed);
      if (name.endsWith(".tls-sha256")) return JSON.stringify("a".repeat(64));
      if (name.startsWith("needs.selection.outputs.") || name.endsWith("-ready")) return JSON.stringify("true");
      throw new Error(`Missing condition input ${name}`);
    });
  const result: unknown = new Function(`return (${expression})`)();
  if (typeof result !== "boolean") throw new Error("Cache condition must return a boolean");
  return result;
}

test("cache audit includes every local workflow and composite writer", () => {
  expect(files).toContain("workflows/ci.yml");
  for (const file of ["actions/rust-build-cache/action.yml", "actions/browser-deps/action.yml", "actions/save-release-downloads/action.yml", "actions/save-rust-build-cache/action.yml"]) {
    expect(files).toContain(file);
  }
  expect(writers.length).toBeGreaterThan(20);
});

test.each(writers)("$file $job $label saves only reusable main caches", ({ file, step }) => {
  expect(step.uses).toBe("actions/cache/save@v4");
  expect(allows(step, "push", "refs/heads/main")).toBe(true);
  expect(allows(step, "pull_request", "refs/pull/598/merge")).toBe(false);
  expect(allows(step, "pull_request_target", "refs/heads/main")).toBe(false);
  expect(allows(step, "push", "refs/heads/feature")).toBe(false);
  expect(allows(step, "workflow_dispatch", "refs/heads/feature")).toBe(false);
  const manualMainWarmer = file === "actions/jsc-prebuild/action.yml" || file === "actions/shared-jsc-prebuild/action.yml";
  expect(allows(step, "workflow_dispatch", "refs/heads/main")).toBe(manualMainWarmer);
  if (/cache-hit|legacy-hit/.test(String(step.if))) expect(allows(step, "push", "refs/heads/main", "true")).toBe(false);
});

test("PRs can still restore all shared caches, including compiler objects and tools", () => {
  for (const { step } of caches.filter(({ step }) => step.uses === "actions/cache/restore@v4")) {
    const condition = typeof step.if === "string" ? step.if : "";
    expect(condition).not.toContain("github.event_name");
    expect(condition).not.toContain("github.ref");
  }
  for (const job of ["native-quality", "ordinary-build", "rust"]) {
    const entries = jobSteps(job);
    const restore = entries.find(step => step.uses === "./.github/actions/rust-build-cache");
    expect(restore).toBeDefined();
    expect(restore).not.toHaveProperty("if");
    expect(entries.find(step => step.id === "wasm-tools-cache")?.uses).toBe("actions/cache/restore@v4");
  }
});

test("Rust objects restore compatible generations and save only changed inventories", () => {
  const group = groups.find(group => group.file === "actions/rust-build-cache/action.yml");
  const restore = group?.steps.find(step => step.id === "objects");
  expect(restore?.uses).toBe("actions/cache/restore@v4");
  const config = record(restore?.with);
  expect(config.path).toBe("${{ runner.temp }}/sccache");
  const action = record(Bun.YAML.parse(readFileSync(resolve(github, "actions/rust-build-cache/action.yml"), "utf8")));
  expect(record(record(action.outputs)["cache-primary-key"]).value).toBe("${{ steps.object-key.outputs.key }}");
  expect(record(action.outputs)).not.toHaveProperty("cache-hit");
  expect(config.key).toBe("${{ steps.object-key.outputs.key }}-restore");
  expect(String(config["restore-keys"])).toContain("${{ steps.object-key.outputs.key }}-");
  expect(String(config["restore-keys"])).toContain("rust-objects-v3-${{ runner.os }}-${{ runner.arch }}-${{ inputs.scope }}-");
  expect(String(config["restore-keys"])).toContain("rust-objects-v2-${{ runner.os }}-${{ runner.arch }}-${{ inputs.scope }}-");
  const key = group?.steps.find(step => step.id === "object-key");
  expect(String(key?.run)).toContain("rust-objects-v3-${{ runner.os }}-${{ runner.arch }}-${{ inputs.scope }}-${{ hashFiles('**/Cargo.lock', 'rust-toolchain.toml') }}");
  expect(group?.steps.findIndex(step => String(step.run).includes("ci-sccache-cache.ts\" capture"))).toBeGreaterThan(group?.steps.findIndex(step => step.id === "objects") ?? -1);
  expect(group?.steps.some(step => String(step.run).includes('echo "SCCACHE_CACHE_SIZE=512M" >> "$GITHUB_ENV"'))).toBe(true);
  for (const job of ["native-quality", "ordinary-build", "shared-sysroot"]) {
    const entries = jobSteps(job);
    const setup = entries.findIndex(step => step.uses === "./.github/actions/rust-build-cache");
    expect(entries[setup]?.id).toBe("rust-objects");
    const save = entries.findIndex(step => step.uses === "./.github/actions/save-rust-build-cache");
    expect(save).toBeGreaterThan(setup);
    expect(record(entries[save]?.with)).toEqual({
      key: "${{ steps.rust-objects.outputs.cache-primary-key }}",
    });
  }
});

test("release download saves still require a changed inventory", () => {
  const group = groups.find(group => group.file === "actions/save-release-downloads/action.yml");
  const saves = group?.steps.filter(step => step.uses === "actions/cache/save@v4") ?? [];
  expect(saves).toHaveLength(2);
  for (const save of saves) expect(allows(save, "push", "refs/heads/main", "false", "false")).toBe(false);
});

test("compiler-object rotation is main-only and waits for a successful changed snapshot", () => {
  const group = groups.find(group => group.file === "actions/save-rust-build-cache/action.yml");
  const cleanup = group?.steps.find(step => String(step.run).includes("ci-sccache-cache.ts\" prune"));
  if (!cleanup) throw new Error("Missing bounded compiler-object rotation");
  expect(String(cleanup.if)).toContain("steps.publish.outcome == 'success'");
  expect(String(cleanup.if)).toContain("steps.budget.outputs.changed == 'true'");
  expect(String(cleanup.if)).toContain("steps.budget.outputs.fits == 'true'");
  expect(allows(cleanup, "push", "refs/heads/main")).toBe(true);
  expect(allows(cleanup, "pull_request", "refs/pull/1/merge")).toBe(false);
  expect(allows(cleanup, "workflow_dispatch", "refs/heads/main")).toBe(false);
  expect(allows(cleanup, "push", "refs/heads/main", "true", "false")).toBe(false);
  expect(allows({ ...cleanup, if: String(cleanup.if).replaceAll("steps.publish.outcome", "'failure'") }, "push", "refs/heads/main")).toBe(false);
  const jobs = record(record(Bun.YAML.parse(readFileSync(resolve(github, "workflows/ci.yml"), "utf8"))).jobs);
  const writers = Object.entries(jobs).filter(([, value]) => record(record(value).permissions ?? {}).actions === "write");
  expect(writers.map(([id]) => id).toSorted()).toEqual(["native-quality", "ordinary-build", "shared-sysroot"]);
  for (const [, job] of writers) expect(record(record(job).permissions).contents).toBe("read");
});

test("Rust snapshot plans reject oversized learned objects and suppress unchanged archives", async () => {
  const group = groups.find(group => group.file === "actions/save-rust-build-cache/action.yml");
  const budget = group?.steps.find(step => step.id === "budget");
  const save = group?.steps.find(step => step.uses === "actions/cache/save@v4");
  const command = budget?.run;
  if (typeof command !== "string" || !save) throw new Error("Missing Rust seed size gate");
  expect(String(save.if)).toContain("steps.budget.outputs.fits == 'true'");
  expect(String(save.if)).toContain("steps.budget.outputs.changed == 'true'");
  expect(String(save.if)).not.toContain("cache-hit");
  expect(record(save.with).key).toBe("${{ inputs.key }}-${{ steps.budget.outputs.fingerprint }}-${{ github.run_id }}-${{ github.run_attempt }}");
  expect(allows(save, "push", "refs/heads/main", "true")).toBe(true);
  expect(allows(save, "push", "refs/heads/main", "false", "false")).toBe(false);
  expect(allows({ ...save, if: String(save.if).replaceAll("steps.budget.outputs.fits", "''") }, "push", "refs/heads/main")).toBe(false);
  const root = mkdtempSync(resolve(tmpdir(), "bun-wasm-cache-retention-"));
  const cache = resolve(root, "cache");
  const output = resolve(root, "output");
  const snapshot = resolve(root, "initial.json");
  const invoke = () => spawnSync("bash", ["-euo", "pipefail", "-c", command], {
    encoding: "utf8", env: { ...process.env, CACHE_PATH: cache, SNAPSHOT_PATH: snapshot, GITHUB_OUTPUT: output, GITHUB_WORKSPACE: resolve(github, "..") },
  });
  try {
    await captureObjects(cache, snapshot);
    writeFileSync(output, "");
    expect(invoke().status).toBe(0);
    expect(readFileSync(output, "utf8")).toContain("changed=false\n");
    writeFileSync(output, "");
    mkdirSync(resolve(cache, "a/a"), { recursive: true });
    const object = resolve(cache, "a/a", "a".repeat(64));
    writeFileSync(object, "compiler object");
    expect(invoke().status).toBe(0);
    expect(readFileSync(output, "utf8")).toContain("changed=true\nfits=true\n");
    await captureObjects(cache, snapshot);
    writeFileSync(output, "");
    expect(invoke().status).toBe(0);
    expect(readFileSync(output, "utf8")).toContain("changed=false\n");
    truncateSync(object, 603979777);
    writeFileSync(output, "");
    const oversized = invoke();
    expect(oversized.status).toBe(0);
    expect(readFileSync(output, "utf8")).toContain("changed=true\nfits=false\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
