// Source binding for the QuickJS stack guard trace: every guard that throws the stack RangeError in
// the baseline quickjs.c, and the line the changed file reports for it. Checks both exact Git blobs,
// the real JS_BUNWASM_GUARD_LINE_SHIFT macro, and exactly the recorded guard/function pairs, so any
// added, removed or moved guard, or any edit above them, fails until the table is regenerated.
//
//   node scripts/check-quickjs-stack-guard-sites.ts           verify
//   node scripts/check-quickjs-stack-guard-sites.ts --write   regenerate the table after a source edit
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

type Site = { line: number; holder: string };
type Table = {
  baselineCommit: string;
  baselineBlob: string;
  baselineHeaderBlob: string;
  changedBlob: string;
  changedHeaderBlob: string;
  shift: number;
  sites: Site[];
};

const root = fileURLToPath(new URL("../", import.meta.url));
const changedPath = `${root}third_party/rquickjs-sys/quickjs/quickjs.c`;
const tablePath = `${root}scripts/fixtures/quickjs-stack-guard-sites.json`;
const baselineCommit = "0def720c821873c5f57b53f799a294376e883f19";
const baselineBlob = "93f9bb02ccc1f99adbdf91ee559c269fbfc11f76";
const baselineHeaderBlob = "eff75cf2c09d018fc0fe059b257a1a14e93c07b8";
const headerPath = `${root}third_party/rquickjs-sys/quickjs/quickjs.h`;
const guardCount = 23;
const macroLines = [
  "#define JS_ThrowStackOverflow(ctx) \\",
  "    js_throw_stack_overflow_at(ctx, __LINE__ - JS_BUNWASM_GUARD_LINE_SHIFT)",
];

const gitBlob = (bytes: Buffer): string =>
  createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");

const guardCall = /\bJS_ThrowStackOverflow\(/;
const notASite = /^(static JSValue JS_ThrowStackOverflow|#define JS_ThrowStackOverflow)/;
const functionStart = /^[A-Za-z_][^;]*\(/;

function sites(text: string): Site[] {
  const found: Site[] = [];
  let holder = "";
  text.split("\n").forEach((line, index) => {
    if (functionStart.test(line) && !line.startsWith("#")) holder = /([A-Za-z0-9_]+)\(/.exec(line)?.[1] ?? holder;
    if (guardCall.test(line) && !notASite.test(line)) found.push({ line: index + 1, holder });
  });
  return found;
}

function fail(message: string): never {
  throw new Error(`stack guard sites: ${message}`);
}

const baselineBytes = execFileSync("git", ["cat-file", "blob", baselineBlob], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
if (gitBlob(baselineBytes) !== baselineBlob) fail("baseline blob bytes do not hash to their id");
const committed = execFileSync("git", ["rev-parse", `${baselineCommit}:third_party/rquickjs-sys/quickjs/quickjs.c`], { cwd: root, encoding: "utf8" }).trim();
if (committed !== baselineBlob) fail(`baseline commit holds ${committed}, not ${baselineBlob}`);
const committedHeader = execFileSync("git", ["rev-parse", `${baselineCommit}:third_party/rquickjs-sys/quickjs/quickjs.h`], { cwd: root, encoding: "utf8" }).trim();
if (committedHeader !== baselineHeaderBlob) fail(`baseline commit holds header ${committedHeader}, not ${baselineHeaderBlob}`);
const changedBytes = readFileSync(changedPath);
const changedText = changedBytes.toString("utf8");
const changedLines = changedText.split("\n");

const shiftMatches = Array.from(changedText.matchAll(/^#define JS_BUNWASM_GUARD_LINE_SHIFT (\d+)$/gm));
if (shiftMatches.length !== 1) fail(`expected one JS_BUNWASM_GUARD_LINE_SHIFT definition, found ${shiftMatches.length}`);
const shift = Number(shiftMatches[0]?.[1]);
const macroAt = changedLines.indexOf(macroLines[0] ?? "");
if (macroAt < 0 || changedLines[macroAt + 1] !== macroLines[1]) fail("the JS_ThrowStackOverflow macro is not the reviewed expansion");
if (changedLines.filter(line => line.startsWith("#define JS_ThrowStackOverflow")).length !== 1) fail("more than one JS_ThrowStackOverflow macro");
if (/static JSValue JS_ThrowStackOverflow\(/.test(changedText)) fail("the original JS_ThrowStackOverflow function is still defined");

const baseline = sites(baselineBytes.toString("utf8"));
const changed = sites(changedText);
if (baseline.length !== guardCount) fail(`baseline has ${baseline.length} guards, expected ${guardCount}`);
if (changed.length !== guardCount) fail(`changed source has ${changed.length} guards, expected ${guardCount}`);
const misaligned = baseline.flatMap((site, index) => {
  const moved = changed[index];
  const reported = moved ? moved.line - shift : -1;
  return reported === site.line && moved?.holder === site.holder ? [] : [{ baseline: site, changed: moved, reported }];
});
if (misaligned.length) fail(`guards whose reported line or function moved: ${JSON.stringify(misaligned)}`);

const table: Table = {
  baselineCommit,
  baselineBlob,
  baselineHeaderBlob,
  changedBlob: gitBlob(changedBytes),
  changedHeaderBlob: gitBlob(readFileSync(headerPath)),
  shift,
  sites: baseline,
};
if (process.argv.includes("--write")) {
  writeFileSync(tablePath, `${JSON.stringify(table, null, 2)}\n`);
  console.log(JSON.stringify({ wrote: tablePath, changedBlob: table.changedBlob, shift, count: baseline.length }));
} else {
  const recorded = JSON.parse(readFileSync(tablePath, "utf8")) as Table;
  if (JSON.stringify(recorded) !== JSON.stringify(table)) {
    fail(`recorded table differs (recorded changed blob ${recorded.changedBlob}, actual ${table.changedBlob}); review the source and run with --write`);
  }
  console.log(JSON.stringify({ verified: tablePath, baselineBlob, changedBlob: table.changedBlob, shift, count: baseline.length }));
}
