import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { assertPreviewPageOrigin } from "./next-acceptance-admission";
import { verifyTaggedPhaseCoverage } from "./next-acceptance-phase-coverage";
import { verifyRegistryInventory, type RegistryEntry } from "../../web/tests/next-framework-registry";

test("preview admission checks the exact request page", () => {
  const preview = "https://source-only-preview.invalid/";
  expect(() => assertPreviewPageOrigin("about:blank", preview)).toThrow("must be admitted");
  expect(() => assertPreviewPageOrigin("https://different-ready-page.invalid/", preview)).toThrow("wrong origin");
  expect(() => assertPreviewPageOrigin(preview, preview)).not.toThrow();
});

test("phase coverage follows the route writer and sender paths", () => {
  const handler = terminal("phase-handler-context", ["handle-request-dev", "handle-request-base"]);
  expect(() => verifyTaggedPhaseCoverage(handler, "phase-handler-context", "api/context")).not.toThrow();
  const rendered = terminal("phase-normal-dynamic", ["handle-request-dev", "handle-request-base", "find-page-components-dev", "find-page-components-parent", "render-components", "send-render-result"]);
  expect(() => verifyTaggedPhaseCoverage(rendered, "phase-normal-dynamic", "dynamic")).not.toThrow();
  expect(() => verifyTaggedPhaseCoverage(handler, "phase-handler-context", "dynamic")).toThrow("Missing phase-handler-context/find-page-components-dev:entry");
  const senderOnHandler = `${handler}${line("send-render-result", "entry", "phase-handler-context")}\n${line("send-render-result", "return", "phase-handler-context")}\n${line("send-render-result", "resolve", "phase-handler-context")}`;
  expect(() => verifyTaggedPhaseCoverage(senderOnHandler, "phase-handler-context", "api/context")).toThrow("class sender applicability");
});

test("replay admission requires every indexed original object", () => {
  const directory = mkdtempSync(join(tmpdir(), "bun-wasm-next-replay-inventory-"));
  try {
    mkdirSync(join(directory, "objects"));
    const tarball = Buffer.from("original tarball");
    const metadata = Buffer.from('{"dist-tags":{"latest":"1.0.0"}}');
    const tarballEntry = entry(tarball);
    const metadataEntry = entry(metadata);
    writeFileSync(join(directory, "objects", tarballEntry.sha256), tarball);
    const entries = { "/pkg/-/pkg.tgz": tarballEntry, "/-/package/next/dist-tags": metadataEntry };
    expect(() => verifyRegistryInventory(directory, entries, "original")).toThrow("Missing replay object original:/-/package/next/dist-tags");
    writeFileSync(join(directory, "objects", metadataEntry.sha256), Buffer.from("substituted metadata"));
    expect(() => verifyRegistryInventory(directory, entries, "original")).toThrow("Replay digest mismatch");
    writeFileSync(join(directory, "objects", metadataEntry.sha256), metadata);
    expect(verifyRegistryInventory(directory, entries, "original")).toEqual({ entries: 2, bytes: tarball.byteLength + metadata.byteLength });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

function entry(bytes: Uint8Array): RegistryEntry {
  return { status: 200, type: "application/octet-stream", sha256: createHash("sha256").update(bytes).digest("hex") };
}

function terminal(probe: string, names: readonly string[]): string {
  return [
    line("request-event", "event", probe),
    line("request", "request", probe),
    line("end", "entry", probe),
    line("end", "return", probe),
    ...names.flatMap(name => [line(name, "entry", probe), line(name, "return", probe), line(name, "resolve", probe)]),
  ].join("\n");
}

function line(stage: string, suffix: string, probe = "phase-normal-dynamic"): string {
  const value = suffix === "event" || suffix === "request" ? stage : `${stage}:${suffix}`;
  return `[guest-error-phase] ${JSON.stringify({ probe, stage: value, at: suffix === "entry" ? 1 : 2, requestId: 1, correlation: "request-object-async-context", callId: stage })}`;
}
