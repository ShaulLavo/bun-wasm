const MiB = 1024 * 1024;
const rooted = new Uint8Array(128 * MiB);
rooted[0] = 17;
rooted[rooted.length - 1] = 29;
const objects = Array.from({ length: 4096 }, (_, id) => ({ id, value: `root-${id}` }));
let peakExternal = 0;
let collections = 0;
let previousExternal = 0;
let checksum = 0;

function discard(index: number) {
  const cycle: { bytes: Uint8Array; self?: object } = { bytes: new Uint8Array(8 * MiB) };
  cycle.self = cycle;
  cycle.bytes[index % cycle.bytes.length] = index & 255;
  return cycle.bytes[index % cycle.bytes.length];
}

for (let index = 0; index < 192; index++) {
  checksum += discard(index);
  const external = process.memoryUsage().external;
  if (typeof external !== "number") throw new Error("JSC external memory must be available");
  peakExternal = Math.max(peakExternal, external);
  if (external + 8 * MiB <= previousExternal) collections++;
  previousExternal = external;
}

if (rooted[0] !== 17 || rooted[rooted.length - 1] !== 29) throw new Error("Rooted buffer lost");
if (objects.some((value, index) => value.id !== index || value.value !== `root-${index}`)) throw new Error("Rooted objects lost");
if (checksum !== 18336) throw new Error("Transient buffers lost their contents");
if (collections === 0) throw new Error("Allocation pressure never reclaimed cyclic buffers");
console.error(JSON.stringify({ peakExternal, collections, checksum, liveBytes: rooted.byteLength, final: process.memoryUsage() }));
// Leave room for the core, source, and native allocations beside these live buffers.
// This bounds the fixture's transient garbage, not the size of an application's live heap.
if (peakExternal > rooted.byteLength + 96 * MiB) throw new Error("Transient garbage consumed the guest heap headroom");
console.log("automatic collection reclaimed cyclic buffers");
console.log("live buffers and objects survived");
