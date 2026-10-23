import { Buffer, isAscii, isUtf8 } from "node:buffer";

function record(name: string, run: () => unknown): void {
  try {
    console.log(name, JSON.stringify(run(), (_key, value: unknown) => typeof value === "bigint" ? `${value}n` : value));
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    console.log(name, JSON.stringify({ name: error.name, code: "code" in error ? error.code : null, message: error.message }));
  }
}

for (const encoding of ["utf8", "utf-8", "utf16le", "ucs2", "latin1", "ascii", "hex", "base64", "base64url"] as const) {
  record(`encoding:${encoding}`, () => {
    const text = encoding === "hex" ? "61ff0a9" : encoding.startsWith("base64") ? "Yf8K" : "Aé😀\ufeff";
    const bytes = Buffer.from(text, encoding);
    return [Array.from(bytes), bytes.toString(encoding), Buffer.byteLength(text, encoding)];
  });
}
record("callable-constructor", () => {
  const bytes = Reflect.apply(Buffer, undefined, ["hello", "utf8"]);
  const constructed = Reflect.construct(Buffer, [[1, 2, 3]]);
  return [bytes.toString(), Buffer.isBuffer(bytes), bytes instanceof Uint8Array, bytes.constructor === Buffer, Array.from(constructed)];
});
record("numeric-coercion", () => {
  const bytes = Buffer.alloc(8);
  const ends = [Reflect.apply(bytes.writeUInt8, bytes, ["255", 0]), Reflect.apply(bytes.writeFloatLE, bytes, [{ valueOf: () => 1.5 }, 1])];
  return [ends, bytes.readUInt8(0), bytes.readFloatLE(1), Buffer.from({ [Symbol.toPrimitive]: () => "prim" }).toString()];
});
record("lenient-codecs", () => [Buffer.from("61xz62", "hex").toString("hex"), Buffer.from("Y! W\nJj-_==", "base64").toString("hex")]);
record("bom-and-surrogates", () => [Buffer.from([239, 187, 191, 65]).toString(), Buffer.from("\ud800").toString("hex")]);
record("write-boundaries", () => {
  const bytes = Buffer.alloc(5, 0x2e);
  const first = bytes.write("😀", 0, 3);
  const second = bytes.write("é", 1, 3, "utf16le");
  return [first, second, bytes.toString("hex")];
});
record("integer-endian", () => {
  const bytes = Buffer.alloc(32);
  const ends = [bytes.writeUInt8(255, 0), bytes.writeInt8(-128, 1), bytes.writeUInt16LE(65535, 2), bytes.writeInt16BE(-32768, 4), bytes.writeUInt32BE(0xfedcba98, 6), bytes.writeInt32LE(-2147483648, 10)];
  return [ends, bytes.readUInt8(0), bytes.readInt8(1), bytes.readUInt16LE(2), bytes.readInt16BE(4), bytes.readUInt32BE(6), bytes.readInt32LE(10), bytes.readUint32BE(6)];
});
record("variable-integers", () => {
  const bytes = Buffer.alloc(24);
  const ends = [bytes.writeUIntLE(0xfffffffffffe, 0, 6), bytes.writeUIntBE(0x123456789abc, 6, 6), bytes.writeIntLE(-0x123456789abc, 12, 6), bytes.writeIntBE(-0x123456789abc, 18, 6)];
  return [ends, bytes.readUIntLE(0, 6), bytes.readUIntBE(6, 6), bytes.readIntLE(12, 6), bytes.readIntBE(18, 6)];
});
record("float-endian", () => {
  const bytes = Buffer.alloc(24);
  const ends = [bytes.writeFloatLE(1.25, 0), bytes.writeFloatBE(-2.5, 4), bytes.writeDoubleLE(Math.PI, 8), bytes.writeDoubleBE(-0, 16)];
  return [ends, bytes.readFloatLE(0), bytes.readFloatBE(4), bytes.readDoubleLE(8), Object.is(bytes.readDoubleBE(16), -0), bytes.toString("hex")];
});
record("bigint-endian", () => {
  const bytes = Buffer.alloc(32);
  const ends = [bytes.writeBigInt64LE(-(2n ** 63n), 0), bytes.writeBigInt64BE(-7n, 8), bytes.writeBigUInt64LE(2n ** 64n - 1n, 16), bytes.writeBigUint64BE(0x123456789abcdefn, 24)];
  return [ends, bytes.readBigInt64LE(0), bytes.readBigInt64BE(8), bytes.readBigUInt64LE(16), bytes.readBigUint64BE(24)];
});
record("views-and-copies", () => {
  const source = Uint8Array.of(1, 2, 3, 4);
  const shared = Buffer.from(source.buffer, 1, 2);
  const copy = Buffer.from(source);
  const bytesCopy = Buffer.copyBytesFrom(new Uint16Array(source.buffer), 1, 1);
  const slice = shared.slice(0, 1);
  const subarray = shared.subarray(1);
  slice[0] = 8;
  subarray[0] = 9;
  return [Array.from(source), Array.from(copy), Array.from(bytesCopy), shared.buffer === source.buffer, slice.buffer === source.buffer, subarray.buffer === source.buffer, Buffer.isBuffer(slice)];
});
record("overlap-copy", () => {
  const bytes = Buffer.from([1, 2, 3, 4, 5]);
  const written = bytes.copy(bytes, 1, 0, 4);
  return [written, Array.from(bytes)];
});
record("array-like-and-coercion", () => [Array.from(Buffer.from({ length: 3, 0: 257, 1: -1, 2: 2.9 })), Buffer.from({ valueOf: () => "ok" }).toString(), Buffer.from({ type: "Buffer", data: [3, 2, 1] }).toString("hex")]);
record("fill-search-swap", () => {
  const bytes = Buffer.alloc(8).fill("ab");
  const positions = [bytes.indexOf("ba"), bytes.lastIndexOf("ab"), bytes.includes("ab", 6)];
  return [bytes.toString(), positions, Array.from(Buffer.from([1, 2, 3, 4]).swap16())];
});
record("byte-validation", () => [isAscii(Buffer.from("abc")), isAscii(Buffer.from([128])), isUtf8(Buffer.from("é😀")), isUtf8(Buffer.from([0xc0, 0x80]))]);

const failures: [string, () => unknown][] = [
  ["from-number", () => Reflect.apply(Buffer.from, Buffer, [1])],
  ["from-null", () => Reflect.apply(Buffer.from, Buffer, [null])],
  ["encoding", () => Reflect.apply(Buffer.from, Buffer, ["x", "nope"])],
  ["size", () => Reflect.apply(Buffer.alloc, Buffer, [-1])],
  ["size-type", () => Reflect.apply(Buffer.alloc, Buffer, ["1"])],
  ["array-offset", () => Buffer.from(new ArrayBuffer(2), 3)],
  ["array-length", () => Buffer.from(new ArrayBuffer(2), 0, 3)],
  ["read-short", () => Buffer.alloc(1).readUInt32LE(0)],
  ["read-offset", () => Buffer.alloc(4).readUInt32LE(1)],
  ["read-fraction", () => Buffer.alloc(4).readUInt8(0.5)],
  ["read-type", () => Reflect.apply(Buffer.alloc(4).readUInt8, Buffer.alloc(4), ["0"])],
  ["byte-length", () => Buffer.alloc(8).readUIntLE(0, 7)],
  ["integer-range", () => Buffer.alloc(1).writeUInt8(256)],
  ["bigint-type", () => Reflect.apply(Buffer.alloc(8).writeBigUInt64LE, Buffer.alloc(8), [1])],
  ["bigint-range", () => Buffer.alloc(8).writeBigUInt64LE(-1n)],
  ["swap-size", () => Buffer.alloc(3).swap16()],
  ["empty-fill", () => Buffer.alloc(2).fill(Buffer.alloc(0))],
  ["copy-target", () => Reflect.apply(Buffer.alloc(1).copy, Buffer.alloc(1), [[]])],
];
for (const [name, run] of failures) record(`error:${name}`, run);
