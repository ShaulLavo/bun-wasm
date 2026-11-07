import assert from "node:assert/strict";
import test from "node:test";
import { growthFields, normalizeAllocationGrowth, readAllocationGrowth } from "../web/src/allocation-growth.local.ts";

test("versioned POD reader preserves measured zero, absence, sentinels and unsafe values", () => {
  const memory = new WebAssembly.Memory({ initial: 1 });
  const words = [1n, 232n, 3n, 0n, 1n, 1n, 64n, 131072n, 131072n, 1n, 1n, 0n, 1n, 0n, 0n,
    1n, 1048576n, 16n, 2n, 0xffffffffffffffffn, 131072n, 131072n,
    1n, 1048576n, 16n, 2n, 0xffffffffffffffffn, 131072n, 131072n];
  function write() { words.forEach((value, index) => new DataView(memory.buffer).setBigUint64(256 + index * 8, value, true)); }
  const exports = { memory, bun_memory_allocation_growth_v1: () => 256 };
  write();
  const record = readAllocationGrowth(exports);
  assert.equal(record?.successes, 0); assert.equal(record?.firstFailedPreviousPages, null);
  words[9] = 9007199254740992n; words[18] = 0n; write();
  const unknown = readAllocationGrowth(exports);
  assert.equal(unknown?.attempts, null); assert.equal(unknown?.firstFailedOrdinal, null);
  words[2] = 0n; write(); assert.equal(readAllocationGrowth(exports), null);
  words[0] = 2n; write(); assert.throws(() => readAllocationGrowth(exports), /ABI/);
  assert.throws(() => readAllocationGrowth({ memory, bun_memory_allocation_growth_v1: () => 257 }), /bounds/);
  assert.throws(() => readAllocationGrowth({ memory, bun_memory_allocation_growth_v1: () => 65528 }), /bounds/);
  assert.throws(() => readAllocationGrowth({ memory, bun_memory_allocation_growth_v1: () => NaN }), /pointer/);
  assert.equal(readAllocationGrowth({ memory }), null);
  const value = Object.fromEntries(growthFields.map(field => [field, 0]));
  Object.assign(value, { version: 1, byteLength: 232, state: 1, transaction: Number.MAX_SAFE_INTEGER + 1, payload: [1, 2] });
  const normalized = normalizeAllocationGrowth(value);
  assert.equal(normalized?.transaction, null); assert.equal(normalized?.attempts, 0);
  assert.ok(normalized && !("payload" in normalized));
});
