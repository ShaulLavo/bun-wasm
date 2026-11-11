import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { prepareProgram } from "../src/assets";
import { programProfile, tagProgramCore, type SupportedPairedEngine } from "../src/engine-kind";
import { profileAsset, verifyMemoryProfile } from "../web/src/program-profile";
import { inputProfile, parseProgramReceipt, verifyProgramReceipt, type ProgramBuildReceipt } from "./guest-core-receipt";

/** Consume complete programs from the existing shared-profile producers. Never build a guest. */
export async function stageSharedPrograms(out: string, builds: Record<string, string>, inputs = {
  quickjs: process.env.SHARED_QUICKJS_PROGRAM,
  jsc: process.env.SHARED_JSC_PROGRAM,
}): Promise<void> {
  for (const engine of ["quickjs", "jsc"] as const) {
    const source = inputs[engine];
    if (source) await stageProgram(engine, source, out, builds);
  }
}

async function originalReceipt(source: string, name: string, scope: ProgramBuildReceipt["inputs"]["scope"]) {
  const bytes = await Bun.file(join(source, name)).bytes();
  const receipt = parseProgramReceipt(JSON.parse(new TextDecoder().decode(bytes)));
  if (receipt.inputs.scope !== scope) throw new TypeError("Shared program receipt scope does not match component");
  if (inputProfile(receipt.inputs) !== "shared-group") throw new TypeError("Shared program receipt profile mismatch");
  return { name, bytes, receipt };
}

async function stageProgram(engine: SupportedPairedEngine, source: string, out: string, builds: Record<string, string>): Promise<void> {
  const names = programProfile(engine);
  // Both existing producers export their tagged core as bun.wasm.
  const core = await Bun.file(join(source, "bun.wasm")).bytes();
  const side = await Bun.file(join(source, names.side)).bytes();
  const module = await prepareProgram({ kind: engine, core, side });
  verifyMemoryProfile(module, "shared-group");
  const coreOrigin = await originalReceipt(source, "bun-core.wasm.core.json", "core");
  const sideOrigin = await originalReceipt(source, `${names.side}.engine.json`, engine);
  const untagged = core.subarray(0, coreOrigin.receipt.artifact.artifactBytes);
  verifyProgramReceipt(untagged, coreOrigin.receipt, coreOrigin.receipt.inputs);
  const tagged = tagProgramCore(untagged, engine);
  if (core.byteLength !== tagged.byteLength || !core.every((byte, index) => byte === tagged[index])) {
    throw new TypeError("Shared program core does not match its receipted bytes and engine tag");
  }
  verifyProgramReceipt(side, sideOrigin.receipt, sideOrigin.receipt.inputs);
  const sourceLabel = { name: "source.txt", bytes: await Bun.file(join(source, "source.txt")).bytes() };
  const receipts = join(out, profileAsset(`receipts/${engine}`, "shared-group"));
  await mkdir(receipts, { recursive: true });
  for (const file of [coreOrigin, sideOrigin, sourceLabel]) {
    await Bun.write(join(receipts, file.name), file.bytes);
  }
  for (const file of [{ name: names.core, bytes: core }, { name: names.side, bytes: side }]) {
    const name = profileAsset(file.name, "shared-group");
    builds[name] = new Bun.CryptoHasher("sha256").update(file.bytes).digest("hex");
    await Bun.write(join(out, `${name}.gz`), Bun.gzipSync(file.bytes, { level: 9 }));
  }
}
