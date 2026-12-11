import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import release from "./waffle-release-inputs.json";
import { prepareWaffleNativeInputs, prepareWaffleReleaseArchive, waffleRuntimeName, waffleRuntimePin } from "./waffle-release-inputs";

// Tests here start real processes or browsers. The limit only catches a hang.
setDefaultTimeout(120_000);

const encode = (text: string) => new TextEncoder().encode(text);
const digest = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "waffle-native-inputs-"));
  const repository = join(root, "repository");
  const installed = join(repository, "node_modules/waffle");
  const directory = join(root, "native", "packages/waffle");
  const files = {
    "package.json": encode(JSON.stringify({ name: waffleRuntimeName, version: release.version, waffleHostInterface: 1 })),
    "scripts/build-wasi-libc.sh": encode("exact released builder"),
    "patches/wasi-libc/preopen-scan.patch": encode("exact reviewed source patch"),
    "patches/wasi-libc/command-cwd-startup.patch": encode("exact reviewed command cwd patch"),
  };
  await Bun.write(join(root, "package/package.json"), files["package.json"]);
  const packed = Bun.spawnSync(["tar", "-czf", join(root, "release.tgz"), "-C", root, "package"]);
  expect(packed.exitCode).toBe(0);
  const archive = await Bun.file(join(root, "release.tgz")).bytes();
  const selected = { ...release, hostInterface: 1, sha256: digest(archive), bytes: archive.length, packageManifestSha256: digest(files["package.json"]), files: {
    "package.json": digest(files["package.json"]),
    "scripts/build-wasi-libc.sh": digest(files["scripts/build-wasi-libc.sh"]),
    "patches/wasi-libc/preopen-scan.patch": digest(files["patches/wasi-libc/preopen-scan.patch"]),
    "patches/wasi-libc/command-cwd-startup.patch": digest(files["patches/wasi-libc/command-cwd-startup.patch"]),
  } };
  await mkdir(join(installed, "scripts"), { recursive: true });
  await mkdir(join(repository, "node_modules/@waffle-os"));
  await symlink(installed, join(repository, "node_modules", waffleRuntimeName));
  await writeFile(join(repository, "package.json"), JSON.stringify({ waffleHostInterface: 1, devDependencies: { [waffleRuntimeName]: selected.version, waffle: waffleRuntimePin } }));
  await writeFile(join(installed, "package.json"), files["package.json"]);
  await writeFile(join(installed, "scripts/build-wasi-libc.sh"), files["scripts/build-wasi-libc.sh"]);
  const downloads = new Map<string, Uint8Array<ArrayBuffer>>([[selected.url, archive]]);
  for (const [path, bytes] of Object.entries(files))
    downloads.set(`https://raw.githubusercontent.com/waffle-computer/kernel/${selected.sourceCommit}/${selected.packagePath}/${path}`, bytes);
  const requests: string[] = [];
  const download = async (url: string) => {
    requests.push(url);
    const bytes = downloads.get(url);
    return bytes ? new Response(bytes) : new Response(null, { status: 404 });
  };
  return { root, repository, installed, directory, selected, files, downloads, requests, download };
}

test("the release and reviewed monorepo native inputs are verified and reused without archive writes", async () => {
  const f = await fixture();
  try {
    expect(await prepareWaffleNativeInputs(f.repository, f.directory, f.download, f.selected)).toBe(f.directory);
    expect(await readFile(join(f.directory, "patches/wasi-libc/preopen-scan.patch"), "utf8")).toBe("exact reviewed source patch");
    expect(await Bun.file(join(f.installed, "patches/wasi-libc/preopen-scan.patch")).exists()).toBe(false);
    expect(f.requests).toHaveLength(5);
    await prepareWaffleNativeInputs(f.repository, f.directory, f.download, f.selected);
    expect(f.requests).toHaveLength(5);
    await writeFile(join(f.directory, "patches/wasi-libc/preopen-scan.patch"), "corrupt cached input");
    await expect(prepareWaffleNativeInputs(f.repository, f.directory, f.download, f.selected)).rejects.toThrow("checksum mismatch");
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("a different archive or source file cannot satisfy the release binding", async () => {
  for (const member of ["archive", "patch"]) {
    const f = await fixture();
    try {
      const url = member === "archive" ? f.selected.url : `https://raw.githubusercontent.com/waffle-computer/kernel/${f.selected.sourceCommit}/${f.selected.packagePath}/patches/wasi-libc/preopen-scan.patch`;
      f.downloads.set(url, encode("unselected bytes"));
      await expect(prepareWaffleNativeInputs(f.repository, f.directory, f.download, f.selected)).rejects.toThrow("checksum mismatch");
      expect(await Bun.file(join(f.directory, "patches/wasi-libc/preopen-scan.patch")).exists()).toBe(false);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  }
});

test("an unselected dependency or installed builder fails before source preparation", async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.repository, "package.json"), JSON.stringify({ waffleHostInterface: 1, devDependencies: { waffle: "git+https://github.com/waffle-computer/kernel.git#unselected" } }));
    await expect(prepareWaffleNativeInputs(f.repository, f.directory, f.download, f.selected)).rejects.toThrow("release pin");
    expect(f.requests).toEqual([]);
    await writeFile(join(f.repository, "package.json"), JSON.stringify({ waffleHostInterface: 1, devDependencies: { [waffleRuntimeName]: f.selected.version, waffle: waffleRuntimePin } }));
    await writeFile(join(f.installed, "scripts/build-wasi-libc.sh"), "different builder");
    await expect(prepareWaffleNativeInputs(f.repository, f.directory, f.download, f.selected)).rejects.toThrow("builder differs");
    expect(await Bun.file(join(f.directory, "scripts/build-wasi-libc.sh")).exists()).toBe(false);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("archive-only staging rejects a different peer and enforces the release byte count", async () => {
  const f = await fixture();
  try {
    const archive = join(f.root, "archive # with spaces.tgz");
    await expect(prepareWaffleReleaseArchive(waffleRuntimePin + "#different", archive, f.download, f.selected)).rejects.toThrow("release pin");
    expect(f.requests).toEqual([]);
    await expect(prepareWaffleReleaseArchive(waffleRuntimePin, archive, f.download, { ...f.selected, bytes: f.selected.bytes + 1 })).rejects.toThrow("archive size");
    expect(await prepareWaffleReleaseArchive(waffleRuntimePin, archive, f.download, f.selected)).toBe(archive);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

for (const value of [undefined, null, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "1", 2]) {
  test(`native inputs reject runtime host metadata ${JSON.stringify(value)} before downloads`, async () => {
    const f = await fixture();
    try {
      await writeFile(join(f.installed, "package.json"), JSON.stringify({ name: waffleRuntimeName, version: release.version, waffleHostInterface: value }));
      await expect(prepareWaffleNativeInputs(f.repository, f.directory, f.download, f.selected)).rejects.toThrow("waffleHostInterface");
      expect(f.requests).toEqual([]);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });
}

for (const target of ["Bun", "selection"]) {
  test(`${target} metadata is required before native preparation`, async () => {
    const f = await fixture();
    try {
      if (target === "Bun") await writeFile(join(f.repository, "package.json"), JSON.stringify({ devDependencies: { [waffleRuntimeName]: f.selected.version, waffle: waffleRuntimePin } }));
      const selected = target === "selection" ? { ...f.selected, hostInterface: 0 } : f.selected;
      await expect(prepareWaffleNativeInputs(f.repository, f.directory, f.download, selected)).rejects.toThrow("waffleHostInterface");
      expect(f.requests).toEqual([]);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });
}

for (const value of [undefined, 0, 1.5, "1", 2]) {
  test(`checksum-admitted archive still rejects host metadata ${JSON.stringify(value)}`, async () => {
    const f = await fixture();
    try {
      await Bun.write(join(f.root, "package/package.json"), JSON.stringify({ name: waffleRuntimeName, version: release.version, waffleHostInterface: value }));
      const packed = Bun.spawnSync(["tar", "-czf", join(f.root, "changed.tgz"), "-C", f.root, "package"]);
      expect(packed.exitCode).toBe(0);
      const archive = await Bun.file(join(f.root, "changed.tgz")).bytes();
      f.downloads.set(f.selected.url, archive);
      const selected = { ...f.selected, bytes: archive.length, sha256: digest(archive) };
      await expect(prepareWaffleReleaseArchive(waffleRuntimePin, join(f.root, "checked.tgz"), f.download, selected)).rejects.toThrow("waffleHostInterface");
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });
}

test("public adoption keeps the exact build pin separate from wildcard placement", async () => {
  const root = join(import.meta.dir, "..");
  const metadata = await Bun.file(join(root, "package.json")).json();
  expect(metadata.peerDependencies.waffle).toBe("*");
  expect(metadata.devDependencies.waffle).toBe(waffleRuntimePin);
  expect(metadata.devDependencies[waffleRuntimeName]).toBe(release.version);
  expect(metadata.peerDependencies["@waffle-os/base"]).toBe(release.programs.base.version);
  expect(metadata.devDependencies["@waffle-os/base"]).toBe(release.programs.base.version);
  expect(metadata.peerDependencies["@waffle-os/relay"]).toBe(release.relay.version);
  expect(metadata.devDependencies["@waffle-os/relay"]).toBe(release.relay.version);
  expect(release.relay.hostInterface).toBe(release.hostInterface);
  expect(release.relay.sourceCommit).toMatch(/^[a-f0-9]{40}$/);
  expect(release.relay.sha256).toMatch(/^[a-f0-9]{64}$/);
  expect(release.relay.bytes).toBeGreaterThan(0);
  expect(release.hostInterface).toBe(metadata.waffleHostInterface);
  expect(release.programs.schema).toBe("waffle-program-release/3");
  expect(release.programs.toolCommit).toMatch(/^[a-f0-9]{40}$/);
  expect(release.programs.sourceCommit).toMatch(/^[a-f0-9]{40}$/);
  expect(release.programs.base.sourceTree).toMatch(/^[a-f0-9]{40}$/);
  expect(release.programs.base.sourceDirectory).toMatch(/^packages\/[^/]+$/);
  for (const scope of ["web", "sandbox"]) {
    const consumer = await Bun.file(join(root, scope, "package.json")).json();
    expect(consumer.dependencies.waffle).toBe(waffleRuntimePin);
    expect(consumer.dependencies["@waffle-os/base"]).toBe(release.programs.base.version);
    if (scope !== "web") continue;
    expect(consumer.dependencies[waffleRuntimeName]).toBe(release.version);
    expect(consumer.dependencies["@waffle-os/relay"]).toBe(release.relay.version);
  }
});
