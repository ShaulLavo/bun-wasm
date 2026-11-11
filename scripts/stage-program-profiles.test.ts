import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { appendCustomSection, ENGINE_SECTION, tagProgramCore } from "../src/engine-kind";
import { quickjsPair, sharedQuickjsPlanPair } from "../tests/package/quickjs-plan-fixture";
import { parseProgramReceipt, type ProgramBuildReceipt, type ProgramInputSnapshot } from "./guest-core-receipt";
import { hash } from "./guest-source-manifest";
import { stageSharedPrograms } from "./stage-program-profiles";

type Pair = ReturnType<typeof sharedQuickjsPlanPair>;

function receipt(bytes: Uint8Array, scope: ProgramInputSnapshot["scope"], origin: string, profile = "shared-group"): ProgramBuildReceipt {
  const content = { selection: { profile }, fixture: "Synthetic receipt-boundary input, not producer evidence" };
  return {
    schema: 1,
    inputs: { schema: 1, scope, source: { head: origin.repeat(40), tree: origin.repeat(40) }, content, contentSha256: hash(JSON.stringify(content)) },
    artifact: { artifactBytes: bytes.byteLength, artifactSha256: hash(bytes) },
  };
}

function untaggedCore(pair: Pair): Uint8Array {
  const tag = appendCustomSection(new Uint8Array(), ENGINE_SECTION, new TextEncoder().encode("quickjs"));
  return pair.core.subarray(0, pair.core.byteLength - tag.byteLength);
}

async function withProgram(run: (source: string, pair: Pair) => Promise<void>): Promise<void> {
  const source = await mkdtemp(join(tmpdir(), "bun-wasm-profile-receipts-"));
  try {
    const original = sharedQuickjsPlanPair();
    const pair = { ...original, core: tagProgramCore(appendCustomSection(untaggedCore(original), "receipt-fixture", new Uint8Array([1])), "quickjs") };
    await Bun.write(join(source, "bun.wasm"), pair.core);
    await Bun.write(join(source, "quickjs.wasm"), pair.side);
    await Bun.write(join(source, "bun-core.wasm.core.json"), JSON.stringify(receipt(untaggedCore(pair), "core", "a")));
    await Bun.write(join(source, "quickjs.wasm.engine.json"), JSON.stringify(receipt(pair.side, "quickjs", "b")));
    await Bun.write(join(source, "source.txt"), "c".repeat(40) + "\n");
    await run(source, pair);
  } finally { await rm(source, { recursive: true, force: true }); }
}

test("shared staging preserves verified independent component origins and the canonical core tag", async () => {
  await withProgram(async (source, pair) => {
    const out = join(source, "out");
    const builds: Record<string, string> = {};
    await stageSharedPrograms(out, builds, { quickjs: source, jsc: undefined });
    expect(Bun.gunzipSync(await Bun.file(join(out, "profiles/shared-group/bun.wasm.gz")).bytes())).toEqual(pair.core);
    expect(Bun.gunzipSync(await Bun.file(join(out, "profiles/shared-group/quickjs.wasm.gz")).bytes())).toEqual(pair.side);
    expect(builds).toEqual({ "profiles/shared-group/bun.wasm": hash(pair.core), "profiles/shared-group/quickjs.wasm": hash(pair.side) });
    for (const name of ["bun-core.wasm.core.json", "quickjs.wasm.engine.json", "source.txt"]) {
      expect(await Bun.file(join(out, "profiles/shared-group/receipts/quickjs", name)).bytes()).toEqual(await Bun.file(join(source, name)).bytes());
    }
  });
});

const mutations: { name: string; change: (source: string, pair: Pair) => Promise<unknown>; error: string }[] = [
  { name: "changed valid side bytes", error: "does not match artifact bytes", change: (source, pair) =>
    Bun.write(join(source, "quickjs.wasm"), appendCustomSection(pair.side, "changed", new Uint8Array([1]))) },
  { name: "changed valid core bytes", error: "does not match artifact bytes", change: (source, pair) => {
    const core = Uint8Array.from(untaggedCore(pair));
    core[core.byteLength - 1] = 2;
    return Bun.write(join(source, "bun.wasm"), tagProgramCore(core, "quickjs"));
  } },
  { name: "unreceipted section after the core tag", error: "engine tag", change: (source, pair) =>
    Bun.write(join(source, "bun.wasm"), appendCustomSection(pair.core, "changed", new Uint8Array([1]))) },
  { name: "malformed core receipt", error: "Invalid program build receipt", change: source =>
    Bun.write(join(source, "bun-core.wasm.core.json"), JSON.stringify({ schema: 2 })) },
  { name: "malformed side receipt", error: "Invalid program build receipt", change: source =>
    Bun.write(join(source, "quickjs.wasm.engine.json"), JSON.stringify({ schema: 2 })) },
  { name: "changed input digest", error: "Invalid program input snapshot", change: async source => {
    const original = parseProgramReceipt(await Bun.file(join(source, "quickjs.wasm.engine.json")).json());
    return Bun.write(join(source, "quickjs.wasm.engine.json"), JSON.stringify({ ...original, inputs: { ...original.inputs, contentSha256: "0".repeat(64) } }));
  } },
  { name: "wrong receipt engine", error: "scope", change: (source, pair) =>
    Bun.write(join(source, "quickjs.wasm.engine.json"), JSON.stringify(receipt(pair.side, "jsc", "b"))) },
  { name: "wrong receipt memory profile", error: "profile", change: (source, pair) =>
    Bun.write(join(source, "quickjs.wasm.engine.json"), JSON.stringify(receipt(pair.side, "quickjs", "b", "split"))) },
];

for (const mutation of mutations) test(`shared staging refuses ${mutation.name} before publishing`, async () => {
  await withProgram(async (source, pair) => {
    await mutation.change(source, pair);
    const out = join(source, "out");
    const builds: Record<string, string> = {};
    await expect(stageSharedPrograms(out, builds, { quickjs: source, jsc: undefined })).rejects.toThrow(mutation.error);
    expect(builds).toEqual({});
    expect(existsSync(out)).toBe(false);
  });
});

test("shared staging rejects a valid split pair before publishing profile assets or receipts", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "bun-wasm-profile-stage-"));
  try {
    const pair = quickjsPair();
    await Bun.write(join(scratch, "bun.wasm"), pair.core);
    await Bun.write(join(scratch, "quickjs.wasm"), pair.side);
    const builds = {};
    await expect(stageSharedPrograms(join(scratch, "out"), builds, { quickjs: scratch, jsc: undefined })).rejects.toThrow("selected shared-group, received split");
    expect(builds).toEqual({});
    expect(await Bun.file(join(scratch, "out/profiles/shared-group/bun.wasm.gz")).exists()).toBe(false);
  } finally { await rm(scratch, { recursive: true, force: true }); }
});
