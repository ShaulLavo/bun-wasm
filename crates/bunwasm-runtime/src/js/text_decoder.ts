(function (internal: BunWasm.Internal) {
  "use strict";
  const { Boolean } = internal.primordials;
  const native = internal.native.streams;
  const finalizers = new FinalizationRegistry<number>(id => native.release(id));
  const { empty, isBuffer, inputBytes } = internal.require("buffer_source");

  function dictionary(value: unknown): { fatal?: unknown; ignoreBOM?: unknown; stream?: unknown } {
    if (value == null) return {};
    if (typeof value === "object" || typeof value === "function") return value;
    throw Object.assign(new TypeError("Expected an options dictionary"), { code: "ERR_INVALID_ARG_TYPE" });
  }

  function validateInput(input: unknown) {
    if (input === undefined || ArrayBuffer.isView(input) || isBuffer(input)) return input;
    throw new TypeError("Expected an ArrayBuffer or ArrayBufferView");
  }

  return class TextDecoder {
    #encoding: string;
    #fatal: boolean;
    #ignoreBOM: boolean;
    #bomSeen = false;
    #id: number | null = null;

    constructor(label: unknown = "utf-8", options: unknown = {}) {
      if (typeof label === "symbol") throw new TypeError("Cannot convert a Symbol value to a string");
      const convertedLabel = String(label);
      const convertedOptions = dictionary(options);
      this.#fatal = Boolean(convertedOptions.fatal);
      this.#ignoreBOM = Boolean(convertedOptions.ignoreBOM);
      this.#encoding = this.#create(convertedLabel).encoding;
    }

    #create(label: string) {
      let decoder;
      try {
        // Serialize the BOM only after a whole native push succeeds. A fatal
        // chunk must not consume the stream's first output code point.
        decoder = native.decoder(label, this.#fatal, true);
      } catch (error) {
        if (error instanceof RangeError) Object.assign(error, { code: "ERR_ENCODING_NOT_SUPPORTED" });
        throw error;
      }
      this.#id = decoder.id;
      finalizers.register(this, decoder.id, this);
      return decoder;
    }

    #release() {
      if (this.#id === null) return;
      native.release(this.#id);
      finalizers.unregister(this);
      this.#id = null;
    }

    get encoding() { return this.#encoding; }
    get fatal() { return this.#fatal; }
    get ignoreBOM() { return this.#ignoreBOM; }
    get [Symbol.toStringTag]() { return "TextDecoder"; }

    decode(input?: unknown, options: unknown = {}) {
      const source = validateInput(input);
      const stream = Boolean(dictionary(options).stream);
      const bytes = source === undefined ? empty : inputBytes(source);
      const id = this.#id ?? (this.#encoding === "utf-8" && !stream ? null : this.#create(this.#encoding).id);
      try {
        const text = id === null ? internal.native.utf8Decode(bytes, this.#fatal) : native.push(id, bytes, !stream);
        return this.#serialize(text);
      } catch (error) {
        this.#release();
        if (error instanceof TypeError) Object.assign(error, { code: "ERR_ENCODING_INVALID_ENCODED_DATA" });
        throw error;
      } finally {
        if (!stream) this.#end();
      }
    }

    #end() {
      this.#release();
      this.#bomSeen = false;
    }

    #serialize(text: string) {
      if (this.#bomSeen || text.length === 0 || this.#ignoreBOM) return text;
      if (this.#encoding !== "utf-8" && this.#encoding !== "utf-16le" && this.#encoding !== "utf-16be") return text;
      this.#bomSeen = true;
      return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
    }
  };
})
