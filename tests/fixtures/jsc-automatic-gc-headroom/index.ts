const MiB = 1024 * 1024;
const blockBytes = 8 * MiB;
const rounds = 192;
const rooted = new Uint8Array(128 * MiB);
rooted[0] = 17;
rooted[rooted.length - 1] = 29;
const objects = Array.from({ length: 4096 }, (_, id) => ({ id, value: `root-${id}` }));
const initialCapacity = process.memoryUsage().wasmCapacity;
if (typeof initialCapacity !== "number") throw new Error("Guest linear memory must be available");
let peakExternal = 0;
let checksum = 0;

function discard(index: number) {
  const cycle: { bytes: Uint8Array; self?: object } = { bytes: new Uint8Array(blockBytes) };
  cycle.self = cycle;
  cycle.bytes[index % cycle.bytes.length] = index & 255;
  return cycle.bytes[index % cycle.bytes.length];
}

for (let index = 0; index < rounds; index++) {
  checksum += discard(index);
  const external = process.memoryUsage().external;
  if (typeof external !== "number") throw new Error("JSC external memory must be available");
  peakExternal = Math.max(peakExternal, external);
}

if (rooted[0] !== 17 || rooted[rooted.length - 1] !== 29) throw new Error("Rooted buffer lost");
if (objects.some((value, index) => value.id !== index || value.value !== `root-${index}`)) throw new Error("Rooted objects lost");
if (checksum !== 18336) throw new Error("Transient buffers lost their contents");
const final = process.memoryUsage();
const allocatedBytes = rounds * blockBytes;
console.error(JSON.stringify({ initialCapacity, peakExternal, allocatedBytes, checksum, liveBytes: rooted.byteLength, final }));
// More cyclic storage passes through this process than its entire linear address space.
// Completing that stream with no explicit collection proves automatic reclamation.
if (typeof final.wasmCapacity !== "number" || allocatedBytes <= final.wasmCapacity) {
  throw new Error("The allocation stream did not exceed linear memory capacity");
}
// Allow two rounded 10% live-set growth windows for generational turnover, plus one
// allocation chunk for allocator rounding and conservative stack retention.
const growthWindowBytes = Math.ceil(rooted.byteLength / 10 / blockBytes) * blockBytes;
const headroomBytes = 2 * growthWindowBytes + blockBytes;
// Linear memory cannot shrink; external snapshots alone miss pending garbage allocations.
if (final.wasmCapacity > initialCapacity + headroomBytes) {
  throw new Error("Transient garbage consumed the guest heap headroom");
}
console.log("automatic collection reclaimed cyclic buffers");
console.log("live buffers and objects survived");
