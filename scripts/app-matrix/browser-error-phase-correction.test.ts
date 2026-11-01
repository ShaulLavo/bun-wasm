import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runInNewContext } from "node:vm";
import { assertPreviewPageOrigin, verifyReplayAdmission } from "./next-acceptance-admission";
import { verifyTaggedPhaseCoverage, verifyPhaseObservationControls, phaseControlRequests, phaseSenderControl, type CoveredRoute } from "./next-acceptance-phase-coverage";
import { verifyRegistryInventory, type RegistryEntry } from "../../web/tests/next-framework-registry";

const previewOrigin = "https://source-only-preview.invalid/";
const appPhases = ["handle-request-dev", "handle-request-base", "find-page-components-dev", "find-page-components-parent", "render-components"];
const digest = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

test("preview admission checks the exact HTTP request page, not an opaque document", () => {
  for (const url of ["about:blank", "data:text/html,ready", "blob:https://source-only-preview.invalid/id", "https://different-ready-page.invalid/"]) {
    expect(() => assertPreviewPageOrigin(url, previewOrigin)).toThrow();
  }
  expect(() => assertPreviewPageOrigin(previewOrigin + "dynamic", previewOrigin)).not.toThrow();
});

test("the driver's actual readiness block admits the page used by later requests", async () => {
  const text = readFileSync(join(import.meta.dir, "next-acceptance.ts"), "utf8");
  const start = text.indexOf("async function serverCases(");
  const end = text.indexOf("\nasync function serverPid(", start);
  expect(start).toBeGreaterThan(0);
  const source = new Bun.Transpiler({ loader: "ts", target: "bun" }).transformSync(text.slice(start, end));
  const page = sourcePage();
  const admitted: string[] = [];
  const run = runInNewContext(source + "\nserverCases", {
    timeout: 180000, phaseObservation: false, Date, assert, assertPreviewPageOrigin,
    phase: async (_name: string, operation: () => Promise<void>) => { await operation(); return true; },
    waitForPreviewReady: async (candidate: ReturnType<typeof sourcePage>, base: string) => { await candidate.goto(base); },
    routeCases: ["source-only-tagged-request"], alive: async () => {},
    runRouteCase: async (_name: string, candidate: ReturnType<typeof sourcePage>) => { admitted.push(candidate.url()); },
  });
  await run({}, page, previewOrigin, "start", {}, {});
  expect(admitted).toEqual([previewOrigin]);
  expect(page.isClosed()).toBe(false);
});

function sourcePage() {
  let url = "about:blank";
  let closed = false;
  return {
    url: () => url, goto: async (next: string) => { url = next; return { ok: () => true }; },
    close: async () => { closed = true; }, isClosed: () => closed,
    context: () => ({ newPage: async () => sourcePage() }),
  };
}

test("app handlers may finish HTTP without the class sender", () => {
  for (const route of ["api/context", "dynamic", "missing-acceptance"] satisfies CoveredRoute[]) {
    expect(() => verifyTaggedPhaseCoverage(terminal(route), probe(route), route)).not.toThrow();
  }
});

test("a distinct Pages positive control requires a complete class sender interval", () => {
  const route = "phase-sender-control";
  expect(() => verifyTaggedPhaseCoverage(terminal(route), probe(route), route)).not.toThrow();
  for (const suffix of ["entry", "return", "resolve"]) {
    const incomplete = records(route).filter(record => record.stage !== `send-render-result:${suffix}`);
    expect(() => verifyTaggedPhaseCoverage(lines(incomplete), probe(route), route)).toThrow();
  }
});

test("an observed app class sender must also have a complete same-call interval", () => {
  const source = records("dynamic").concat(interval("send-render-result", 20, "dynamic"));
  expect(() => verifyTaggedPhaseCoverage(lines(source), probe("dynamic"), "dynamic")).not.toThrow();
  expect(() => verifyTaggedPhaseCoverage(lines(source.filter(row => row.stage !== "send-render-result:resolve")), probe("dynamic"), "dynamic")).toThrow();
});

test("request object, URL, method, status and actual HTTP writer coverage are mandatory", () => {
  const mutations = [
    (rows: ReturnType<typeof records>) => rows.filter(row => row.stage !== "end:entry"),
    (rows: ReturnType<typeof records>) => rows.filter(row => row.stage !== "writeHead:return"),
    (rows: ReturnType<typeof records>) => rows.map(row => row.stage === "request-event" ? { ...row, requestIsIncomingMessage: false } : row),
    (rows: ReturnType<typeof records>) => rows.map(row => row.stage === "request-event" ? { ...row, responseIsServerResponse: false } : row),
    (rows: ReturnType<typeof records>) => rows.map(row => row.stage === "request" ? { ...row, url: "/another-route" } : row),
    (rows: ReturnType<typeof records>) => rows.map(row => row.stage === "request" ? { ...row, method: "POST" } : row),
    (rows: ReturnType<typeof records>) => rows.map(row => row.stage === "end:return" ? { ...row, status: 500 } : row),
    (rows: ReturnType<typeof records>) => rows.map(row => row.stage === "end:return" ? { ...row, headersSent: false } : row),
    (rows: ReturnType<typeof records>) => rows.map(row => row.stage === "end:return" ? { ...row, requestId: 2 } : row),
    (rows: ReturnType<typeof records>) => rows.map(row => ({ ...row, correlation: "missing" })),
    (rows: ReturnType<typeof records>) => rows.map(row => ({ ...row, at: "not-a-timestamp" })),
    (rows: ReturnType<typeof records>) => rows.map(row => ({ ...row, requestId: -1 })),
    (rows: ReturnType<typeof records>) => rows.map(row => row.stage === "render-components:return" ? { ...row, callId: 999 } : row),
    (rows: ReturnType<typeof records>) => rows.map(row => row.stage === "render-components:resolve" ? { ...row, at: -1 } : row),
  ];
  for (const mutate of mutations) expect(() => verifyTaggedPhaseCoverage(lines(mutate(records("dynamic"))), probe("dynamic"), "dynamic")).toThrow();
});

test("missing-route coverage requires the compile interval without a class-sender assumption", () => {
  const source = records("missing-acceptance").filter(row => !row.stage.startsWith("ensure-page:"));
  expect(() => verifyTaggedPhaseCoverage(lines(source), probe("missing-acceptance"), "missing-acceptance")).toThrow();
});

test("tagged coarse lookup spans do not become direct loadComponents observations", () => {
  const source = records("dynamic").filter(row => !row.stage.startsWith("find-page-components-parent:"));
  source.push(...interval("load-components", 20, "dynamic"));
  expect(() => verifyTaggedPhaseCoverage(lines(source), probe("dynamic"), "dynamic")).toThrow();
});

function probe(route: string) { return `phase-source-fixture-${route}`; }
function terminal(route: CoveredRoute) { return lines(records(route)); }
function lines(rows: readonly Record<string, unknown>[]) {
  return rows.map(row => "[guest-error-phase] " + JSON.stringify(row)).join("\n");
}
function record(stage: string, route: string) {
  return { probe: probe(route), stage, at: stage === "request" || stage === "request-event" ? 1 : 10, requestId: 1, correlation: "request-object-async-context",
    method: "GET", url: `/${route}`, status: route === "missing-acceptance" ? 404 : 200,
    requestIsIncomingMessage: true, responseIsServerResponse: true, headersSent: true, callId: 0 };
}
function interval(name: string, callId: number, route: string) {
  return ["entry", "return", "resolve"].map((suffix, offset) => ({ ...record(`${name}:${suffix}`, route), at: 2 + offset, callId }));
}
function records(route: CoveredRoute) {
  const names = appPhases.concat(route === "missing-acceptance" ? ["ensure-page"] : [], route === "phase-sender-control" ? ["send-render-result"] : []);
  return ["request-event", "request", "writeHead:entry", "writeHead:return", "end:entry", "end:return", "finish"]
    .map(stage => record(stage, route)).concat(names.flatMap((name, index) => interval(name, index + 1, route)));
}

function withReplay(run: (directory: string, entries: Record<string, RegistryEntry>) => void) {
  const directory = mkdtempSync(join(tmpdir(), "bun-wasm-next-source-inventory-"));
  try {
    mkdirSync(join(directory, "objects"));
    const tarball = Buffer.from("original tarball");
    const metadata = Buffer.from('{"dist-tags":{"latest":"1.0.0"}}');
    const entries = {
      "/pkg/-/pkg.tgz": { status: 200, type: "application/octet-stream", sha256: digest(tarball) },
      "/-/package/next/dist-tags": { status: 200, type: "application/json", sha256: digest(metadata) },
    };
    for (const bytes of [tarball, metadata]) writeFileSync(join(directory, "objects", digest(bytes)), bytes);
    writeFileSync(join(directory, "index.json"), JSON.stringify(entries));
    run(directory, entries);
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

test("complete original replay bytes pass, tarball-only and mutated metadata fail", () => {
  withReplay((directory, entries) => {
    const path = join(directory, "objects", entries["/-/package/next/dist-tags"]!.sha256);
    const bytes = readFileSync(path);
    const verified = verifyRegistryInventory(directory, entries, "original");
    expect(verified.entries).toBe(2);
    expect(verified.objects).toEqual(Object.entries(entries).map(([key, entry]) => ({ key, ...entry, bytes: readFileSync(join(directory, "objects", entry.sha256)).byteLength })));
    rmSync(path);
    expect(() => verifyRegistryInventory(directory, entries, "original")).toThrow("Missing replay object");
    writeFileSync(path, "mutable replacement");
    expect(() => verifyRegistryInventory(directory, entries, "original")).toThrow("digest mismatch");
    writeFileSync(path, bytes);
    expect(verifyRegistryInventory(directory, entries, "original").bytes).toBe(48);
  });
});

test("the staged index must retain the entire selected original inventory, status and type", () => {
  withReplay((directory, original) => {
    const metadata = original["/-/package/next/dist-tags"]!;
    for (const entries of [{ "/pkg/-/pkg.tgz": original["/pkg/-/pkg.tgz"] },
      { ...original, "/-/package/next/dist-tags": { ...metadata, status: 503 } },
      { ...original, "/-/package/next/dist-tags": { ...metadata, type: "text/plain" } },
      { ...original, "/extra": metadata }]) {
      writeFileSync(join(directory, "index.json"), JSON.stringify(entries));
      expect(() => verifyRegistryInventory(directory, original, "original")).toThrow();
    }
  });
});

test("invalid replay status, type and digest fail admission before serving", () => {
  withReplay((directory, original) => {
    const metadata = original["/-/package/next/dist-tags"]!;
    for (const bad of [{ ...metadata, status: 200.5 }, { ...metadata, type: "" }, { ...metadata, type: "application/json\r\nx-private: y" }, { ...metadata, sha256: "../index.json" }]) {
      const entries = { ...original, "/-/package/next/dist-tags": bad };
      writeFileSync(join(directory, "index.json"), JSON.stringify(entries));
      expect(() => verifyRegistryInventory(directory, entries, "original")).toThrow();
    }
  });
});


test("replay admission is pinned to all selected ORIGINAL index bytes before any app work", () => {
  withReplay((directory, entries) => {
    const paths = [join(directory, "index.json")];
    const originalIdentity = digest(readFileSync(paths[0]!));
    expect(verifyReplayAdmission(paths, originalIdentity).inventory).toMatchObject([{ entries: 2, bytes: 48, sha256: originalIdentity }]);
    expect(() => verifyReplayAdmission(paths, undefined)).toThrow("ORIGINAL");
    expect(() => verifyReplayAdmission(paths, "0".repeat(64))).toThrow("identity mismatch");
    writeFileSync(paths[0]!, JSON.stringify({ "/pkg/-/pkg.tgz": entries["/pkg/-/pkg.tgz"] }));
    expect(() => verifyReplayAdmission(paths, originalIdentity)).toThrow("identity mismatch");
  });
});

test("the full control gate requires a distinct positive class-sender request and actual overlap", () => {
  const all = phaseControlRequests.flatMap((control, index) => records(control.route).map(row => ({ ...row, probe: control.probe, requestId: index + 1 })));
  expect(() => verifyPhaseObservationControls(lines(all))).not.toThrow();
  expect(() => verifyPhaseObservationControls(lines(all.filter(row => row.probe !== "phase-class-sender")))).toThrow();
  expect(() => verifyPhaseObservationControls(lines(all.map(row => ({ ...row, requestId: 1 }))))).toThrow();
  const notOverlapping = all.map(row => row.probe === "phase-overlap-b" ? { ...row, at: row.at + 20 } : row);
  expect(() => verifyPhaseObservationControls(lines(notOverlapping))).toThrow("overlap");
  expect(phaseSenderControl.path).toBe("pages/phase-sender-control.tsx");
  expect(phaseSenderControl.source).toContain("getServerSideProps");
  expect(phaseSenderControl.source).not.toContain("next/dist");
});

test("driver source gates replay before session creation without widening engines or deadlines", () => {
  const text = readFileSync(join(import.meta.dir, "next-acceptance.ts"), "utf8");
  expect(text.indexOf("verifyReplayAdmission(registryPaths")).toBeLessThan(text.indexOf('session("bun-wasm-next01-"'));
  expect(text).toContain('values.engine !== "quickjs" && values.engine !== "jsc" && values.engine !== "browser"');
  expect(text).not.toContain('engine !== "hermes"');
  expect(text).not.toContain('applyBrowserErrorPhaseObserver');
});
