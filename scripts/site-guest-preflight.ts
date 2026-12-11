import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { lstat, readFile, readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { verifyGuestBuildReceipt, verifyGuestCompanions } from "./guest-build-receipt";
import { guestBuilds, hash, type SourceManifest } from "./guest-source-manifest";
import { programKind } from "../src/engine-kind";
import { parseInputs, verifyPairReceipt } from "./spidermonkey-side-core-receipt";
import { sideSourceSha256 } from "./spidermonkey-side-inputs";
import { assertShippedGuestHasNoNames } from "./wasm-name-sections";

const guests = [
  { build: "browser", variable: "BUN_BROWSER_WASM" },
  { build: "quickjs", variable: "BUN_WASM" },
  { build: "jsc", variable: "JSC_WASM" },
  { build: "tools", variable: "BUN_TOOLS_WASM" },
  { build: "pm", variable: "BUN_PM_WASM" },
] as const;

const runtimeDirectory = "crates/bunwasm-runtime/src/js";
const generators = ["crates/bunwasm-runtime/build/polyfills.rs", "scripts/transpile-runtime.ts",
  "scripts/generate-bun-wrap.ts", "scripts/generate-direct-stream.ts", "web/src/native-direct-stream.ts"];
function embeddedInput(path: string): boolean {
  if (generators.includes(path)) return true;
  return path.startsWith(`${runtimeDirectory}/`) && /\.(js|ts)$/.test(path) && !path.endsWith(".d.ts");
}
const pmDirectories = [
  "crates/bunwasm-pm", "crates/bunwasm-glue", "crates/bunwasm-posix",
  "crates/bunwasm-crypto-sys", "third_party/libc", "third_party/tar", "patches/bun", ".cargo",
];
const pmFiles = [
  "Cargo.toml", "Cargo.lock", "rust-toolchain.toml", "env.sh",
  "crates/bunwasm-cli/src/tool_args.rs", "crates/bunwasm-runtime/src/host.rs",
  "crates/bunwasm-cli/wasi_guest_build.rs", "crates/bunwasm-cli/max_memory.rs",
  "crates/bunwasm-cli/max-memory.txt", "jsc/wasi-jsc.cmake",
  "scripts/build-bun-pm.sh", "scripts/build-wasi-sysroot.ts",
  "scripts/check-cmake-cache.cmake", "scripts/optimize-tools.ts",
  "scripts/sync-bun.sh", "scripts/sync-crypto.sh", "scripts/wasm-name-sections.ts",
  "scripts/waffle-release-inputs.json", "scripts/waffle-release-inputs.ts",
];
const waffleLibcPinFiles = [
  "scripts/build-wasi-libc.sh",
  "patches/wasi-libc/preopen-scan.patch",
] as const;
function pmInput(path: string): boolean {
  return pmFiles.includes(path) || pmDirectories.some(directory => path.startsWith(`${directory}/`));
}
async function collectPaths(repository: string, path: string): Promise<string[]> {
  const absolute = join(repository, path);
  if (!existsSync(absolute)) return [];
  const metadata = await lstat(absolute);
  if (metadata.isFile()) return [path];
  if (!metadata.isDirectory()) return [];
  const names = (await readdir(absolute)).filter(name => name !== ".git").toSorted();
  const nested = await Promise.all(names.map(name => collectPaths(repository, `${path}/${name}`)));
  return nested.flat();
}
async function fingerprintPaths(repository: string, paths: readonly string[]) {
  return Promise.all(Array.from(new Set(paths)).toSorted().map(async path => {
    const bytes = await readFile(join(repository, path));
    return { path, sha256: hash(bytes), bytes: bytes.byteLength };
  }));
}
async function runtimeInputs(repository: string) {
  const names = await readdir(join(repository, runtimeDirectory));
  const paths = generators.concat(names.map(name => `${runtimeDirectory}/${name}`).filter(embeddedInput));
  return fingerprintPaths(repository, paths);
}
async function pmInputs(repository: string) {
  const collected = await Promise.all(pmFiles.concat(pmDirectories).map(path => collectPaths(repository, path)));
  return fingerprintPaths(repository, collected.flat());
}
async function expectedWaffleLibcPins(repository: string): Promise<Readonly<Record<string, string>> | null> {
  const path = join(repository, "scripts/waffle-release-inputs.json");
  if (!existsSync(path)) return null;
  const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
  if (!parsed || typeof parsed !== "object" || !("files" in parsed) || !parsed.files || typeof parsed.files !== "object") {
    throw new Error(`Invalid Waffle release input pins: ${path}`);
  }
  const files = parsed.files as Record<string, unknown>;
  const pins: Record<string, string> = {};
  for (const key of waffleLibcPinFiles) {
    const digest = files[key];
    if (typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest)) {
      throw new Error(`Missing Waffle libc pin for ${key} in ${path}`);
    }
    pins[key] = digest;
  }
  return pins;
}
function verifyWaffleLibcPins(manifest: SourceManifest, pins: Readonly<Record<string, string>> | null, artifact: string): void {
  if (!pins) return;
  const waffle = manifest.groups.find(group => group.name === "waffle-libc");
  const differences: string[] = [];
  for (const [path, sha256] of Object.entries(pins)) {
    const recorded = waffle?.files.find(file => file.path === path);
    if (recorded?.sha256 !== sha256) differences.push(`waffle-libc:${path}`);
  }
  if (differences.length) {
    throw new Error(`Site guest has stale Waffle libc pins: ${artifact}\n${differences.toSorted().join("\n")}\nRebuild the guest from this checkout before publishing the site.`);
  }
}
function verifyManifestInputs(
  manifest: SourceManifest,
  expected: Awaited<ReturnType<typeof fingerprintPaths>>,
  matches: (path: string) => boolean,
  label: string,
  artifact: string,
): void {
  const recorded = new Map(manifest.groups.find(group => group.name === "repository")!.files.filter(file => matches(file.path)).map(file => [file.path, file]));
  const differences: string[] = [];
  for (const file of expected) {
    const previous = recorded.get(file.path);
    if (previous?.sha256 !== file.sha256 || previous.bytes !== file.bytes) differences.push(file.path);
    recorded.delete(file.path);
  }
  differences.push(...recorded.keys());
  if (differences.length) throw new Error(`Site guest has stale ${label}: ${artifact}\n${differences.toSorted().join("\n")}\nRebuild the guest from this checkout before publishing the site.`);
}

export function resolveSiteSpiderMonkey(repository: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const override = env.SPIDERMONKEY_WASM;
  if (override === "") throw new Error("SPIDERMONKEY_WASM must select a core file");
  const path = resolve(repository, "web", override ?? "../dist/bun-spidermonkey.wasm");
  return override !== undefined || existsSync(path) ? path : null;
}

export async function verifySiteGuests(repository: string, env: NodeJS.ProcessEnv = process.env,
  spiderMonkey: string | null = resolveSiteSpiderMonkey(repository, env)): Promise<void> {
  const expected = await runtimeInputs(repository);
  const expectedPm = await pmInputs(repository);
  const wafflePins = await expectedWaffleLibcPins(repository);
  for (const guest of guests) {
    const name = guestBuilds[guest.build].artifact;
    const paths = new Set(["sandbox", "web"].map(app => resolve(repository, app, env[guest.variable] ?? `../dist/${name}`)));
    for (const path of paths) await verifySiteGuest(path, guest.build, expected, expectedPm, wafflePins);
  }
  if (spiderMonkey) await verifySiteSpiderMonkey(repository, spiderMonkey, resolve(repository, "web", env.BUN_WASM ?? "../dist/bun.wasm"));
}

function readUnsigned(bytes: Uint8Array, cursor: { at: number }): number {
  let value = 0;
  for (let shift = 0; shift <= 28; shift += 7) {
    const byte = bytes[cursor.at++];
    if (byte === undefined) throw new Error("Truncated Wasm section length");
    value += (byte & 127) * 2 ** shift;
    if (byte < 128) return value;
  }
  throw new Error("Invalid Wasm section length");
}

function untaggedCore(bytes: Uint8Array, engine: "quickjs" | "spidermonkey"): Buffer {
  assert.equal(programKind(new WebAssembly.Module(Uint8Array.from(bytes))), engine, "Site core has the wrong engine tag");
  const kept = [bytes.subarray(0, 8)];
  const cursor = { at: 8 };
  while (cursor.at < bytes.length) {
    const start = cursor.at;
    const id = bytes[cursor.at++];
    const length = readUnsigned(bytes, cursor);
    const end = cursor.at + length;
    assert(end <= bytes.length, "Truncated Wasm section");
    const nameLength = id === 0 ? readUnsigned(bytes, cursor) : 0;
    const name = new TextDecoder().decode(bytes.subarray(cursor.at, cursor.at + nameLength));
    if (id !== 0 || name !== "bun-wasm-engine") kept.push(bytes.subarray(start, end));
    cursor.at = end;
  }
  return Buffer.concat(kept);
}

async function verifySiteSpiderMonkey(repository: string, core: string, quickjs: string): Promise<void> {
  const inputs = parseInputs(JSON.parse(await readFile(join(dirname(core), "inputs.json"), "utf8")));
  assert.equal(inputs.sideSourceSha256, sideSourceSha256(repository), "Site SpiderMonkey has stale side source inputs");
  verifyPairReceipt(core, join(dirname(core), "spidermonkey-engine.wasm"), `${core}.spidermonkey.json`, inputs);
  assert(untaggedCore(await readFile(core), "spidermonkey").equals(untaggedCore(await readFile(quickjs), "quickjs")),
    "Site SpiderMonkey common core differs from the qualified QuickJS core");
}

async function verifySiteGuest(
  path: string,
  build: typeof guests[number]["build"],
  expected: Awaited<ReturnType<typeof runtimeInputs>>,
  expectedPm: Awaited<ReturnType<typeof pmInputs>>,
  wafflePins: Readonly<Record<string, string>> | null,
): Promise<void> {
  const receipt: unknown = JSON.parse(await readFile(`${path}.build.json`, "utf8"));
  const bytes = await readFile(path);
  // The public site never takes the profiling override (BUN_WASM_KEEP_NAMES).
  assertShippedGuestHasNoNames(guestBuilds[build].artifact, bytes);
  verifyGuestBuildReceipt(bytes, receipt);
  if (receipt.sourceManifest.build !== build) throw new Error(`Site guest engine mismatch: ${path}`);
  verifyManifestInputs(receipt.sourceManifest, expected, embeddedInput, "embedded runtime inputs", path);
  if (build === "pm") {
    verifyManifestInputs(receipt.sourceManifest, expectedPm, pmInput, "package manager build inputs", path);
    verifyWaffleLibcPins(receipt.sourceManifest, wafflePins, path);
  }
  await verifyGuestCompanions(receipt, dirname(path));
}

if (import.meta.main) await verifySiteGuests(resolve(import.meta.dir, ".."));
