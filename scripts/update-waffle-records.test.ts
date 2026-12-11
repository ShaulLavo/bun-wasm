import { expect, setDefaultTimeout, test } from "bun:test";
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { releaseCacheKey } from "./ci-release-download";
import record from "./waffle-release-inputs.json";
import { waffleRuntimePin } from "./waffle-release-inputs";
// The published programs-v0.0.15 manifest, keeping only the waffle-base package and no install receipt.
import published from "./fixtures/program-release-v0.0.15.trimmed.json";

// Tests here start real processes or browsers. The limit only catches a hang.
setDefaultTimeout(120_000);

type Manifest = Record<string, unknown> & { packages: Array<Record<string, unknown>> };

const updater = join(import.meta.dir, "../.github/scripts/update-waffle-records.sh");
const encode = (text: string) => new TextEncoder().encode(text);
const digest = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
const runtimeFiles = [
  "package.json",
  "scripts/build-wasi-libc.sh",
  "patches/wasi-libc/preopen-scan.patch",
  "patches/wasi-libc/command-cwd-startup.patch",
] as const;

// Network commands answer from a route table, so the real updater runs offline.
const fakeCurl = `#!/usr/bin/env bash
set -euo pipefail
while [[ $# -gt 0 ]]; do
  case "$1" in
    -o) out=$2; shift 2 ;;
    --max-time) shift 2 ;;
    -*) shift ;;
    *) url=$1; shift ;;
  esac
done
[[ "$url" != *'/releases/download/'* ]] || { echo 'Public releases forbidden in this fixture' >&2; exit 22; }
source=$(awk -F '\\t' -v url="$url" '$1 == url { print $2 }' "$FIXTURE_ROOT/routes")
[[ -n "$source" ]] || { echo "unrouted $url" >&2; exit 22; }
cp "$source" "$out"
`;
// Tags answer from a table, so each release resolves to its own commit as on GitHub.
const fakeGit = `#!/usr/bin/env bash
set -euo pipefail
[[ "$1" == ls-remote ]] || { echo "unexpected git $*" >&2; exit 2; }
tag=\${3#refs/tags/}
revision=$(awk -F '\\t' -v tag="$tag" '$1 == tag { print $2 }' "$FIXTURE_ROOT/tags")
[[ -n "$revision" ]] || { echo "unknown tag $tag" >&2; exit 2; }
printf '%s\\trefs/tags/%s\\n' "$revision" "$tag"
`;

type Release = { version: string; sourceCommit: string };
const relayUrl = (version: string) =>
  `https://registry.npmjs.org/@waffle-os/relay/-/relay-${version}.tgz`;
const pinnedRelay: Release = { version: record.relay.version, sourceCommit: record.relay.sourceCommit };

const baseNpmUrl = (version: string) =>
  `https://registry.npmjs.org/@waffle-os/base/-/base-${version}.tgz`;
const publishedV3: Manifest = {
  ...published,
  schema: "waffle-program-release/3",
  packages: published.packages.map((entry) =>
    entry.name === "waffle-base"
      ? { ...entry, name: "@waffle-os/base", url: baseNpmUrl(String(entry.version)) }
      : entry,
  ),
};

function baseUrl(manifest: Manifest): string {
  const base = manifest.packages.find((entry) => entry.name === "@waffle-os/base");
  if (!base || typeof base.url !== "string") throw new Error("fixture manifest lacks @waffle-os/base");
  return base.url;
}

async function serve(root: string, routes: string[], url: string, bytes: Uint8Array): Promise<string> {
  const path = join(root, "served", String(routes.length));
  await writeFile(path, bytes);
  if (url.includes("/releases/download/")) await writeFile(join(root, "assets", releaseCacheKey(url)), bytes);
  routes.push(`${url}\t${path}`);
  return path;
}

async function serveNpmRelease(root: string, routes: string[], kind: string, release: Release, url: string, bytes: Uint8Array) {
  const integrity = "sha512-" + new Bun.CryptoHasher("sha512").update(bytes).digest("base64");
  const metadata = { name: "@waffle-os/" + kind, version: release.version, gitHead: release.sourceCommit, dist: { tarball: url, integrity } };
  await serve(root, routes, url, bytes);
  return serve(root, routes, "https://registry.npmjs.org/@waffle-os%2f" + kind + "/" + release.version, encode(JSON.stringify(metadata)));
}

async function packFixture(root: string, name: string, files: Readonly<Record<string, Uint8Array>>) {
  for (const [file, bytes] of Object.entries(files)) await Bun.write(join(root, name, "package", file), bytes);
  const archive = join(root, `${name}.tgz`);
  const packed = Bun.spawnSync(["tar", "-czf", archive, "-C", join(root, name), "package"]);
  expect(packed.exitCode).toBe(0);
  return Bun.file(archive).bytes();
}

const matchingInterfaces = { runtime: record.hostInterface, relay: record.hostInterface, programs: record.hostInterface, base: record.hostInterface };

async function fixture(manifest: Manifest, interfaces: Record<keyof typeof matchingInterfaces, unknown> = matchingInterfaces,
  relayRelease: Release = pinnedRelay) {
  const root = await mkdtemp(join(tmpdir(), "waffle-records-"));
  const repository = join(root, "repository");
  await mkdir(join(repository, "scripts"), { recursive: true });
  await mkdir(join(root, "bin"));
  await mkdir(join(root, "served"));
  await mkdir(join(root, "assets"));
  await copyFile(join(import.meta.dir, "ci-release-download.ts"), join(repository, "scripts/ci-release-download.ts"));
  const originalBase = manifest.packages.find(entry => entry.name === "@waffle-os/base");
  if (!originalBase || typeof originalBase.version !== "string") throw new Error("Missing fixture base version");
  const base = await packFixture(root, "base", { "package.json": encode(JSON.stringify({ name: "@waffle-os/base",
    version: originalBase.version, waffleHostInterface: interfaces.base, peerDependencies: { "@waffle-os/runtime": "*" } })) });
  const tagged = { ...manifest,
    runtime: { ...published.runtime, waffleHostInterface: interfaces.programs },
    packages: manifest.packages.map((entry) => ({ ...entry, waffleHostInterface: interfaces.programs,
      ...(entry.name === "@waffle-os/base" ? { bytes: base.length, sha256: digest(base) } : {}) })),
  };
  const manifestBytes = encode(JSON.stringify(tagged));
  const routes: string[] = [];
  const runtimeMetadata = { name: "@waffle-os/runtime", version: record.version, waffleHostInterface: interfaces.runtime };
  const runtimeContents = {
    "package.json": encode(JSON.stringify(runtimeMetadata, null, 2)),
    "scripts/build-wasi-libc.sh": encode("exact released builder"),
    "patches/wasi-libc/preopen-scan.patch": encode("exact reviewed source patch"),
    "patches/wasi-libc/command-cwd-startup.patch": encode("exact reviewed command cwd patch"),
  };
  const runtimeManifest = encode(JSON.stringify(runtimeMetadata));
  const runtime = await packFixture(root, "runtime", { ...runtimeContents, "package.json": runtimeManifest });
  const npmMetadata = await serveNpmRelease(root, routes, "runtime", record, record.url, runtime);
  const relayMetadata = { name: "@waffle-os/relay", version: relayRelease.version, waffleHostInterface: interfaces.relay, peerDependencies: { "@waffle-os/runtime": "*" } };
  const relay = await packFixture(root, "relay", { "package.json": encode(JSON.stringify(relayMetadata)) });
  await serveNpmRelease(root, routes, "relay", relayRelease, relayUrl(relayRelease.version), relay);
  const tags = new Map([[`@waffle-os/runtime@${record.version}`, record.sourceCommit], [`@waffle-os/relay@${relayRelease.version}`, relayRelease.sourceCommit]]);
  await writeFile(join(root, "tags"), Array.from(tags, ([tag, revision]) => `${tag}\t${revision}\n`).join(""));
  await serve(root, routes, baseUrl(tagged), base);
  const manifestUrl = `https://github.com/waffle-computer/kernel/releases/download/programs-v${originalBase.version}/program-release-manifest.json`;
  await serve(root, routes, manifestUrl, manifestBytes);
  const sourcePaths = new Map<string, string>();
  for (const file of runtimeFiles) sourcePaths.set(file, await serve(root, routes,
    `https://raw.githubusercontent.com/waffle-computer/kernel/${record.sourceCommit}/packages/waffle/${file}`, runtimeContents[file]));
  await writeFile(join(root, "routes"), `${routes.join("\n")}\n`);
  await writeFile(join(root, "bin/curl"), fakeCurl);
  await writeFile(join(root, "bin/git"), fakeGit);
  await chmod(join(root, "bin/curl"), 0o755);
  await chmod(join(root, "bin/git"), 0o755);
  await writeFile(join(repository, "package.json"), JSON.stringify({
    waffleHostInterface: record.hostInterface,
    devDependencies: { waffle: waffleRuntimePin, "@waffle-os/runtime": record.version },
    peerDependencies: { "@waffle-os/base": originalBase.version, "@waffle-os/relay": relayRelease.version },
  }));
  const before = JSON.stringify(record, null, 2);
  await writeFile(join(repository, "scripts/waffle-release-inputs.json"), before);
  const basePin = { url: baseUrl(tagged), bytes: base.length, sha256: digest(base),
    sourceDirectory: originalBase.sourceDirectory, sourceTree: originalBase.sourceTree, version: originalBase.version };
  return { root, repository, before, manifestBytes, manifestUrl, base, basePin, runtimeManifest, npmMetadata, relay, sourcePaths };
}

function runUpdater(root: string, repository: string) {
  return Bun.spawnSync(["bash", updater], {
    cwd: repository,
    env: { ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH}`, RUNNER_TEMP: root,
      CI_RELEASE_CACHE: join(root, "assets"), GITHUB_ACTIONS: "true", GITHUB_TOKEN: "",
      FIXTURE_ROOT: root },
    stdout: "pipe",
    stderr: "pipe",
  });
}

const readRecord = async (repository: string) =>
  JSON.parse(await readFile(join(repository, "scripts/waffle-release-inputs.json"), "utf8"));

test("a published peer rebind keeps its schema and rebind tool commit through every update", async () => {
  const f = await fixture(publishedV3);
  try {
    for (let round = 0; round < 2; round++) {
      const result = runUpdater(f.root, f.repository);
      expect(result.stderr.toString()).toContain("GitHub release cache hit:");
      expect(result.exitCode).toBe(0);
      expect((await readRecord(f.repository)).programs).toEqual({
        tag: "programs-v0.0.15",
        sourceCommit: published.sourceCommit,
        manifest: { url: f.manifestUrl, bytes: f.manifestBytes.length, sha256: digest(f.manifestBytes) },
        base: f.basePin,
        schema: "waffle-program-release/3",
        toolCommit: published.rebind.toolCommit,
      });
    }
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("a normal release records the source commit whose tools packed it", async () => {
  const { rebind: _, ...release } = publishedV3;
  const f = await fixture({ ...release, operation: "release" });
  try {
    expect(runUpdater(f.root, f.repository).exitCode).toBe(0);
    const programs = (await readRecord(f.repository)).programs;
    expect(programs.schema).toBe("waffle-program-release/3");
    expect(programs.toolCommit).toBe(published.sourceCommit);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

const rejected: Array<[string, Manifest, string]> = [
  ["schema 1", { ...publishedV3, schema: "waffle-program-release/1" }, "Unsupported program release schema"],
  ["schema 2", { ...publishedV3, schema: "waffle-program-release/2" }, "Unsupported program release schema"],
  ["another tag", { ...publishedV3, tag: "programs-v0.0.14" }, "names programs-v0.0.14"],
  ["a dirty pack", { ...publishedV3, dirty: true }, "clean tag"],
  ["an untagged candidate", { ...publishedV3, tagState: "untagged-candidate" }, "clean tag"],
  ["an unknown operation", { ...publishedV3, operation: "repack" }, "Unsupported program release operation"],
  ["dirty rebind tools", { ...publishedV3, rebind: { ...published.rebind, toolDirty: true } }, "rebind tools were not clean"],
  ["a missing rebind tool commit", { ...publishedV3, rebind: { ...published.rebind, toolCommit: undefined } }, "not a full revision"],
  ["a short rebind tool commit", { ...publishedV3, rebind: { ...published.rebind, toolCommit: "acd64c1" } }, "not a full revision"],
];

for (const [label, manifest, diagnostic] of rejected) {
  test(`${label} leaves the release record untouched`, async () => {
    const f = await fixture(manifest);
    try {
      const result = runUpdater(f.root, f.repository);
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain(diagnostic);
      expect(await readFile(join(f.repository, "scripts/waffle-release-inputs.json"), "utf8")).toBe(f.before);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });
}


test("the updater binds relay bytes and source to its exact-interface release", async () => {
  // A relay pinned to another release than the runtime must take that release's commit.
  const relayRelease = { version: "0.0.1", sourceCommit: "1".repeat(40) };
  const f = await fixture(publishedV3, matchingInterfaces, relayRelease);
  try {
    expect(runUpdater(f.root, f.repository).exitCode).toBe(0);
    const updated = await readRecord(f.repository);
    expect(updated.sourceCommit).toBe(record.sourceCommit);
    const sourceManifest = f.sourcePaths.get("package.json");
    if (!sourceManifest) throw new Error("Missing fixture source manifest");
    expect(updated.files["package.json"]).toBe(digest(await Bun.file(sourceManifest).bytes()));
    expect(updated.packageManifestSha256).toBe(digest(f.runtimeManifest));
    expect(updated.packageManifestSha256).not.toBe(updated.files["package.json"]);
    expect(updated.relay).toEqual({ url: relayUrl(relayRelease.version), ...relayRelease,
      sha256: digest(f.relay), bytes: f.relay.length, hostInterface: record.hostInterface });
  } finally { await rm(f.root, { recursive: true, force: true }); }
});


for (const component of ["runtime", "relay", "programs", "base"] as const) {
  const current = record.hostInterface;
  for (const value of [undefined, null, current - 1, current + 1, String(current)]) test(`${component} rejects nonmatching interface ${JSON.stringify(value)} without rewriting the record`, async () => {
    const f = await fixture(publishedV3, { ...matchingInterfaces, [component]: value });
    try {
      const result = runUpdater(f.root, f.repository);
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain("host interface");
      expect(await readFile(join(f.repository, "scripts/waffle-release-inputs.json"), "utf8")).toBe(f.before);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });
}

test("the updater rejects a native source file that differs from the runtime archive", async () => {
  const f = await fixture(publishedV3);
  try {
    const source = f.sourcePaths.get("scripts/build-wasi-libc.sh");
    if (!source) throw new Error("Missing fixture builder source");
    await writeFile(source, "different native builder");
    const result = runUpdater(f.root, f.repository);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain("Runtime archive differs from its tagged source");
    expect(await readFile(join(f.repository, "scripts/waffle-release-inputs.json"), "utf8")).toBe(f.before);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});


test("the updater refuses an npm runtime archive URL outside the canonical registry", async () => {
  const f = await fixture(publishedV3);
  try {
    const original = await readFile(f.npmMetadata, "utf8");
    await writeFile(f.npmMetadata, original.replace("registry.npmjs.org", "example.invalid"));
    const result = runUpdater(f.root, f.repository);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain("Registry metadata does not match");
    expect(await readFile(join(f.repository, "scripts/waffle-release-inputs.json"), "utf8")).toBe(f.before);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});


test("a partial final write preserves the complete record and removes its sibling stage", async () => {
  const f = await fixture(publishedV3);
  try {
    await writeFile(join(f.root, "bin/cat"), '#!/usr/bin/env bash\nprintf copied > "$FIXTURE_ROOT/final-copy"\nhead -c 32 "$1"\nexit 1\n');
    await chmod(join(f.root, "bin/cat"), 0o755);
    expect(runUpdater(f.root, f.repository).exitCode).not.toBe(0);
    expect(await readFile(join(f.root, "final-copy"), "utf8")).toBe("copied");
    expect(await readFile(join(f.repository, "scripts/waffle-release-inputs.json"), "utf8")).toBe(f.before);
    const files = await readdir(join(f.repository, "scripts"));
    expect(files.toSorted()).toEqual(["ci-release-download.ts", "waffle-release-inputs.json"]);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("atomic record replacement preserves the existing file mode", async () => {
  const f = await fixture(publishedV3);
  try {
    const path = join(f.repository, "scripts/waffle-release-inputs.json");
    await chmod(path, 0o640);
    expect(runUpdater(f.root, f.repository).exitCode).toBe(0);
    expect((await stat(path)).mode & 0o777).toBe(0o640);
    expect((await readRecord(f.repository)).programs.tag).toBe(published.tag);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

for (const value of [undefined, null, 0, "", "short", "g".repeat(40)]) {
  test(`the updater rejects original program source ${JSON.stringify(value)} without replacing it`, async () => {
    const f = await fixture({ ...publishedV3, sourceCommit: value });
    try {
      const result = runUpdater(f.root, f.repository);
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain("original program source commit");
      expect(await readFile(join(f.repository, "scripts/waffle-release-inputs.json"), "utf8")).toBe(f.before);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });
}

const invalidBaseSources = [
  { field: "sourceTree", value: undefined }, { field: "sourceTree", value: null },
  { field: "sourceTree", value: 0 }, { field: "sourceTree", value: "short" },
  { field: "sourceTree", value: "g".repeat(40) },
  { field: "sourceDirectory", value: undefined }, { field: "sourceDirectory", value: null },
  { field: "sourceDirectory", value: "" }, { field: "sourceDirectory", value: "/packages/base" },
  { field: "sourceDirectory", value: "packages/../base" }, { field: "sourceDirectory", value: "packages//base" },
  { field: "sourceDirectory", value: "packages/./base" }, { field: "sourceDirectory", value: "packages\\base" },
  { field: "sourceDirectory", value: "packages/\u0000base" },
];
for (const { field, value } of invalidBaseSources) {
  test(`the updater rejects base ${field} ${JSON.stringify(value)} without replacing it`, async () => {
    const manifest = { ...publishedV3, packages: publishedV3.packages.map(entry =>
      entry.name === "@waffle-os/base" ? { ...entry, [field]: value } : entry) };
    const f = await fixture(manifest);
    try {
      const result = runUpdater(f.root, f.repository);
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain("Base source directory or tree");
      expect(await readFile(join(f.repository, "scripts/waffle-release-inputs.json"), "utf8")).toBe(f.before);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });
}
