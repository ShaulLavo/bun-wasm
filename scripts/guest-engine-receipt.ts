import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { captureProgramInputs, engineEnvironment, parseProgramInputs, verifyProgramReceipt, writeProgramReceipt } from "./guest-core-receipt.ts";
import { sourceOptions } from "./guest-source-manifest.ts";
import { isSupportedPairedEngine, type SupportedPairedEngine } from "../src/engine-kind.ts";
import { parseProgramProfile } from "./src/program-profile.ts";

// An engine receipt is captured before the build from an explicit path list. After Cargo builds the
// side's archive, its dep-info proves that list complete: every repository file the release build
// read must be a file the receipt inventoried. The build scripts pin Cargo's dep-info base to the
// repository root, so a relative path there is relative to the root.

interface InventoriedGroup { readonly name: string; readonly files: readonly { readonly path: string }[] }
interface DepInfoRule { readonly target: string; readonly prerequisites: readonly string[] }

const unescape = (token: string) => token.replace(/\\(.)/g, "$1");

/** The rules of a make-style dep-info file, with `\ ` escapes undone. */
export function depInfoRules(text: string): DepInfoRule[] {
  const rules: DepInfoRule[] = [];
  for (const line of text.replace(/\\\n/g, " ").split("\n")) {
    if (line.startsWith("#")) continue;
    const separator = /(?<!\\):(?=\s|$)/.exec(line);
    if (!separator) continue;
    const tokens = Array.from(line.slice(separator.index + 1).matchAll(/(?:\\.|[^\s\\])+/g), ([token]) => unescape(token));
    rules.push({ target: unescape(line.slice(0, separator.index).trim()), prerequisites: tokens });
  }
  return rules;
}

/** The inventoried groups of a program input snapshot's content. */
export function snapshotGroups(content: unknown): InventoriedGroup[] {
  const groups = typeof content === "object" && content !== null ? (content as { groups?: unknown }).groups : undefined;
  const file = (value: unknown) => typeof value === "object" && value !== null && typeof (value as { path?: unknown }).path === "string";
  const group = (value: unknown): value is InventoriedGroup => typeof value === "object" && value !== null
    && typeof (value as { name?: unknown }).name === "string" && Array.isArray((value as { files?: unknown }).files) && (value as { files: unknown[] }).files.every(file);
  if (!Array.isArray(groups) || !groups.every(group)) throw new Error("Program input snapshot has no inventoried groups");
  return groups;
}

// The physical path of a dep-info entry; a relative one is relative to the pinned base.
function canonical(base: string, path: string): string {
  const absolute = isAbsolute(path) ? path : join(base, path);
  return existsSync(absolute) ? realpathSync(absolute) : resolve(absolute);
}

function inside(root: string, path: string): boolean {
  const part = relative(root, path);
  return part !== "" && part !== ".." && !part.startsWith("../") && !isAbsolute(part);
}

// Repository-relative paths of the inventoried files. The Bun groups are rooted at vendor/bun.
function inventoried(groups: readonly InventoriedGroup[]): Set<string> {
  const roots: Record<string, string> = { repository: "", bun: "vendor/bun/", "bun-version": "vendor/bun/" };
  return new Set(groups.flatMap(group => group.name in roots ? group.files.map(file => roots[group.name] + file.path) : []));
}

/** Repository files (outside the build's target directory) among `paths` that the receipt does not inventory. */
export function uncoveredInputs(repository: string, target: string, paths: readonly string[], groups: readonly InventoriedGroup[]): string[] {
  const root = canonical(repository, ".");
  const build = canonical(root, target);
  const covered = inventoried(groups);
  const local = paths.map(path => canonical(root, path)).filter(path => inside(root, path) && !inside(build, path));
  return Array.from(new Set(local.map(path => relative(root, path)).filter(path => !covered.has(path)))).toSorted();
}

/** Fails unless the side archive's dep-info names its crate root and every repository input is in the receipt groups. */
export function verifyEngineInputCoverage(repository: string, target: string, scope: SupportedPairedEngine, groups: readonly InventoriedGroup[]): void {
  const root = canonical(repository, ".");
  const release = join(canonical(root, target), "wasm32-wasip1/release");
  const depInfo = join(release, `libbunwasm_engine_${scope}.d`);
  const archive = join(release, `libbunwasm_engine_${scope}.a`);
  const rules = existsSync(depInfo) ? depInfoRules(readFileSync(depInfo, "utf8")) : [];
  const rule = rules.find(candidate => canonical(root, candidate.target) === canonical(root, archive));
  if (!rule) throw new Error(`The ${scope} side dep-info has no rule for its archive: ${depInfo}`);
  const crateRoot = join(root, `crates/bunwasm-engine-${scope}/src/lib.rs`);
  if (!rule.prerequisites.some(path => canonical(root, path) === crateRoot)) throw new Error(`The ${scope} side dep-info does not list its crate root: ${depInfo}`);
  const missing = uncoveredInputs(root, target, rule.prerequisites, groups);
  if (missing.length > 0) throw new Error(`The ${scope} receipt does not inventory files its release build read; add them to scopedRepositoryPaths in scripts/guest-source-manifest.ts: ${missing.join(", ")}`);
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, "..");
  const sysroot = process.env.BUN_WASM_SYSROOT;
  if (!sysroot) throw new Error("Set BUN_WASM_SYSROOT");
  const [command, path, snapshot] = process.argv.slice(2);
  if ((command === "inputs" || command === "environment") && isSupportedPairedEngine(path)) {
    const profile = parseProgramProfile(snapshot);
    if (command === "inputs") console.log(JSON.stringify(await captureProgramInputs(sourceOptions(root, sysroot, path), path, undefined, profile)));
    else {
      const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
      console.log("unset RUSTFLAGS CARGO_ENCODED_RUSTFLAGS\n" + Object.entries(engineEnvironment(path, sysroot, profile)).map(([key, value]) => `export ${key}=${quote(value)}`).join("\n"));
    }
  } else if (command === "write" && path && snapshot) await writeProgramReceipt(root, sysroot, path, snapshot);
  else if (command === "verify" && path && snapshot) {
    const expected = parseProgramInputs(await Bun.file(snapshot).json());
    if (expected.scope === "core") throw new Error("Expected engine program inputs");
    verifyProgramReceipt(await Bun.file(path).bytes(), await Bun.file(`${path}.engine.json`).json(), expected);
  } else if (command === "coverage" && path && snapshot) {
    const inputs = parseProgramInputs(await Bun.file(path).json());
    if (inputs.scope === "core") throw new Error("Expected engine program inputs");
    verifyEngineInputCoverage(root, snapshot, inputs.scope, snapshotGroups(inputs.content));
  } else throw new Error("Usage: guest-engine-receipt.ts inputs quickjs|jsc [shared-group] | environment quickjs|jsc [shared-group] | write SIDE SNAPSHOT | verify SIDE SNAPSHOT | coverage SNAPSHOT CARGO_TARGET_DIR");
}
