import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { SupportedPairedEngine } from "../src/engine-kind.ts";

// An engine receipt is captured before the build from an explicit path list. After the build,
// this proves the list complete: every repository file the release build read, by Cargo's
// dep-info for the side's archive, must be a file the receipt inventoried.

interface InventoriedGroup { readonly name: string; readonly files: readonly { readonly path: string }[] }

/** The prerequisites in a make-style dep-info file, with `\ ` escapes undone. */
export function depInfoPaths(text: string): string[] {
  const paths: string[] = [];
  for (const line of text.replace(/\\\n/g, " ").split("\n")) {
    if (line.startsWith("#")) continue;
    const separator = /(?<!\\):(?=\s|$)/.exec(line);
    if (!separator) continue;
    for (const [token] of line.slice(separator.index + 1).matchAll(/(?:\\.|[^\s\\])+/g)) paths.push(token.replace(/\\(.)/g, "$1"));
  }
  return paths;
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

const physical = (path: string) => existsSync(path) ? realpathSync(path) : resolve(path);

function inside(root: string, path: string): boolean {
  const part = relative(root, path);
  return part !== "" && part !== ".." && !part.startsWith("../") && !isAbsolute(part);
}

// Repository-relative paths of the inventoried files. The Bun groups are rooted at vendor/bun.
function inventoried(groups: readonly InventoriedGroup[]): Set<string> {
  const roots: Record<string, string> = { repository: "", bun: "vendor/bun/", "bun-version": "vendor/bun/" };
  return new Set(groups.flatMap(group => group.name in roots ? group.files.map(file => roots[group.name] + file.path) : []));
}

/** Repository files (outside the build's target directory) the dep-info lists that the receipt does not inventory. */
export function uncoveredInputs(repository: string, target: string, paths: readonly string[], groups: readonly InventoriedGroup[]): string[] {
  const root = physical(repository);
  const build = physical(target);
  const covered = inventoried(groups);
  const local = paths.map(physical).filter(path => inside(root, path) && !inside(build, path));
  return Array.from(new Set(local.map(path => relative(root, path)).filter(path => !covered.has(path)))).sort();
}

/** Fails unless every repository input of the side's release build is in its receipt groups. */
export function verifyEngineInputCoverage(repository: string, target: string, scope: SupportedPairedEngine, groups: readonly InventoriedGroup[]): void {
  const depInfo = join(target, "wasm32-wasip1/release", `libbunwasm_engine_${scope}.d`);
  if (!existsSync(depInfo)) throw new Error(`Missing ${scope} side dep-info: ${depInfo}`);
  const missing = uncoveredInputs(repository, target, depInfoPaths(readFileSync(depInfo, "utf8")), groups);
  if (missing.length > 0) throw new Error(`The ${scope} receipt does not inventory files its release build read; add them to scopedRepositoryPaths in scripts/guest-source-manifest.ts: ${missing.join(", ")}`);
}
