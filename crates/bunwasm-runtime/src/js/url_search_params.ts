(function (internal: BunWasm.Internal) {
  "use strict";
  type Pair = [string, string];

  function toUSVString(value: unknown): string {
    if (typeof value === "symbol") throw new TypeError("Cannot convert a Symbol value to a string");
    return String(value).replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDFFF]/g, part => part.length === 2 ? part : "\uFFFD");
  }

  function hexDigit(byte: number | undefined): number {
    if (byte === undefined) return -1;
    if (byte >= 48 && byte <= 57) return byte - 48;
    if (byte >= 65 && byte <= 70) return byte - 55;
    if (byte >= 97 && byte <= 102) return byte - 87;
    return -1;
  }

  function formDecode(input: string): string {
    const bytes = internal.native.utf8Encode(input.replace(/\+/g, " "));
    const decoded = new Uint8Array(bytes.length);
    let written = 0;
    for (let index = 0; index < bytes.length; index++) {
      const high = hexDigit(bytes[index + 1]);
      const low = hexDigit(bytes[index + 2]);
      if (bytes[index] === 37 && high !== -1 && low !== -1) {
        decoded[written++] = high * 16 + low;
        index += 2;
        continue;
      }
      decoded[written++] = bytes[index];
    }
    return internal.native.utf8Decode(decoded.slice(0, written));
  }

  function sequence(value: object, iterator: Function): Iterable<unknown> {
    return { [Symbol.iterator]: () => Reflect.apply(iterator, value, []) };
  }

  function convertPair(value: unknown): string[] {
    if (value === null || (typeof value !== "object" && typeof value !== "function")) {
      throw Object.assign(new TypeError("Value is not a sequence"), { code: "ERR_INVALID_ARG_TYPE" });
    }
    const iterator: unknown = Reflect.get(value, Symbol.iterator);
    if (typeof iterator !== "function") throw new TypeError("Type error");
    return Array.from(sequence(value, iterator), toUSVString);
  }

  function checkedPair(value: string[]): Pair {
    if (value.length !== 2) throw new TypeError("Type error");
    return [value[0], value[1]];
  }

  function initFromObject(init: object): Pair[] {
    const iterator: unknown = Reflect.get(init, Symbol.iterator);
    if (iterator != null) {
      if (typeof iterator !== "function") throw new TypeError("Symbol.iterator property should be callable");
      return Array.from(sequence(init, iterator), convertPair).map(checkedPair);
    }
    const entries = new Map<string, string>();
    for (const key of Reflect.ownKeys(init)) {
      if (!Object.prototype.propertyIsEnumerable.call(init, key)) continue;
      if (typeof key === "symbol") throw new TypeError("Cannot convert a symbol to a string");
      entries.set(toUSVString(key), toUSVString(Reflect.get(init, key)));
    }
    return Array.from(entries);
  }

  return { toUSVString, initFromObject, formDecode };
})
