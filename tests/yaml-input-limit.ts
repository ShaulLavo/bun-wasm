// Host-engine regression: embedded engines cannot reserve a 2 GiB byte buffer.
import { strict as assert } from "node:assert";

const input = new Uint8Array(2 ** 31 + 2);
assert.throws(() => Bun.YAML.parse(input), {
  name: "RangeError",
  code: "ERR_OUT_OF_RANGE",
  message: 'The value of "input.byteLength" is out of range. It must be <= 2147483647. Received 2147483650',
});
assert.deepEqual(Bun.YAML.parse(new Uint8Array(input.buffer, 0, 0)), null);
console.log("YAML oversized input rejected before parsing");
