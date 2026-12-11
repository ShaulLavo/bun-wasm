import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { accessSync, chmodSync, constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { completePublicationArtifactPaths, executableMemberPaths, handoffMemberPaths, selectedReleaseArchives } from "../producer-closure.ts";
import waffleRelease from "../waffle-release-inputs.json";
import {
  DELIVERY_RECORDS, EXECUTABLE_ROLES, HANDOFF_ROLES, ContractError, RELAY_DECISION, draftEntries, parseConfig, parseDelivery, parseHandoff, parseInputManifest, parseIntake, type ConsumerHandoff,
} from "./contract.ts";
import { FIXTURE_LAUNCHER_OUTPUT, FIXTURE_SOURCE, FIXTURE_TUPLE, fixtureArchives, fixtureInputManifest, writeContractFixture, writeFixtureDelivery, writeSealedFixture } from "./contract-fixture.ts";
import { admitIntake, buildHandoff, readSealedDelivery, requireSealedArtifacts, sealDelivery } from "./delivery.ts";
import { admitReplayHandoffFile, parseReplay, parseReplayHandoff, requireReplayHandoff } from "./replay.ts";
import { fileIdentity, sha256 } from "./identity.ts";
import { admitReleases } from "./inputs.ts";

// Tests here start real processes or browsers. The limit only catches a hang.
setDefaultTimeout(120_000);

const scratch: string[] = [];
/** Test-owned cleanup: the fixture's own sealed directories are made writable only to delete them. */
function release(root: string): void {
  const stat = lstatSync(root, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) return;
  chmodSync(root, 0o700);
  for (const entry of readdirSync(root)) release(join(root, entry));
}
afterEach(() => {
  for (const root of scratch.splice(0)) { release(root); rmSync(root, { recursive: true, force: true }); }
});
function fresh(): string {
  const root = mkdtempSync(join(tmpdir(), "bun-wasm-c1-contract-"));
  scratch.push(root);
  return join(root, "fixture");
}
function json(path: string): unknown { return JSON.parse(readFileSync(path, "utf8")); }
/** A sealed synthetic delivery with consistent records; returns its root. */
function sealedFixture(beforeSeal?: (root: string) => void): string { return writeSealedFixture(fresh(), beforeSeal).deliveryRoot; }
function modeOf(path: string): number { return lstatSync(path).mode & 0o7777; }
/** Writable copy of a delivery member, replacing the sealed one through its (test-unsealed) directory. */
function tamper(root: string, member: string, change: (path: string) => void): void {
  const directory = join(root, member, "..");
  chmodSync(directory, 0o700);
  change(join(root, member));
  chmodSync(directory, 0o555);
}
function replaceJson(root: string, member: string, change: (value: Record<string, unknown>) => Record<string, unknown>): void {
  tamper(root, member, path => { chmodSync(path, 0o600); writeFileSync(path, JSON.stringify(change(json(path) as Record<string, unknown>))); chmodSync(path, 0o444); });
}

test("the executable fixture writes every contract file and each parses strictly", () => {
  const fixture = writeContractFixture(fresh());
  const delivery = parseDelivery(json(join(fixture.delivery, "DELIVERY.json")));
  expect(delivery.files.map(member => member.path).toSorted()).toEqual(completePublicationArtifactPaths(fixtureArchives(FIXTURE_TUPLE)).concat(["split/web/worker.js"]).toSorted());
  expect(parseIntake(json(fixture.intake)).members).toBe(delivery.files.length);
  const replay = parseReplayHandoff(json(fixture.handoff));
  const handoff = replay.product;
  expect(handoff).toEqual(parseHandoff(handoff));
  expect(Object.keys(handoff.artifacts).toSorted()).toEqual(HANDOFF_ROLES.toSorted());
  expect(Object.keys(handoff.outputs).toSorted()).toEqual(["five-owner", "relay", "tls"]);
  expect(parseReplay(json(fixture.replay)).harness).toEqual(replay.harness);
  requireReplayHandoff(replay);
  expect(admitReplayHandoffFile(fixture.handoff, fileIdentity(fixture.handoff).sha256).handoff).toEqual(replay);
  const inputs = parseInputManifest(json(fixture.inputs));
  expect(draftEntries(inputs).map(entry => entry.split(":")[0])).toEqual(["native.jsc", "native.sdk", "native.sysroot", "native.shell", "relay", "consumers.tls"]);
});

test("the sealed CONFIG and INPUTS records are the bytes DELIVERY.json binds", () => {
  const fixture = writeContractFixture(fresh());
  const sealed = readSealedDelivery(fixture.delivery);
  expect(fileIdentity(join(fixture.delivery, DELIVERY_RECORDS.config)).sha256).toBe(sealed.manifest.configSha256);
  expect(fileIdentity(join(fixture.delivery, DELIVERY_RECORDS.inputs)).sha256).toBe(sealed.manifest.inputsSha256);
  expect(sealed.config.manifest.sha256).toBe(sealed.manifest.inputsSha256);
});

test("filler or foreign sealed records refuse even when every member hash is listed", () => {
  const filler = writeSealedFixture(fresh(), root => writeFileSync(join(root, DELIVERY_RECORDS.config), "filler"));
  expect(() => readSealedDelivery(filler.deliveryRoot)).toThrow("sealed config record differs");
  const otherInputs = writeSealedFixture(fresh(), root => {
    const config = json(join(root, DELIVERY_RECORDS.config)) as Record<string, unknown>;
    writeFileSync(join(root, DELIVERY_RECORDS.config), JSON.stringify({ ...config, manifest: { ...config.manifest as object, sha256: sha256("other") } }));
  });
  expect(() => readSealedDelivery(otherInputs.deliveryRoot)).toThrow();
});

test("the sealed launcher runs from its sealed path without any chmod", () => {
  const fixture = writeContractFixture(fresh());
  const handoff = parseReplayHandoff(json(fixture.handoff)).product;
  const launcher = handoff.artifacts.launcher.path;
  expect(EXECUTABLE_ROLES).toEqual(["launcher"]);
  expect(modeOf(launcher)).toBe(0o555);
  const before = statSync(launcher, { bigint: true });
  const run = spawnSync(launcher, [], { encoding: "utf8" });
  expect(run.status).toBe(0);
  expect(run.stdout.trim()).toBe(FIXTURE_LAUNCHER_OUTPUT);
  const after = statSync(launcher, { bigint: true });
  expect([after.mode, after.ctimeNs, after.ino]).toEqual([before.mode, before.ctimeNs, before.ino]);
});

test("ordinary payloads are sealed read-only and non-executable regardless of their input mode", () => {
  const guest = handoffMemberPaths().jscGuest;
  const root = sealedFixture(delivery => chmodSync(join(delivery, guest), 0o755));
  const sealed = readSealedDelivery(root);
  for (const member of sealed.manifest.files) expect(modeOf(join(root, member.path))).toBe(executableMemberPaths().includes(member.path) ? 0o555 : 0o444);
  expect(modeOf(join(root, "DELIVERY.json"))).toBe(0o444);
  expect(() => accessSync(join(root, guest), constants.X_OK)).toThrow();
  expect(() => openSync(join(root, guest), "r+")).toThrow();
  expect(spawnSync(join(root, guest)).error).toBeDefined();
  expect(modeOf(join(root, "split/dist"))).toBe(0o555);
});

test("verification refuses a launcher sealed 0444 and never repairs it", () => {
  const fixture = writeContractFixture(fresh());
  const replay = parseReplayHandoff(json(fixture.handoff));
  const launcher = replay.product.artifacts.launcher.path;
  chmodSync(launcher, 0o444);
  const before = statSync(launcher, { bigint: true });
  expect(() => readSealedDelivery(fixture.delivery)).toThrow("sealed mode of split/launcher/bun-wasm is 0444, expected 0555");
  expect(() => requireReplayHandoff(replay)).toThrow("sealed mode of split/launcher/bun-wasm is 0444, expected 0555");
  expect(() => requireSealedArtifacts(replay.product)).toThrow("handoff launcher has mode 0444, expected sealed 0555");
  const after = statSync(launcher, { bigint: true });
  expect([after.mode, after.ctimeNs]).toEqual([before.mode, before.ctimeNs]);
  expect(spawnSync(launcher).error?.message).toContain("EACCES");
});

test("a handoff is only the one its replay contract, sealed delivery, records and intake derive", () => {
  const fixture = writeContractFixture(fresh());
  const replay = parseReplayHandoff(json(fixture.handoff));
  const handoff = replay.product;
  const derived = (product: ConsumerHandoff) => () => requireReplayHandoff({ ...replay, product });
  const outside = join(fixture.delivery, "..", "..", "outside-guest.wasm");
  copyFileSync(handoff.artifacts.quickjsGuest.path, outside);
  chmodSync(outside, 0o444);
  expect(derived({ ...handoff, artifacts: { ...handoff.artifacts, quickjsGuest: fileIdentity(outside) } })).toThrow("handoff differs");
  const tls = handoff.fixtures.tls;
  if (tls.status !== "resolved") throw new Error("fixture TLS options are resolved");
  expect(derived({ ...handoff, fixtures: { tls: { ...tls, value: { ...tls.value, pagePort: 44000 } } } })).toThrow("handoff differs");
  expect(derived({ ...handoff, outputs: { ...handoff.outputs, tls: "/work/tmp/elsewhere" } })).toThrow("handoff differs");
  expect(derived({ ...handoff, browserTmp: "/work/tmp/c9" })).toThrow("handoff differs");
  expect(derived({ ...handoff, source: { head: "3".repeat(40), tree: "4".repeat(40) } })).toThrow("handoff differs");
  expect(() => requireReplayHandoff({ ...replay, harness: { ...replay.harness, pullRequest: 2 } })).toThrow("handoff differs");
  expect(() => requireReplayHandoff({ ...replay, hostTools: { ...replay.hostTools, mesh: replay.hostTools.tar } })).toThrow("handoff differs");
  expect(() => admitReplayHandoffFile(fixture.handoff, sha256("other"))).toThrow("pinned SHA-256");
});

test("readers never change sealed metadata", () => {
  const fixture = writeContractFixture(fresh());
  const replay = parseReplayHandoff(json(fixture.handoff));
  const paths = Object.values(replay.product.artifacts).map(artifact => artifact.path).concat([join(fixture.delivery, "DELIVERY.json"), fixture.delivery]);
  const before = paths.map(path => { const stat = statSync(path, { bigint: true }); return [stat.mode, stat.ctimeNs, stat.ino]; });
  const sealed = readSealedDelivery(fixture.delivery);
  admitIntake(fixture.intake, fileIdentity(fixture.intake).sha256, sealed);
  requireReplayHandoff(replay);
  const after = paths.map(path => { const stat = statSync(path, { bigint: true }); return [stat.mode, stat.ctimeNs, stat.ino]; });
  expect(after).toEqual(before);
});

test.each([
  ["a changed byte", (path: string) => writeFileSync(path, "changed")],
  ["an executable bit on a payload", (path: string) => chmodSync(path, 0o555)],
  ["a removed member", (path: string) => rmSync(path)],
])("a sealed delivery with %s refuses", (_name, change) => {
  const root = sealedFixture();
  tamper(root, handoffMemberPaths().quickjsGuest, path => { chmodSync(path, 0o600); change(path); });
  expect(() => readSealedDelivery(root)).toThrow();
});

test("an extra file or symlink in a sealed delivery refuses", () => {
  const root = sealedFixture();
  tamper(root, "split/extra.wasm", path => writeFileSync(path, "extra"));
  expect(() => readSealedDelivery(root)).toThrow("missing or extra files");
  const other = sealedFixture();
  tamper(other, "split/alias", path => symlinkSync(join(other, "source.tar.gz"), path));
  expect(() => readSealedDelivery(other)).toThrow("symlink");
});

test("a manifest that claims a different mode than the registry refuses", () => {
  const root = sealedFixture();
  replaceJson(root, "DELIVERY.json", manifest => {
    const files = manifest.files as { path: string; mode: string }[];
    return { ...manifest, files: files.map(file => file.path === handoffMemberPaths().jscGuest ? { ...file, mode: "0555" } : file) };
  });
  expect(() => readSealedDelivery(root)).toThrow("differs from the registry");
});

test("DELIVERY.json is written exactly once", () => {
  const root = fresh();
  const tuple = { runtime: waffleRelease.version, relay: waffleRelease.relay.version, programs: waffleRelease.programs.tag,
    programManifestSchema: waffleRelease.programs.schema, hostInterface: waffleRelease.hostInterface };
  const facts = { source: FIXTURE_SOURCE, tuple, configSha256: sha256("config"), inputsSha256: sha256("inputs") };
  writeFixtureDelivery(root, handoffMemberPaths());
  const manifest = sealDelivery(root, facts);
  const original = readFileSync(manifest.path);
  expect(() => sealDelivery(root, { ...facts, configSha256: sha256("other config") })).toThrow(expect.objectContaining({ code: "EEXIST" }));
  expect(readFileSync(manifest.path)).toEqual(original);
});

test("consumers start only from an intake of this exact delivery", () => {
  const fixture = writeContractFixture(fresh());
  const sealed = readSealedDelivery(fixture.delivery);
  const intake = json(fixture.intake) as Record<string, unknown>;
  const variant = (name: string, change: Record<string, unknown>) => {
    const path = join(fixture.intake, "..", `${name}.json`);
    writeFileSync(path, JSON.stringify({ ...intake, ...change }));
    return () => admitIntake(path, fileIdentity(path).sha256, sealed);
  };
  expect(() => admitIntake(fixture.intake, sha256("other"), sealed)).toThrow("pinned SHA-256");
  expect(variant("unit6", { source: { head: "ffbccf9a4bdf9628a75d751b0160ce79ba842ce0", tree: "27e95136c2e3ee91897c206b96184c2cef5fa55b" } })).toThrow("source or tuple");
  expect(variant("runtime109", { tuple: { ...FIXTURE_TUPLE, runtime: "0.0.109" } })).toThrow("source or tuple");
  expect(variant("root", { deliveryRoot: "/work/artifacts/other/delivery" })).toThrow("different delivery");
  expect(variant("bytes", { delivery: { ...sealed.identity, sha256: sha256("other") } })).toThrow("different DELIVERY.json");
  expect(variant("members", { members: 1 })).toThrow("member count");
  expect(variant("producer", { admitted: false })).toThrow(ContractError);
});

test("parsers reject unknown fields, unauthenticated verified labels and a Relay producer requirement", () => {
  const fixture = writeContractFixture(fresh());
  const inputs = json(fixture.inputs) as Record<string, Record<string, unknown>>;
  expect(() => parseInputManifest({ ...inputs, extra: true })).toThrow("unknown field extra");
  expect(() => parseInputManifest({ ...inputs, relay: { ...inputs.relay, provenance: { status: "verified", receipts: [] } } })).toThrow("at least one original receipt");
  expect(() => parseInputManifest({ ...inputs, consumers: { ...inputs.consumers, relay: { status: "unresolved", missing: "x" } } })).toThrow("unknown field relay");
  expect(RELAY_DECISION.producerGate).toBe(false);
  const { bun: _bun, ...partial } = inputs.donors ?? {};
  expect(() => parseInputManifest({ ...inputs, donors: partial })).toThrow("missing bun");
  expect(() => parseInputManifest({ ...inputs, tools: { ...inputs.tools, rustfmt: inputs.tools?.cargo } })).toThrow("unknown field rustfmt");
  expect(() => parseConfig({ schema: "bun-wasm.c1-config/1", sourceRoot: "/a/../b", manifest: {}, roots: {}, jobs: 2, fixtures: {} })).toThrow("canonical absolute path");
});

test("the delivery keeps the runtime and relay archives this source pins, not a historical name", () => {
  const archives = selectedReleaseArchives();
  expect(archives.runtime).toEqual({ version: waffleRelease.version, url: waffleRelease.url, path: `runtime/runtime-${waffleRelease.version}.tgz` });
  expect(archives.relay).toEqual({ version: waffleRelease.relay.version, url: waffleRelease.relay.url,
    path: `relay/relay-${waffleRelease.relay.version}.tgz` });
  const registry = completePublicationArtifactPaths();
  expect(registry).toContain(archives.runtime.path);
  expect(registry).toContain(archives.relay.path);
  expect(registry.some(path => path.includes("runtime107"))).toBe(false);
  expect(new Set(registry).size).toBe(registry.length);
});

test.each(["GitHub", "npm"] as const)("a sealed replay resolves its own %s Waffle archive names", registry => {
  const tuple = registry === "npm" ? { ...FIXTURE_TUPLE, runtime: "0.0.145", relay: "0.0.144" } : FIXTURE_TUPLE;
  const { deliveryRoot: root } = writeSealedFixture(fresh(), undefined, tuple, registry);
  const { runtime, relay } = tuple;
  const runtimePath = registry === "npm" ? `runtime/runtime-${runtime}.tgz` : `runtime/waffle-${runtime}.tgz`;
  const relayPath = registry === "npm" ? `relay/relay-${relay}.tgz` : `relay/waffle-relay-${relay}.tgz`;
  const delivery = readSealedDelivery(root);
  const handoff = buildHandoff(delivery, delivery.identity, delivery.inputs.consumers, delivery.config.fixtures, root, root);
  expect(handoff.artifacts.runtimeArchive.path).toBe(join(root, runtimePath));
  expect(handoff.artifacts.relayArchive.path).toBe(join(root, relayPath));
});


function releaseAdmissionFixture() {
  const root = fresh();
  const tuple = { runtime: waffleRelease.version, relay: waffleRelease.relay.version,
    programs: waffleRelease.programs.tag, programManifestSchema: waffleRelease.programs.schema,
    hostInterface: waffleRelease.hostInterface };
  const input = fixtureInputManifest(root, tuple);
  const relayPath = join(root, `relay-${tuple.relay}.tgz`);
  writeFileSync(relayPath, readFileSync(input.relay.archive.path));
  const relay = { ...input.relay, archive: fileIdentity(relayPath) };
  const archives = input.programs.archives.map(file => ({ name: "waffle-base", filename: file.path.split("/").at(-1), sha256: file.sha256, bytes: file.bytes }));
  writeFileSync(input.programs.manifest.path, JSON.stringify({ schema: tuple.programManifestSchema, tag: tuple.programs,
    sourceCommit: waffleRelease.programs.sourceCommit, runtime: { waffleHostInterface: tuple.hostInterface }, packages: archives }));
  writeFileSync(input.programs.checksums.path, archives.map(file => `${file.sha256}  ${file.filename}\n`).join(""));
  const manifest = { ...input, relay, programs: { ...input.programs, manifest: fileIdentity(input.programs.manifest.path), checksums: fileIdentity(input.programs.checksums.path) } };
  const pin = { ...waffleRelease, sha256: input.runtime.archive.sha256, bytes: input.runtime.archive.bytes,
    relay: { ...waffleRelease.relay, sha256: input.relay.archive.sha256, bytes: input.relay.archive.bytes },
    programs: { ...waffleRelease.programs, manifest: { ...waffleRelease.programs.manifest,
      sha256: manifest.programs.manifest.sha256, bytes: manifest.programs.manifest.bytes } } };
  mkdirSync(join(root, "scripts"));
  const path = join(root, "scripts/waffle-release-inputs.json");
  writeFileSync(path, JSON.stringify(pin));
  return { root, manifest, pin, path };
}

test("release admission binds relay bytes to the selected source record", () => {
  const f = releaseAdmissionFixture();
  expect(() => admitReleases(f.manifest, f.root)).not.toThrow();
  for (const [key, value] of Object.entries({ sha256: "0".repeat(64), bytes: 0, version: "0.0.999", hostInterface: 1 })) {
    writeFileSync(f.path, JSON.stringify({ ...f.pin, relay: { ...f.pin.relay, [key]: value } }));
    expect(() => admitReleases(f.manifest, f.root)).toThrow("relay archive differs from the source's relay release pin");
  }
});
