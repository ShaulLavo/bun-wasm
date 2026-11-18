import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const report = join(import.meta.dir, "../../reports/wave-20261101/bun-tls/G0/result.json");

test("TLS G0 probe records all required controls", () => {
  if (!existsSync(report)) return;
  const value = JSON.parse(readFileSync(report, "utf8")) as { controls?: Record<string, boolean>; results?: { name: string; status: number }[] };
  expect(value.controls).toMatchObject({ importsNoSocketsOrThreads: true, randomGetImported: true, entropyFailureNonzero: true, valid: true });
  expect(value.results?.map(result => [result.name, result.status])).toEqual([
    ["tls12-valid", 0], ["tls13-valid", 0], ["unknown-ca-rejected", 0], ["expired-peer-rejected", 0],
  ]);
});
