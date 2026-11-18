import assert from "node:assert/strict";

type SenderRequirement = "required" | "forbidden";
type RouteCoverage = { required: readonly string[]; sender: SenderRequirement };
export type PhaseRecord = Record<string, unknown>;

export const routeCoverage = {
  "api/context": {
    required: ["handle-request-dev", "handle-request-base"],
    sender: "forbidden",
  },
  dynamic: {
    required: ["handle-request-dev", "handle-request-base", "find-page-components-dev", "find-page-components-parent", "render-components"],
    sender: "required",
  },
  "missing-acceptance": {
    required: ["handle-request-dev", "handle-request-base", "find-page-components-dev", "find-page-components-parent", "render-components"],
    sender: "required",
  },
} as const satisfies Record<string, RouteCoverage>;

export type CoveredRoute = keyof typeof routeCoverage;

export function observerRecords(terminal: string, probe: string): PhaseRecord[] {
  return terminal.split("\n").flatMap(line => {
    const prefix = "[guest-error-phase] ";
    if (!line.startsWith(prefix)) return [];
    try {
      const value: unknown = JSON.parse(line.slice(prefix.length));
      if (!value || typeof value !== "object") return [];
      const record = value as PhaseRecord;
      return record.probe === probe && typeof record.stage === "string" ? [record] : [];
    } catch {
      return [];
    }
  });
}

export function verifyTaggedPhaseCoverage(terminal: string, probe: string, route: CoveredRoute, requireCompile = false): PhaseRecord[] {
  const records = observerRecords(terminal, probe);
  const expected = ["request-event", "request", "end:entry", "end:return"].concat(routeCoverage[route].required.map(name => `${name}:entry`));
  if (requireCompile) expected.push("ensure-page:entry");
  for (const stage of expected) assert.ok(records.some(record => record.stage === stage), `Missing ${probe}/${stage}`);
  const ids = new Set(records.map(record => record.requestId));
  assert.equal(ids.size, 1, `Each ${probe} phase must belong to one request object`);
  assert.equal(typeof records[0]?.requestId, "number", `Missing request identity ${probe}`);
  assert.ok(records.every(record => record.correlation === "request-object-async-context"), `Missing exact identity ${probe}`);
  for (const name of routeCoverage[route].required) verifyInterval(records, name, probe);
  if (requireCompile) verifyInterval(records, "ensure-page", probe);
  const sender = records.some(record => typeof record.stage === "string" && record.stage.startsWith("send-render-result:"));
  assert.equal(sender, routeCoverage[route].sender === "required", `${probe} class sender applicability for ${route}`);
  return records;
}

function verifyInterval(records: readonly PhaseRecord[], name: string, probe: string): void {
  const entries = records.filter(record => record.stage === `${name}:entry`);
  assert.ok(entries.length, `Missing ${probe}/${name}:entry`);
  for (const entry of entries) {
    const callId = entry.callId;
    const returned = records.find(record => record.stage === `${name}:return` && record.callId === callId);
    const resolved = records.find(record => record.stage === `${name}:resolve` && record.callId === callId);
    assert.ok(returned && resolved, `Missing same-call successful interval ${probe}/${name}`);
    assert.ok(Number(resolved.at) >= Number(entry.at), `Invalid interval ${probe}/${name}`);
  }
}
