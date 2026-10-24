declare namespace BunWasm {
  type BufferEncoding = "utf8" | "utf16le" | "latin1" | "ascii" | "base64" | "base64url" | "hex";
  interface BufferArrayConstructor {
    new(value: number | ArrayBufferLike, byteOffset?: number, length?: number): Uint8Array;
  }
  interface BufferCharCodes {
    apply(receiver: null, codes: ArrayLike<number>): string;
  }
  interface BufferInternal {
    require(name: "inspect"): { nodeInspect(value: unknown, options: { depth: number }): string };
  }
  interface BufferObject {
    length?: unknown;
    buffer?: unknown;
    type?: unknown;
    data?: unknown;
    valueOf?: () => unknown;
    [Symbol.toPrimitive]?: (hint: string) => unknown;
  }
  type BufferTypedArray = Uint8Array | Int8Array | Uint8ClampedArray | Uint16Array | Int16Array |
    Uint32Array | Int32Array | Float32Array | Float64Array | BigInt64Array | BigUint64Array;
  type BufferInstance = Uint8Array & BufferMethods;
  type BufferMethod = (this: BufferInstance, ...args: never[]) => unknown;
  type BufferMethodTable = Record<string, BufferMethod> & ThisType<BufferInstance>;
  type BufferPropertyTable = Record<string, unknown> & ThisType<BufferInstance>;
  interface BufferMethods {
    toString(encoding?: unknown, start?: number, end?: number): string;
    toLocaleString(encoding?: unknown, start?: number, end?: number): string;
    write(string: unknown, offset?: unknown, length?: unknown, encoding?: unknown): number;
    toJSON(): { type: string; data: number[] };
    equals(otherBuffer: unknown): boolean;
    compare(target: unknown, targetStart?: unknown, targetEnd?: unknown, sourceStart?: unknown, sourceEnd?: unknown): number;
    copy(target: unknown, targetStart?: number, sourceStart?: number, sourceEnd?: number): number;
    slice(start?: number, end?: number): Uint8Array;
    subarray(start?: number, end?: number): Uint8Array;
    fill(value: unknown, offset?: unknown, end?: unknown, encoding?: unknown): Uint8Array;
    indexOf(value: unknown, byteOffset?: number | string, encoding?: unknown): number;
    lastIndexOf(value: unknown, byteOffset?: number | string, encoding?: unknown): number;
    includes(value: unknown, byteOffset?: number | string, encoding?: unknown): boolean;
    swap16(): Uint8Array;
    swap32(): Uint8Array;
    swap64(): Uint8Array;
    readUIntLE(offset: unknown, byteLength: unknown): number;
    readUIntBE(offset: unknown, byteLength: unknown): number;
    readIntLE(offset: unknown, byteLength: unknown): number;
    readIntBE(offset: unknown, byteLength: unknown): number;
    writeUIntLE(value: unknown, offset: unknown, byteLength: unknown): number;
    writeUIntBE(value: unknown, offset: unknown, byteLength: unknown): number;
    writeIntLE(value: unknown, offset: unknown, byteLength: unknown): number;
    writeIntBE(value: unknown, offset: unknown, byteLength: unknown): number;
    readFloatLE(offset?: unknown): number;
    readFloatBE(offset?: unknown): number;
    readDoubleLE(offset?: unknown): number;
    readDoubleBE(offset?: unknown): number;
    writeFloatLE(value: unknown, offset?: unknown): number;
    writeFloatBE(value: unknown, offset?: unknown): number;
    writeDoubleLE(value: unknown, offset?: unknown): number;
    writeDoubleBE(value: unknown, offset?: unknown): number;
    readBigInt64LE(offset?: unknown): bigint;
    readBigInt64BE(offset?: unknown): bigint;
    readBigUInt64LE(offset?: unknown): bigint;
    readBigUInt64BE(offset?: unknown): bigint;
    writeBigInt64LE(value: unknown, offset?: unknown): number;
    writeBigInt64BE(value: unknown, offset?: unknown): number;
    writeBigUInt64LE(value: unknown, offset?: unknown): number;
    writeBigUInt64BE(value: unknown, offset?: unknown): number;
  }
}
