const memory = new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true });
const module = new WebAssembly.Module(await Bun.file(`${import.meta.dir}/deep.wasm`).arrayBuffer());
function recurse(depth: number): number { return depth === 0 ? 1 : 1 + recurse(depth - 1); }
const instance = new WebAssembly.Instance(module, { env: { memory, observe() { recurse(40); } } });
const deep = instance.exports.deep;
if (typeof deep !== 'function') throw new Error('Missing deep export');
function attempt(depth: number) {
  try { deep(depth); return true; }
  catch { return false; }
}
// Locate this host's stack boundary, then exercise callbacks in the boundary band.
// A nested-only overflow is catchable. A core entry overflow must end the member.
let low = 1000;
let high = 4_000_000;
while (high - low > 1) {
  const middle = (low + high) >> 1;
  if (attempt(middle)) low = middle;
  else high = middle;
}
for (let depth = low + 1; depth < low + 6000; depth++) attempt(depth);
console.log('continued after core stack trap');
