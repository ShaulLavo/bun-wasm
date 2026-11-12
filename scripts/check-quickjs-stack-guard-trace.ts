// Native contract for the QuickJS stack guard trace (docs/bun-patches/quickjs-stack-guard-trace.md).
// Builds scripts/fixtures/quickjs-stack-guard-trace.c against the baseline engine from Git and against
// the changed engine, then asserts:
//   - the smallest refused depth is equal for unchanged, changed-off and changed-on at 36 and 256 KiB;
//   - the trace-on controls pass (guard kinds, formatter separation, incidental read versus reported
//     read, a non-truncated frame-stack refusal, a valid status after every take);
//   - the C record layout matches the Rust bindings' asserted layout;
//   - each disposable negative control ends with exactly its sticky invalid bits;
//   - the side glue (crates/bunwasm-engine-quickjs/stack-guard-trace.c), called unwrapped with fake
//     core imports, drains before every crossing and writes its end record before an exit.
// No bun-wasm runtime is involved; the produced Wasm pair needs its own comparison and controls.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { join } from "node:path";
import { nativeCheck } from "./quickjs-native-check.ts";

const { root, engine, scratch, cleanup } = nativeCheck("bun-wasm-quickjs-guard-trace-", process.argv[2]);
const baselineCommit = "0def720c821873c5f57b53f799a294376e883f19";
const budgets = [36, 256];
const negatives = ["event-loss", "identity-cap", "read-cap", "walk-truncated", "counter"];
const layout = [
  "frame size=80 align=4 name=0 file=24 line=68 column=72 kind=76",
  "event size=532 align=4 site=8 observer_native_used=12 frame_limit=28 live=32 newest=52",
  "status size=24 align=4 waiting=20",
].join("\n");

type Run = { status: number | null; output: string; stderr: string };
function run(command: string, args: string[], input?: Buffer): Run {
  const result = spawnSync(command, args, { encoding: "utf8", input, timeout: 600_000, maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw result.error;
  return { status: result.status, output: result.stdout ?? "", stderr: result.stderr ?? "" };
}
function check(label: string, ok: boolean): boolean {
  console.log(`${ok ? "ok" : "FAIL"} ${label}`);
  return ok;
}

// The baseline engine, read from Git objects: the comparison never trusts a working tree.
function baselineEngine(): string {
  const archive = spawnSync("git", ["archive", baselineCommit, "third_party/rquickjs-sys/quickjs"], { cwd: root, maxBuffer: 256 * 1024 * 1024 });
  if (archive.status !== 0) throw new Error(`git archive ${baselineCommit} failed: ${archive.stderr}`);
  const out = join(scratch, "baseline");
  mkdirSync(out);
  const extracted = run("tar", ["-x", "-C", out], archive.stdout);
  if (extracted.status !== 0) throw new Error(`tar failed: ${extracted.stderr}`);
  return join(out, "third_party/rquickjs-sys/quickjs");
}

function build(name: string, engineDir: string, defines: string[], glue: string[] = []): string {
  const binary = join(scratch, name);
  const sources = ["quickjs.c", "libregexp.c", "libunicode.c", "dtoa.c"].map(file => join(engineDir, file)).concat(glue);
  const compiled = run(process.env.CC ?? "cc", ["-D_GNU_SOURCE", "-std=gnu11", "-O1", "-g", ...defines, "-I", engineDir,
    join(root, "scripts/fixtures/quickjs-stack-guard-trace.c"), ...sources, "-lm", "-lpthread", "-o", binary]);
  process.stderr.write(compiled.stderr);
  if (compiled.status !== 0) throw new Error(`compiling ${name} exited ${compiled.status}`);
  return binary;
}

function thresholdOf(result: Run): number | null {
  const match = /^threshold=(\d+)$/m.exec(result.output);
  return match && result.status === 0 && /^failures=0$/m.test(result.output) ? Number(match[1]) : null;
}

try {
  let passed = true;
  const sites = run(process.execPath, [join(root, "scripts/check-quickjs-stack-guard-sites.ts")]);
  process.stdout.write(sites.output + sites.stderr);
  passed = check("23 guard sites bound to both exact blobs and the macro shift", sites.status === 0) && passed;

  const unchanged = build("unchanged", baselineEngine(), []);
  const changed = build("changed", engine, ["-DGUARD_TRACE", "-DJS_BUNWASM_GUARD_TEST"],
    [join(root, "crates/bunwasm-engine-quickjs/stack-guard-trace.c")]);
  const script = join(scratch, "controls.js");
  writeFileSync(script, stripTypeScriptTypes(readFileSync(join(root, "scripts/fixtures/quickjs-stack-guard-trace.ts"), "utf8")));

  const thresholds: Record<string, number | null> = {};
  for (const kib of budgets) {
    const runs = { unchanged: run(unchanged, ["run", script, String(kib), "0"]),
      off: run(changed, ["run", script, String(kib), "0"]), on: run(changed, ["run", script, String(kib), "1"]) };
    for (const [variant, result] of Object.entries(runs)) {
      console.log(`--- ${variant} at ${kib} KiB (exit ${result.status})`);
      process.stdout.write(result.output + result.stderr);
      thresholds[`${variant}-${kib}`] = thresholdOf(result);
      passed = check(`${variant} at ${kib} KiB passes every control`, thresholdOf(result) !== null) && passed;
    }
    const depth = thresholds[`unchanged-${kib}`];
    passed = check(`unchanged, off and on refuse at the same depth at ${kib} KiB (${depth})`,
      depth !== null && thresholds[`off-${kib}`] === depth && thresholds[`on-${kib}`] === depth) && passed;
  }

  const printed = run(changed, ["layout"]);
  process.stdout.write(printed.output);
  passed = check("C record layout matches the asserted Rust layout", printed.status === 0 && printed.output.trim() === layout) && passed;

  const glue = run(changed, ["glue"]);
  process.stdout.write(glue.output + glue.stderr);
  passed = check("side glue: opt-in, bounded sink failures, errno, pending exception, reentry, pre-exit end record",
    glue.status === 0 && /^glue ok$/m.test(glue.output)) && passed;

  for (const name of negatives) {
    const result = run(changed, ["negative", name]);
    process.stdout.write(result.output + result.stderr);
    passed = check(`negative control ${name} keeps exactly its sticky invalid bits`, result.status === 0) && passed;
  }
  console.log(JSON.stringify({ thresholds }));
  process.exitCode = passed ? 0 : 1;
} finally {
  cleanup();
  console.log(JSON.stringify({ cleanup: scratch, removed: true }));
}
