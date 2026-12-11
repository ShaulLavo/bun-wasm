declare namespace CryptoKeys {
  type Buffer = BunWasm.BufferBytes;
  type BufferConstructor = BunWasm.BufferConstructor & {
    alloc(size: number): Buffer;
    concat(chunks: readonly Uint8Array[]): Buffer;
  };
  type Input = string | ArrayBuffer | ArrayBufferView;
  type InputBytes = (data: Input, encoding?: string) => Uint8Array;
  type TimingSafeEqual = (a: Buffer, b: Buffer) => boolean;
  type KeyType = "secret" | "private" | "public";
  type ManagedCryptoKey = CryptoKey & { algorithm: Algorithm };
  type Algorithm = BunWasm.CryptoParameters & { hash?: globalThis.Algorithm };
  type OperationAlgorithm = Algorithm & { saltLength?: number; der?: boolean };
  type KeyMaterial = JsonWebKey & { kty: string };
  type NativeRecord = Omit<ReturnType<BunWasm.CryptoHostBridge["record"]>, "algorithm" | "key"> & {
    algorithm: Algorithm;
    key: KeyMaterial;
    type: KeyType;
  };
  type Record = Pick<NativeRecord, "algorithm" | "key" | "type">;
  type BackendResult = { key?: KeyMaterial; data?: string; verified?: boolean };
  interface Crypto extends BunWasm.CryptoHostBridge {
    record(key: CryptoKey): NativeRecord;
    makeKey(algorithm: Algorithm, type: KeyType, extractable: boolean, usages: KeyUsage[], key: KeyMaterial): ManagedCryptoKey;
    generate(algorithm: BunWasm.CryptoAlgorithm, extractable: boolean, usages: KeyUsage[]): { privateKey: ManagedCryptoKey; publicKey: ManagedCryptoKey };
    importKey(format: string, data: BunWasm.CryptoImportData | ArrayBuffer | ArrayBufferView, algorithm: BunWasm.CryptoAlgorithm, extractable: boolean, usages: KeyUsage[]): ManagedCryptoKey;
    exportKey(format: string, key: CryptoKey): ArrayBuffer;
    deriveBits(algorithm: BunWasm.CryptoAlgorithm, key: CryptoKey, length: number): ArrayBuffer;
    backend(operation: string, algorithm: object, extra?: object): BackendResult;
    algorithm(algorithm: BunWasm.CryptoAlgorithm): Algorithm;
    keyAlgorithm(algorithm: Algorithm, key: KeyMaterial): Algorithm;
  }
  type Writable = BunWasm.WorkerWritable;
  type WritableConstructor = new(options?: unknown) => Writable;
  interface Internal extends Pick<BunWasm.Internal, "realTimers" | "primordials"> {
    crypto: Crypto;
    native: BunWasm.Native & {
      randomBytes(size: number): Uint8Array;
      nodeCrypto: {
        // node_rsa.rs: op 0 publicEncrypt, 1 privateDecrypt, 2 privateEncrypt, 3 publicDecrypt.
        rsaCipher(op: number, jwk: string, padding: number, oaepHash: string | undefined, label: Uint8Array, input: Uint8Array): Uint8Array;
        keyEncoding(mode: number, data: Uint8Array, password: Uint8Array, cipher: string): Uint8Array;
        // node_cipher.rs: Bun's getCipherByName, undefined for an unknown cipher.
        cipherInfo(name: string): unknown;
      };
    };
    nodeCryptoIsKeyObject(value: unknown): boolean;
    builtin(name: "node:stream"): { Writable: WritableConstructor };
    require(name: "node_crypto_args"): Args;
    // node_digest.ts: Bun's digest names onto BoringSSL's short names.
    require(name: "node_digest"): { hmacName(name: string): string | undefined };
    // process_warning.ts: process.emitWarning's implementation, which a user cannot replace.
    require(name: "process_warning"): { emitWarning(process: object, warning: string, type: string, code: string): void };
    require(name: "process"): object;
  }
  // The part of node_crypto_args.ts this adapter uses.
  type Args = {
    argType(name: string, expected: string, value: unknown): TypeError;
    invalidArgValue(name: string, value: unknown, reason?: string): TypeError;
    operationFailed(message: string): Error;
    opensslError(packed: string, library: string, reason: string, code: string): Error;
    validateInt32(value: unknown, name: string, min?: number, max?: number): number;
    validateString(value: unknown, name: string): void;
    validateObject(value: unknown, name: string): void;
  };
  type ExportType = "pkcs8" | "spki" | "pkcs1" | "sec1";
  type ExportOptions = {
    format?: "jwk" | "pem" | "der" | RawFormat;
    type?: ExportType;
    cipher?: string;
    passphrase?: Input;
  };
  type RawFormat = "raw-public" | "raw-private" | "raw-seed";
  type RawExportOptions = {
    format: RawFormat;
    type?: unknown;
    passphrase?: unknown;
  };
  type KeyOptions = {
    key: Input | KeyObject | CryptoKey | JsonWebKey;
    format?: "jwk" | "pem" | "der" | RawFormat;
    asymmetricKeyType?: unknown;
    namedCurve?: unknown;
    context?: unknown;
    type?: ExportType;
    passphrase?: Input;
    padding?: number;
    saltLength?: number;
    dsaEncoding?: "der" | "ieee-p1363";
    oaepHash?: string;
    oaepLabel?: Input;
    encoding?: string;
  };
  type KeyInput = KeyOptions | Input | KeyObject | CryptoKey;
  type GeneratePairType = "rsa" | "rsa-pss" | "ec" | "ed25519" | "x25519";
  type GeneratePairOptions = {
    modulusLength?: number;
    publicExponent?: number;
    hashAlgorithm?: string;
    mgf1HashAlgorithm?: unknown;
    hash?: unknown;
    mgf1Hash?: unknown;
    saltLength?: unknown;
    namedCurve?: string;
    privateKeyEncoding?: ExportOptions;
    publicKeyEncoding?: ExportOptions;
  };
  type KeyPairValue = KeyObject | Buffer | string | JsonWebKey;
  type KeyPair<Value = KeyPairValue> = { privateKey: Value; publicKey: Value };
  type GenerateKeyCallback = (error: Error | null, key: KeyObject) => unknown;
  type GeneratePairCallback = (error: Error | null, publicKey: KeyPairValue, privateKey: KeyPairValue) => unknown;
  type SignCallback = (error: Error | null, signature: Buffer) => unknown;
  type VerifyCallback = (error: Error | null, verified: boolean) => unknown;
  type PemData = { format: ExportType; bytes: Buffer; private: boolean };
  interface KeyObject {
    readonly type: KeyType;
    readonly symmetricKeySize: number | undefined;
    readonly asymmetricKeyType: string | undefined;
    export(options?: ExportOptions): Buffer | string | JsonWebKey;
  }
}
(function (internal: CryptoKeys.Internal) {
  "use strict";
  const { Boolean } = internal.primordials;
  return (Buffer: CryptoKeys.BufferConstructor, inputBytes: CryptoKeys.InputBytes, timingSafeEqual: CryptoKeys.TimingSafeEqual) => {
    const c = internal.crypto;
    const records = new WeakMap<KeyObject, CryptoKeys.Record>();
    internal.nodeCryptoIsKeyObject = (value: unknown) => records.has(value as KeyObject);
    const constants = {
      RSA_PKCS1_PADDING: 1,
      RSA_NO_PADDING: 3,
      RSA_PKCS1_OAEP_PADDING: 4,
      RSA_PKCS1_PSS_PADDING: 6,
      RSA_PSS_SALTLEN_DIGEST: -1,
      RSA_PSS_SALTLEN_AUTO: -2,
      RSA_PSS_SALTLEN_MAX_SIGN: -2,
    };
    const error = (message: string) =>
      Object.assign(new TypeError(message), { code: "ERR_INVALID_ARG_TYPE" });
    const family = (a: { name: string }): string =>
      a.name.startsWith("RSA")
        ? "rsa"
        : a.name === "ECDSA"
          ? "ec"
          : a.name.toLowerCase();
    // Bun's ncrypto getDigestByName: "md5", "rsa-shaN" and "sha-N" in any case, then
    // BoringSSL's EVP_get_digestbyname table, whose names are case-sensitive. Only the
    // digests the backend has are listed. MD5 only signs; HKDF and OAEP have no MD5.
    const shaBits: Partial<Record<string, string>> = { "1": "SHA-1", "224": "SHA-224", "256": "SHA-256", "384": "SHA-384", "512": "SHA-512" };
    const digestTable: Partial<Record<string, string>> = { MD5: "MD5", md5: "MD5", "RSA-MD5": "MD5", md5WithRSAEncryption: "MD5" };
    for (const [bits, name] of Object.entries(shaBits)) {
      for (const alias of [`SHA${bits}`, `sha${bits}`, `RSA-SHA${bits}`, `sha${bits}WithRSAEncryption`]) digestTable[alias] = name;
    }
    for (const alias of ["dss1", "DSS1", "DSA-SHA", "dsaWithSHA", "DSA-SHA1", "dsaWithSHA1", "ecdsa-with-SHA1"]) digestTable[alias] = "SHA-1";
    const digestName = (name: string): string | undefined => {
      const lower = name.toLowerCase();
      if (lower === "md5") return "MD5";
      if (lower === "sha128") return "SHA-1";
      const bits = lower.startsWith("rsa-sha") ? lower.slice(7) : lower.startsWith("sha-") ? lower.slice(4) : undefined;
      return (bits !== undefined ? shaBits[bits] : undefined) ?? digestTable[name];
    };
    const hash = (name: unknown, signing = false): string => {
      const normalized = digestName(String(name));
      if (normalized === undefined || (normalized === "MD5" && !signing))
        throw Object.assign(new TypeError(`Invalid digest: ${String(name)}`), {
          code: "ERR_CRYPTO_INVALID_DIGEST",
        });
      return normalized;
    };
    // Node's curve names for the WebCrypto curves. Bun's Ec::GetCurveIdFromName accepts
    // the NIST name or the OpenSSL short name; it knows P-224 and secp256k1 too, which
    // BoringSSL here cannot build keys on.
    const curveNames: Partial<Record<string, string>> = { "P-256": "prime256v1", "P-384": "secp384r1", "P-521": "secp521r1" };
    const webCurve = (name: string): string | undefined =>
      curveNames[name] ? name : Object.keys(curveNames).find(curve => curveNames[curve] === name);
    const knownCurve = (name: string): boolean => webCurve(name) !== undefined || ["P-224", "secp224r1", "secp256k1"].includes(name);
    let nodeArgs: CryptoKeys.Args | undefined;
    const args = () => (nodeArgs ??= internal.require("node_crypto_args"));
    const incompatible = (message = "The selected key encoding is incompatible with the key type") =>
      Object.assign(new Error(message), { code: "ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS" });
    const rawFormats = ["raw-public", "raw-private", "raw-seed"];
    const invalidCurve = () => Object.assign(new TypeError("Invalid EC curve name"), { code: "ERR_CRYPTO_INVALID_CURVE" });
    function nodeRecord(key: unknown): CryptoKeys.Record {
      const r = records.get(key as KeyObject);
      if (!r) throw error("Expected a KeyObject");
      return r;
    }
    function fromCrypto(key: CryptoKey): KeyObject {
      const r = c.record(key);
      return make({ ...r, algorithm: r.algorithm, key: r.key });
    }
    function make(r: CryptoKeys.Record): KeyObject {
      const key = Object.create(KeyObject.prototype) as KeyObject;
      const algorithm: CryptoKeys.Algorithm =
        r.key.kty === "RSA"
          ? { ...r.algorithm, name: "RSASSA-PKCS1-v1_5" }
          : r.key.kty === "EC"
            ? { name: "ECDSA", namedCurve: r.algorithm.namedCurve }
            : r.algorithm;
      records.set(key, { ...r, algorithm });
      return key;
    }
    function equalityBytes(key: KeyObject): CryptoKeys.Buffer {
      const r = nodeRecord(key);
      if (r.type === "secret") return Buffer.from(c.decode(r.key.k));
      return importAsymmetric(key, false).export({
        format: "der",
        type: "spki",
      });
    }
    class KeyObject {
      constructor() {
        throw new TypeError("Illegal constructor");
      }
      static from(key: CryptoKey): KeyObject {
        return fromCrypto(key);
      }
      get type(): CryptoKeys.KeyType {
        return nodeRecord(this).type;
      }
      get symmetricKeySize(): number | undefined {
        const r = nodeRecord(this);
        return r.type === "secret" ? c.decode(r.key.k).length : undefined;
      }
      get asymmetricKeyType(): string | undefined {
        const r = nodeRecord(this);
        return r.type === "secret" ? undefined : family(r.algorithm);
      }
      get asymmetricKeyDetails() {
        const r = nodeRecord(this),
          a = r.algorithm;
        if (r.type === "secret") return undefined;
        if (a.modulusLength)
          return {
            modulusLength: a.modulusLength,
            publicExponent: a.publicExponent!.reduce(
              (n, b) => n * 256n + BigInt(b),
              0n,
            ),
          };
        if (a.namedCurve) return { namedCurve: curveNames[a.namedCurve] };
        return {};
      }
      export(options: CryptoKeys.ExportOptions & { format: "jwk" }): JsonWebKey;
      export(options: CryptoKeys.ExportOptions & { format: "der" }): CryptoKeys.Buffer;
      export(options: CryptoKeys.ExportOptions & { format: "pem" }): string;
      export(options?: CryptoKeys.ExportOptions): CryptoKeys.Buffer | string | JsonWebKey;
      export(options?: CryptoKeys.ExportOptions): CryptoKeys.Buffer | string | JsonWebKey {
        const r = nodeRecord(this);
        checkExportOptions(r, options);
        const encrypted =
          options?.cipher !== undefined || options?.passphrase !== undefined;
        if (encrypted && (r.type !== "private" || options?.format === "jwk"))
          throw Object.assign(
            new TypeError("Key encoding does not support encryption"),
            { code: "ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS" },
          );
        if (r.type === "secret" && options?.format !== "jwk")
          return Buffer.from(c.decode(r.key.k));
        if (rawFormats.includes(String(options?.format))) return exportRaw(r, options as CryptoKeys.RawExportOptions);
        const format = options?.format || "pem";
        if (format === "jwk") return { ...r.key };
        if (r.type === "secret" || !["pem", "der"].includes(format))
          throw error("Invalid key format");
        const type = options?.type || (r.type === "private" ? "pkcs8" : "spki");
        const key = c.makeKey(
          r.algorithm,
          r.type,
          true,
          r.type === "private"
            ? privateUsages(r.algorithm)
            : publicUsages(r.algorithm),
          r.key,
        );
        if (encrypted) {
          if (
            typeof options!.cipher !== "string" ||
            options!.passphrase === undefined
          )
            throw Object.assign(
              new TypeError(
                `The property 'options.cipher' is invalid. Received ${String(options!.cipher)}`,
              ),
              { code: "ERR_INVALID_ARG_VALUE" },
            );
          const mode =
            format === "der"
              ? type === "pkcs8"
                ? 3
                : undefined
              : ({ pkcs8: 2, pkcs1: 4, sec1: 5 } as Partial<Record<CryptoKeys.ExportType, number>>)[type];
          if (mode === undefined)
            throw Object.assign(
              new TypeError("Key encoding does not support encryption"),
              { code: "ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS" },
            );
          const encoded = keyEncoding(
            mode,
            c.exportKey("pkcs8", key),
            options!.passphrase,
            options!.cipher,
          );
          return format === "pem" ? encoded.toString() : encoded;
        }
        const der = Buffer.from(
          type === "pkcs1" || type === "sec1"
            ? c.decode(
                c.backend("export", r.algorithm, {
                  format: type === "pkcs1" ? `pkcs1-${r.type}` : type,
                  key: r.key,
                }).data,
              )
            : c.exportKey(type, key),
        );
        if (format === "der") return der;
        const label = {
          pkcs8: "PRIVATE KEY",
          spki: "PUBLIC KEY",
          pkcs1: r.type === "private" ? "RSA PRIVATE KEY" : "RSA PUBLIC KEY",
          sec1: "EC PRIVATE KEY",
        }[type];
        const encoded = der
          .toString("base64")
          .match(/.{1,64}/g)!
          .join("\n");
        return `-----BEGIN ${label}-----\n${encoded}\n-----END ${label}-----\n`;
      }
      equals(other: unknown): boolean {
        if (!records.has(other as KeyObject))
          throw Object.assign(
            new TypeError(
              `The "otherKeyObject" argument must be an instance of KeyObject. Received type ${typeof other} (${String(other)})`,
            ),
            { code: "ERR_INVALID_ARG_TYPE" },
          );
        const r = nodeRecord(this),
          b = nodeRecord(other);
        if (r.type !== b.type) return false;
        const aBytes = equalityBytes(this),
          bBytes = equalityBytes(other as KeyObject);
        return (
          aBytes.length === bBytes.length && timingSafeEqual(aBytes, bBytes)
        );
      }
      toCryptoKey(algorithm: BunWasm.CryptoAlgorithm, extractable: boolean, keyUsages: KeyUsage[]): CryptoKey {
        const r = nodeRecord(this);
        return c.importKey(
          r.type === "secret" ? "raw" : "jwk",
          r.type === "secret" ? c.decode(r.key.k) : { ...r.key },
          algorithm,
          extractable,
          keyUsages,
        );
      }
      get [Symbol.toStringTag]() {
        return "KeyObject";
      }
    }
    function privateUsages(a: { name: string }): KeyUsage[] {
      return ["ECDH", "X25519"].includes(a.name)
        ? ["deriveBits"]
        : a.name === "RSA-OAEP"
          ? ["decrypt"]
          : ["sign"];
    }
    function publicUsages(a: { name: string }): KeyUsage[] {
      return ["ECDH", "X25519"].includes(a.name)
        ? []
        : a.name === "RSA-OAEP"
          ? ["encrypt"]
          : ["verify"];
    }
    function createSecretKey(key: CryptoKeys.Input, encoding?: string): KeyObject {
      const bytes = inputBytes(key, encoding);
      return make({
        type: "secret",
        algorithm: {
          name: "HMAC",
          hash: { name: "SHA-256" },
          length: bytes.length * 8,
        },
        key: { kty: "oct", k: Buffer.from(bytes).toString("base64url") },
      });
    }
    // Node's parseKeyEncoding: options is an object (a secret key may omit it), and an
    // asymmetric key needs a format.
    function checkExportOptions(r: CryptoKeys.Record, options: unknown): void {
      const missing = options === undefined && r.type !== "secret";
      if (missing || (options !== undefined && (options === null || typeof options !== "object")))
        throw args().argType("options", "object", options);
      if (r.type !== "secret" && (options as CryptoKeys.ExportOptions).format === undefined)
        throw args().invalidArgValue("options.format", undefined);
    }
    // KeyObject.export's raw formats, with the checks of Bun's KeyObject::exportRaw.
    function exportRaw(r: CryptoKeys.Record, options: CryptoKeys.RawExportOptions): CryptoKeys.Buffer {
      const { format, type } = options;
      if (r.type === "private" && options.passphrase !== undefined)
        throw incompatible(`The selected key encoding ${format} does not support encryption.`);
      if (format !== "raw-public" && r.type !== "private") throw args().invalidArgValue("options.format", format);
      const ec = r.key.kty === "EC";
      if (format === "raw-seed" || (!ec && r.key.kty !== "OKP")) throw incompatible();
      if (format === "raw-private") return Buffer.from(c.decode(r.key.d!));
      if (!ec) return Buffer.from(c.decode(r.key.x!));
      if (type !== undefined && type !== "compressed" && type !== "uncompressed")
        throw args().invalidArgValue("options.type", type, "must be one of: 'compressed', 'uncompressed'");
      return ecPoint(r.key, type === "compressed");
    }
    // An SEC1 point from JWK coordinates, which the backend pads to the field size.
    function ecPoint(key: JsonWebKey, compressed: boolean): CryptoKeys.Buffer {
      const x = c.decode(key.x!), y = c.decode(key.y!);
      if (compressed) return Buffer.concat([Uint8Array.of(2 + (y[y.length - 1] & 1)), x]);
      return Buffer.concat([Uint8Array.of(4), x, y]);
    }
    // createPrivateKey and createPublicKey with a raw format, as Bun's
    // KeyObject::getKeyObjectHandleFromRaw checks them.
    function importRaw(options: CryptoKeys.KeyOptions, wantPrivate: boolean): KeyObject {
      const format = options.format as string;
      if (wantPrivate && format === "raw-public") throw args().invalidArgValue("key.format", format);
      const data = options.key;
      if (!ArrayBuffer.isView(data) && !(data instanceof ArrayBuffer))
        throw args().argType("key.key", "ArrayBuffer, Buffer, TypedArray, or DataView", data);
      const type: unknown = options.asymmetricKeyType;
      if (typeof type !== "string") throw args().argType("key.asymmetricKeyType", "string", type);
      if (type === "ec" && typeof options.namedCurve !== "string") throw args().argType("key.namedCurve", "string", options.namedCurve);
      const okp = ({ ed25519: "Ed25519", x25519: "X25519" } as Partial<Record<string, string>>)[type.toLowerCase()];
      const invalid = (reason: string) => args().invalidArgValue("key", undefined, reason);
      if (type !== "ec" && !okp && !["ed448", "x448"].includes(type.toLowerCase())) {
        if (/^(ml-dsa-|ml-kem-|slh-dsa-)/.test(type)) throw invalid("Unsupported key type");
        if (["rsa", "rsa-pss", "dsa", "dh"].includes(type)) throw incompatible();
        throw invalid(`Invalid asymmetricKeyType: ${type}`);
      }
      if (format === "raw-seed") throw incompatible();
      const curve = type === "ec" ? webCurve(options.namedCurve as string) : undefined;
      if (type === "ec" && !knownCurve(options.namedCurve as string)) throw invalidCurve();
      // Ed448, X448 and the curves knownCurve names but BoringSSL lacks have no keys here.
      if (!okp && curve === undefined) throw invalid("Invalid key data");
      const a = curve ? { name: "ECDSA", namedCurve: curve } : { name: okp! };
      let parsed: CryptoKeys.KeyMaterial;
      try {
        parsed = c.backend("import", c.algorithm(a), {
          format: format === "raw-public" ? "raw" : "raw-private",
          data: c.encode(inputBytes(data)),
        }).key!;
      } catch {
        throw invalid("Invalid key data");
      }
      const keyType = format === "raw-public" ? "public" : "private";
      const record = { algorithm: c.keyAlgorithm(c.algorithm(a), parsed), type: keyType, key: parsed } as const;
      return wantPrivate || keyType === "public" ? make(record) : publicPart(record);
    }
    // An options object, as opposed to key material passed directly.
    function isOptions(input: CryptoKeys.KeyInput): input is CryptoKeys.KeyOptions {
      return (
        Boolean(input) &&
        typeof input === "object" &&
        !(input instanceof KeyObject) &&
        !ArrayBuffer.isView(input) &&
        !(input instanceof ArrayBuffer) &&
        !c.isKey(input)
      );
    }
    function parseInput(input: CryptoKeys.KeyInput): CryptoKeys.KeyOptions {
      return isOptions(input) ? ({ ...input } as CryptoKeys.KeyOptions) : { key: input };
    }
    function keyEncoding(mode: number, data: CryptoKeys.Input, password?: CryptoKeys.Input, cipher = ""): CryptoKeys.Buffer {
      const pass =
        password === undefined ? Buffer.alloc(0) : inputBytes(password);
      if (pass.byteLength > 1024)
        throw Object.assign(new RangeError("Passphrase is too long"), {
          code: "ERR_OUT_OF_RANGE",
        });
      let encoded: Uint8Array;
      try {
        encoded = internal.native.nodeCrypto.keyEncoding(mode, inputBytes(data), pass, cipher);
      } catch (error) {
        // Reading a key reports BoringSSL's error, as Bun does (BAD_DECRYPT for a wrong
        // passphrase).
        if (mode <= 1) throw error;
        throw Object.assign(new Error("Failed to encrypt private key"), { code: "ERR_CRYPTO_UNKNOWN_CIPHER", cause: error });
      }
      return Buffer.from(encoded.buffer, encoded.byteOffset, encoded.byteLength);
    }
    // The PEM blocks of a key input, in order: label, base64 body (with any RFC 1421 headers)
    // and the whole block text.
    function pemBlocks(key: unknown): { label: string; body: string; text: string }[] {
      const bytes = ArrayBuffer.isView(key) || key instanceof ArrayBuffer ? inputBytes(key) : key;
      const pem = typeof key === "string" ? key : Buffer.from(bytes).toString();
      return Array.from(pem.matchAll(/-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/g), match => ({
        label: match[1],
        body: match[2],
        text: match[0],
      }));
    }
    const pemBase64 = (body: string) => Buffer.from(body.replace(/\s/g, ""), "base64");
    const privateLabels: Partial<Record<string, CryptoKeys.ExportType>> = {
      "PRIVATE KEY": "pkcs8",
      "ENCRYPTED PRIVATE KEY": "pkcs8",
      "RSA PRIVATE KEY": "pkcs1",
      "EC PRIVATE KEY": "sec1",
    };
    const noStartLine = () => args().opensslError("0900006e", "PEM routines", "NO_START_LINE", "ERR_OSSL_PEM_NO_START_LINE");
    // BoringSSL's PEM_read_bio_PrivateKey: the first private key block, decrypted with the
    // passphrase when it is encrypted.
    function readPrivatePem(blocks: ReturnType<typeof pemBlocks>, password?: CryptoKeys.Input): CryptoKeys.PemData {
      const block = blocks.find(candidate => privateLabels[candidate.label] !== undefined);
      if (!block) throw noStartLine();
      const encrypted = block.label === "ENCRYPTED PRIVATE KEY" || /^Proc-Type: *4, *ENCRYPTED/m.test(block.body);
      if (!encrypted) return { format: privateLabels[block.label]!, bytes: pemBase64(block.body), private: true };
      if (password === undefined)
        throw Object.assign(new TypeError("Passphrase required for encrypted key"), { code: "ERR_MISSING_PASSPHRASE" });
      return { format: "pkcs8", bytes: keyEncoding(0, Buffer.from(block.text), password), private: true };
    }
    // ncrypto's ParsePublicKeyPEM tries SubjectPublicKeyInfo, then PKCS#1 RSAPublicKey, then a
    // certificate's subject public key, each anywhere in the input; a public operation then
    // falls back to a private key. A private operation reads only private keys.
    function readPem(key: unknown, password: CryptoKeys.Input | undefined, wantPrivate: boolean): CryptoKeys.PemData {
      const blocks = pemBlocks(key);
      if (wantPrivate) return readPrivatePem(blocks, password);
      const find = (label: string) => blocks.find(block => block.label === label);
      const spki = find("PUBLIC KEY");
      if (spki) return { format: "spki", bytes: pemBase64(spki.body), private: false };
      const pkcs1 = find("RSA PUBLIC KEY");
      if (pkcs1) return { format: "pkcs1", bytes: pemBase64(pkcs1.body), private: false };
      const certificate = find("CERTIFICATE");
      if (certificate)
        return { format: "spki", bytes: Buffer.from(internal.native.x509("publicKey", pemBase64(certificate.body))), private: false };
      return readPrivatePem(blocks, password);
    }
    const keyObjectType = (type: string, expected: string) =>
      Object.assign(new TypeError(`Invalid key object type ${type}, expected ${expected}.`), { code: "ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE" });
    // ncrypto's IsRSAPrivateKey: an RSAPrivateKey SEQUENCE opens with the one-byte version
    // INTEGER 0 or 1, an RSAPublicKey with the modulus.
    function pkcs1Private(der: Uint8Array): boolean {
      if (der.length < 2 || der[0] !== 0x30) return false;
      const long = der[1] & 0x80 ? der[1] & 0x7f : 0;
      if (long > 4) return false;
      const offset = 2 + long;
      let length = long ? 0 : der[1];
      for (let i = 2; i < offset; i++) length = length * 256 + der[i];
      return length >= 3 && offset + 3 <= der.length && der[offset] === 2 && der[offset + 1] === 1 && (der[offset + 2] & 0xfe) === 0;
    }
    // Node's prepareAsymmetricKey decodes a string key with options.encoding.
    function keyMaterial(options: CryptoKeys.KeyOptions): CryptoKeys.KeyOptions["key"] {
      const { key, encoding } = options;
      if (typeof key !== "string" || options.format === "jwk" || encoding === undefined) return key;
      return cipherBytes(key, "key", encoding);
    }
    // DER key bytes: encrypted PKCS#8 is decrypted first, and a PKCS#1 key read as a public
    // key may hold a private key.
    function readDer(key: CryptoKeys.Input, options: CryptoKeys.KeyOptions, format: CryptoKeys.ExportType, wantPrivate: boolean): CryptoKeys.PemData {
      const bytes = inputBytes(key);
      if (options.passphrase !== undefined && (options.type === undefined || options.type === "pkcs8"))
        return { format: "pkcs8", bytes: keyEncoding(1, bytes, options.passphrase), private: true };
      const isPrivate = wantPrivate || (format === "pkcs1" && pkcs1Private(bytes));
      return { format, bytes: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), private: isPrivate };
    }
    function importAsymmetric(input: CryptoKeys.KeyInput, wantPrivate: boolean): KeyObject {
      const options = parseInput(input);
      const key = keyMaterial(options);
      if (key instanceof KeyObject || c.isKey(key)) {
        const r = key instanceof KeyObject ? nodeRecord(key) : c.record(key);
        if (r.type === "secret" || (wantPrivate && r.type !== "private"))
          throw keyObjectType(r.type, wantPrivate ? "private" : "private or public");
        if (wantPrivate) return make({ ...r });
        return publicPart(r);
      }
      if (rawFormats.includes(String(options.format))) return importRaw(options, wantPrivate);
      const jwk = options.format === "jwk";
      let format: CryptoKeys.ExportType = options.type || (wantPrivate ? "pkcs8" : "spki"),
        bytes: CryptoKeys.Input | JsonWebKey,
        isPrivateEncoding = wantPrivate;
      if (jwk) bytes = key as JsonWebKey;
      else if (typeof key === "string" || options.format !== "der") {
        const decoded = readPem(key, options.passphrase, wantPrivate);
        format = decoded.format;
        bytes = decoded.bytes;
        isPrivateEncoding = decoded.private;
      } else {
        const decoded = readDer(key as CryptoKeys.Input, options, format, wantPrivate);
        format = decoded.format;
        bytes = decoded.bytes;
        isPrivateEncoding = decoded.private;
      }
      const attempts = [
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        { name: "ECDSA", namedCurve: "P-256" },
        { name: "ECDSA", namedCurve: "P-384" },
        { name: "ECDSA", namedCurve: "P-521" },
        { name: "Ed25519" },
        { name: "X25519" },
      ];
      for (const a of attempts) {
        try {
          const parsed = c.backend("import", c.algorithm(a), {
            format: jwk
              ? "jwk"
              : format === "pkcs1"
                ? `pkcs1-${isPrivateEncoding ? "private" : "public"}`
                : format,
            data: c.encode(jwk ? Buffer.from(JSON.stringify(key)) : bytes),
          }).key!;
          const type = parsed.d ? "private" : "public";
          const result = c.makeKey(
            c.keyAlgorithm(c.algorithm(a), parsed),
            type,
            true,
            type === "private" ? privateUsages(a) : publicUsages(a),
            parsed,
          );
          const r = c.record(result);
          if (wantPrivate && r.type !== "private") continue;
          return wantPrivate ? fromCrypto(result) : publicPart(r);
        } catch {}
      }
      // Bun's getKeyObjectHandleFromJwk names a JWK whose EC point or RSA components fail.
      const kty = jwk ? (key as JsonWebKey).kty : undefined;
      if (kty === "EC" || kty === "RSA")
        throw Object.assign(new TypeError(`Invalid JWK ${kty} key`), { code: "ERR_CRYPTO_INVALID_JWK" });
      // BoringSSL's decode errors for DER private keys, as Bun reports them.
      if (options.format === "der" && isPrivateEncoding && format === "pkcs1")
        throw args().opensslError("06000066", "public key routines", "DECODE_ERROR", "ERR_OSSL_EVP_DECODE_ERROR");
      if (options.format === "der" && isPrivateEncoding && format === "pkcs8" && options.passphrase === undefined)
        throw args().opensslError("0c00006d", "ASN.1 encoding routines", "DECODE_ERROR", "ERR_OSSL_ASN1_DECODE_ERROR");
      throw Object.assign(new Error("Failed to read asymmetric key"), {
        code: "ERR_OSSL_ASN1_HEADER_TOO_LONG",
      });
    }
    function publicPart(r: CryptoKeys.Record): KeyObject {
      const key = { ...r.key };
      for (const name of ["d", "p", "q", "dp", "dq", "qi"] satisfies (keyof JsonWebKey)[]) delete key[name];
      return make({ ...r, type: "public", key });
    }
    function createPrivateKey(input: CryptoKeys.KeyInput): KeyObject {
      const options = parseInput(input);
      if (options.key instanceof KeyObject || c.isKey(options.key))
        throw error("The key argument must be encoded key data");
      return importAsymmetric(options, true);
    }
    function createPublicKey(input: CryptoKeys.KeyInput): KeyObject {
      const options = parseInput(input),
        key = options.key;
      const type =
        key instanceof KeyObject
          ? nodeRecord(key).type
          : c.isKey(key)
            ? c.record(key).type
            : undefined;
      if (type === "public" || type === "secret") throw keyObjectType(type, "private");
      return importAsymmetric(options, false);
    }
    function generateKeySync(type: "hmac" | "aes", options: { length: number }): KeyObject {
      if (type !== "hmac" && type !== "aes")
        throw Object.assign(new TypeError("Unsupported key type"), {
          code: "ERR_INVALID_ARG_VALUE",
        });
      const length = options?.length;
      // Node's generateKey validation: AES takes one of three lengths; HMAC any whole
      // number of bits from 8 to 2^31 - 1.
      if (type === "aes" && ![128, 192, 256].includes(length))
        throw Object.assign(new TypeError("The property 'options.length' must be one of: 128, 192, 256"), {
          code: "ERR_INVALID_ARG_VALUE",
        });
      if (typeof length !== "number") throw args().argType("options.length", "number", length);
      if (!Number.isInteger(length) || length < 8 || length > 0x7fffffff)
        throw Object.assign(
          new RangeError(`The value of "options.length" is out of range. It must be >= 8 && <= 2147483647. Received ${length}`),
          { code: "ERR_OUT_OF_RANGE" },
        );
      return createSecretKey(
        internal.native.randomBytes(Math.floor(length / 8)),
      );
    }
    function generateKey(type: "hmac" | "aes", options: { length: number }, callback: CryptoKeys.GenerateKeyCallback): void;
    function generateKey(type: "hmac" | "aes", options: { length: number }, callback: CryptoKeys.GenerateKeyCallback): void {
      if (typeof callback !== "function")
        throw error("Callback must be a function");
      internal.realTimers.setImmediate(() => {
        let key: KeyObject;
        try {
          key = generateKeySync(type, options);
        } catch (e) {
          (callback as (error: Error) => unknown)(e as Error);
          return;
        }
        callback(null, key);
      });
    }
    type PairJob = () => CryptoKeys.KeyPair;
    const encodingFormats = ["pem", "der", "jwk", "raw-public", "raw-private", "raw-seed"];
    // Bun's parseKeyEncoding (CryptoUtil.cpp) for one of generateKeyPair's output encodings:
    // a format, a type that fits the key type and the side, and encryption on the private side.
    function checkPairEncoding(keyType: string, encoding: unknown, side: "public" | "private"): void {
      if (encoding === undefined || encoding === null) return;
      const name = `options.${side}KeyEncoding`;
      if (typeof encoding !== "object" && typeof encoding !== "function") throw args().invalidArgValue(name, encoding);
      const format: unknown = Reflect.get(encoding, "format");
      const type: unknown = Reflect.get(encoding, "type");
      if (typeof format !== "string" || !encodingFormats.includes(format)) throw args().invalidArgValue(`${name}.format`, format);
      checkPairEncodingType(keyType, format, type, side === "public", name);
      if (side === "private") checkPairEncryption(encoding, format, type, name);
    }
    // Bun's parseKeyFormatAndType and parseKeyType.
    function checkPairEncodingType(keyType: string, format: string, type: unknown, isPublic: boolean, name: string): void {
      const invalid = (option: string, value: unknown) => args().invalidArgValue(`${name}.${option}`, value);
      if (format === "raw-public" || format === "raw-private" || format === "raw-seed") {
        if (isPublic !== (format === "raw-public")) throw invalid("format", format);
        if (type !== undefined && (!isPublic || (type !== "compressed" && type !== "uncompressed"))) throw invalid("type", type);
        return;
      }
      if (type === undefined && format === "jwk") return;
      const onlyFor = (expected: string, family: string) => {
        if (keyType !== expected) throw incompatible(`The selected key encoding ${String(type)} can only be used for ${family} keys.`);
      };
      if (type === "pkcs1") return onlyFor("rsa", "RSA");
      if (type === "spki" && isPublic) return;
      if (type === "pkcs8" && !isPublic) return;
      if (type === "sec1" && !isPublic) return onlyFor("ec", "EC");
      throw invalid("type", type);
    }
    // Bun's parseKeyEncoding for an output private key: a string cipher BoringSSL knows, with a
    // string or buffer passphrase, and no encryption for raw formats or DER PKCS#1 and SEC1.
    function checkPairEncryption(encoding: object, format: string, type: unknown, name: string): void {
      const cipher: unknown = Reflect.get(encoding, "cipher");
      const passphrase: unknown = Reflect.get(encoding, "passphrase");
      Reflect.get(encoding, "encoding");
      if (rawFormats.includes(format) && (cipher != null || passphrase !== undefined))
        throw incompatible("The selected key encoding raw format does not support encryption.");
      if (cipher == null) {
        if (passphrase !== undefined) throw args().invalidArgValue(`${name}.cipher`, cipher);
        return;
      }
      if (typeof cipher !== "string") throw args().invalidArgValue(`${name}.cipher`, cipher);
      if (format === "der" && (type === "pkcs1" || type === "sec1"))
        throw incompatible(`The selected key encoding ${type} does not support encryption.`);
      if (typeof passphrase !== "string" && !ArrayBuffer.isView(passphrase) && !(passphrase instanceof ArrayBuffer))
        throw args().invalidArgValue(`${name}.passphrase`, passphrase);
      if (internal.native.nodeCrypto.cipherInfo(cipher) === undefined)
        throw Object.assign(new Error("Unknown cipher"), { code: "ERR_CRYPTO_UNKNOWN_CIPHER" });
    }
    // Bun's RsaKeyPairJobCtx::fromJS (CryptoGenRsaKeyPair.cpp): the options object, the
    // required uint32 modulus length and the optional uint32 exponent, then for "rsa-pss" its
    // hash options.
    function rsaKeyPair(type: "rsa" | "rsa-pss", options: unknown): PairJob {
      args().validateObject(options, "options");
      const o = options as CryptoKeys.GeneratePairOptions;
      const modulusLength = args().validateInt32(o.modulusLength, "options.modulusLength", 0, 0xffffffff);
      const exponentValue: unknown = o.publicExponent;
      const exponent = exponentValue == null ? 65537 : args().validateInt32(exponentValue, "options.publicExponent", 0, 0xffffffff);
      if (exponent < 3 || exponent % 2 === 0)
        throw Object.assign(new RangeError("publicExponent is invalid"), { code: "ERR_OUT_OF_RANGE" });
      if (type === "rsa-pss") {
        checkRsaPssOptions(o);
        // Bun's BoringSSL refuses EVP_PKEY_RSA_PSS key generation, and so does this one.
        return () => {
          throw args().opensslError("06000080", "public key routines", "UNSUPPORTED_ALGORITHM", "ERR_OSSL_EVP_UNSUPPORTED_ALGORITHM");
        };
      }
      const bytes = [exponent >>> 24, (exponent >>> 16) & 255, (exponent >>> 8) & 255, exponent & 255];
      return pairJob({ name: "RSASSA-PKCS1-v1_5", modulusLength, publicExponent: new Uint8Array(bytes), hash: "SHA-256" }, o);
    }
    // The "rsa-pss" hash options: every option is read, then checked; each deprecated name
    // warns (DEP0154) through the runtime's own warning path before its check, so an error
    // thrown while warning propagates, and the deprecated name then wins. Bun's conflict check
    // compares the wrong views and never fires. Digests use ncrypto's Digest::FromName.
    function checkRsaPssOptions(options: CryptoKeys.GeneratePairOptions): void {
      const { hash: oldHash, mgf1Hash: oldMgf1Hash, hashAlgorithm, mgf1HashAlgorithm, saltLength } = options;
      if (saltLength !== undefined) args().validateInt32(saltLength, "options.saltLength", 0);
      if (hashAlgorithm !== undefined) args().validateString(hashAlgorithm, "options.hashAlgorithm");
      if (mgf1HashAlgorithm !== undefined) args().validateString(mgf1HashAlgorithm, "options.mgf1HashAlgorithm");
      const deprecated = (name: string, value: unknown, current: unknown): unknown => {
        if (value === undefined) return current;
        const warning = `"options.${name}" is deprecated, use "options.${name}Algorithm" instead.`;
        internal.require("process_warning").emitWarning(internal.require("process"), warning, "DeprecationWarning", "DEP0154");
        args().validateString(value, `options.${name}`);
        return value;
      };
      const md = deprecated("hash", oldHash, hashAlgorithm);
      const mgf1Md = deprecated("mgf1Hash", oldMgf1Hash, mgf1HashAlgorithm);
      const known = (name: unknown) => internal.require("node_digest").hmacName(String(name)) !== undefined;
      if (md !== undefined && !known(md))
        throw Object.assign(new TypeError(`Invalid digest: ${String(md)}`), { code: "ERR_CRYPTO_INVALID_DIGEST" });
      if (mgf1Md !== undefined && !known(mgf1Md))
        throw Object.assign(new TypeError(`Invalid MGF1 digest: ${String(mgf1Md)}`), { code: "ERR_CRYPTO_INVALID_DIGEST" });
    }
    // Bun's EcKeyPairJobCtx::fromJS: the options object and a string curve Bun knows. A curve
    // Bun builds keys on that BoringSSL here lacks (P-224, secp256k1) fails in the job; Bun
    // generates such a key and then fails a JWK export of a P-224 key, so that error comes first.
    function ecKeyPair(options: unknown): PairJob {
      args().validateObject(options, "options");
      const o = options as CryptoKeys.GeneratePairOptions;
      const named: unknown = o.namedCurve;
      args().validateString(named, "options.namedCurve");
      const curve = webCurve(named as string);
      if (curve !== undefined) return pairJob({ name: "ECDSA", namedCurve: curve }, o);
      if (!knownCurve(named as string)) throw invalidCurve();
      const jwk = o.publicKeyEncoding?.format === "jwk" || o.privateKeyEncoding?.format === "jwk";
      const failure = jwk && (named === "P-224" || named === "secp224r1")
        ? Object.assign(new Error("Unsupported JWK EC curve: secp224r1."), { code: "ERR_CRYPTO_JWK_UNSUPPORTED_CURVE" })
        : args().opensslError("0f00007b", "elliptic curve routines", "UNKNOWN_GROUP", "ERR_OSSL_EC_UNKNOWN_GROUP");
      return () => {
        throw failure;
      };
    }
    // Generation and export, the part Bun runs as a job.
    function pairJob(a: BunWasm.CryptoParameters, options: CryptoKeys.GeneratePairOptions | undefined): PairJob {
      return () => {
        const pair = c.generate(a, true, privateUsages(a).concat(publicUsages(a)));
        const privateKey = fromCrypto(pair.privateKey), publicKey = fromCrypto(pair.publicKey);
        return {
          privateKey: options?.privateKeyEncoding ? privateKey.export(options.privateKeyEncoding) : privateKey,
          publicKey: options?.publicKeyEncoding ? publicKey.export(options.publicKeyEncoding) : publicKey,
        };
      };
    }
    // Bun's jsGenerateKeyPair and jsGenerateKeyPairSync (CryptoGenKeyPair.cpp): the type, both
    // encodings, the options object, then the key type's own options, all before any work.
    function prepareKeyPair(type: unknown, options: unknown): PairJob {
      args().validateString(type, "type");
      const holder = options !== null && (typeof options === "object" || typeof options === "function") ? options : undefined;
      const publicEncoding: unknown = holder && Reflect.get(holder, "publicKeyEncoding");
      const privateEncoding: unknown = holder && Reflect.get(holder, "privateKeyEncoding");
      checkPairEncoding(type as string, publicEncoding, "public");
      checkPairEncoding(type as string, privateEncoding, "private");
      if (options !== undefined) args().validateObject(options, "options");
      if (type === "rsa" || type === "rsa-pss") return rsaKeyPair(type, options);
      if (type === "ec") return ecKeyPair(options);
      if (type === "ed25519" || type === "x25519")
        return pairJob({ name: type === "ed25519" ? "Ed25519" : "X25519" }, options as CryptoKeys.GeneratePairOptions | undefined);
      throw args().invalidArgValue("type", type, "must be a supported key type");
    }
    function generateKeyPairSync(type: CryptoKeys.GeneratePairType, options?: CryptoKeys.GeneratePairOptions & { privateKeyEncoding?: undefined; publicKeyEncoding?: undefined }): CryptoKeys.KeyPair<KeyObject>;
    function generateKeyPairSync(type: CryptoKeys.GeneratePairType, options?: CryptoKeys.GeneratePairOptions): CryptoKeys.KeyPair;
    function generateKeyPairSync(type: CryptoKeys.GeneratePairType, options?: CryptoKeys.GeneratePairOptions): CryptoKeys.KeyPair {
      return prepareKeyPair(type, options)();
    }
    function generateKeyPair(type: CryptoKeys.GeneratePairType, callback: CryptoKeys.GeneratePairCallback): void;
    function generateKeyPair(type: CryptoKeys.GeneratePairType, options: CryptoKeys.GeneratePairOptions | undefined, callback: CryptoKeys.GeneratePairCallback): void;
    function generateKeyPair(type: CryptoKeys.GeneratePairType, options: CryptoKeys.GeneratePairOptions | CryptoKeys.GeneratePairCallback | undefined, callback?: CryptoKeys.GeneratePairCallback): void {
      if (typeof options === "function") {
        callback = options;
        options = undefined;
      }
      if (typeof callback !== "function") throw args().argType("callback", "function", callback);
      const done = callback;
      // Argument errors throw here; generation and export errors reach the callback.
      const job = prepareKeyPair(type, options);
      internal.realTimers.setImmediate(() => {
        let pair: CryptoKeys.KeyPair;
        try {
          pair = job();
        } catch (e) {
          (done as (error: Error) => unknown)(e as Error);
          return;
        }
        done(null, pair.publicKey, pair.privateKey);
      });
    }
    function signVerify(verify: false, digest: string | null | undefined, data: CryptoKeys.Input, input: CryptoKeys.KeyInput, signature?: undefined): CryptoKeys.Buffer;
    function signVerify(verify: true, digest: string | null | undefined, data: CryptoKeys.Input, input: CryptoKeys.KeyInput, signature: string): boolean;
    // A signature arrives already encoded: verify() reads its bytes before the key's options.
    function signVerify(verify: boolean, digest: string | null | undefined, data: CryptoKeys.Input, input: CryptoKeys.KeyInput, signature?: string): CryptoKeys.Buffer | boolean {
      const options = parseInput(input);
      // Node's getIntOption: an int32 or undefined.
      for (const name of ["padding", "saltLength"] as const) {
        const value: unknown = options[name];
        if (value !== undefined && !(Number.isInteger(value) && (value as number) >= -(2 ** 31) && (value as number) < 2 ** 31))
          throw args().invalidArgValue(`options.${name}`, value);
      }
      const key = importAsymmetric(options, !verify);
      // Only Ed448 takes a signing context, and BoringSSL has no Ed448.
      if (options.context !== undefined) throw args().operationFailed("Context parameter is unsupported");
      const r = nodeRecord(key),
        a: CryptoKeys.OperationAlgorithm = { ...r.algorithm };
      if (a.name === "X25519") throw error("Key cannot sign");
      if (a.name === "Ed25519" && digest != null)
        throw Object.assign(new Error("Ed25519 does not accept a digest"), {
          code: "ERR_OSSL_EVP_COMMAND_NOT_SUPPORTED",
        });
      if (a.name !== "Ed25519") a.hash = { name: hash(digest, true) };
      // BoringSSL signs MD5 only with RSA keys.
      if (a.hash?.name === "MD5" && family(a) !== "rsa")
        throw args().opensslError("0600006f", "public key routines", "INVALID_DIGEST_TYPE", "ERR_OSSL_EVP_INVALID_DIGEST_TYPE");
      if (family(a) === "rsa") {
        const padding = options.padding;
        if (padding !== undefined &&
            ![constants.RSA_PKCS1_PADDING, constants.RSA_PKCS1_PSS_PADDING].includes(padding))
          throw Object.assign(new Error("Illegal or unsupported padding mode"), {
            code: padding === constants.RSA_NO_PADDING
              ? "ERR_OSSL_EVP_INVALID_PADDING_MODE"
              : "ERR_OSSL_EVP_ILLEGAL_OR_UNSUPPORTED_PADDING_MODE",
          });
        a.name =
          padding === constants.RSA_PKCS1_PSS_PADDING
            ? "RSA-PSS"
            : "RSASSA-PKCS1-v1_5";
        a.saltLength = options.saltLength ?? -2;
      }
      if (
        options.dsaEncoding !== undefined &&
        !["der", "ieee-p1363"].includes(options.dsaEncoding)
      )
        throw Object.assign(
          new TypeError(
            `The property 'options.dsaEncoding' is invalid. Received '${options.dsaEncoding}'`,
          ),
          { code: "ERR_INVALID_ARG_VALUE" },
        );
      a.der = options.dsaEncoding !== "ieee-p1363";
      const result = c.backend(verify ? "verify" : "sign", a, {
        key: r.key,
        data: c.encode(inputBytes(data)),
        ...(verify ? { signature } : {}),
      });
      return verify ? result.verified! : Buffer.from(c.decode(result.data));
    }
    // Bun's getArrayBufferOrView2: a string in the given encoding (UTF-8 when it is unknown
    // or "buffer"), an ArrayBuffer or a view.
    function cipherBytes(value: unknown, name: string, encoding: unknown): Uint8Array {
      if (typeof value === "string") {
        const known = typeof encoding === "string" && encoding !== "buffer" && Buffer.isEncoding(encoding);
        return Buffer.from(value, known ? encoding : "utf8");
      }
      if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return inputBytes(value);
      throw args().argType(name, "string or an instance of ArrayBuffer, Buffer, TypedArray, or DataView", value);
    }
    // publicEncrypt (op 0), privateDecrypt (1), privateEncrypt (2) and publicDecrypt (3), in the
    // order of Bun's rsaFunction (JSCipher.cpp): padding, oaepHash, encoding and oaepLabel, then
    // the key, then the data. The label is copied: parsing the key runs option getters that may
    // detach its buffer.
    function rsaCipher(op: number, inputKey: CryptoKeys.KeyInput, data: unknown): CryptoKeys.Buffer {
      const options = inputKey !== null && typeof inputKey === "object" ? (inputKey as CryptoKeys.KeyOptions) : undefined;
      let padding = op <= 1 ? constants.RSA_PKCS1_OAEP_PADDING : constants.RSA_PKCS1_PADDING;
      let oaepHash: string | undefined;
      let encoding: unknown;
      let label = new Uint8Array(0);
      if (options) {
        const paddingValue: unknown = options.padding;
        // JSValue::toInt32: ToNumber, which throws for a BigInt or a Symbol, then int32.
        if (paddingValue !== undefined) padding = +(paddingValue as number) | 0;
        const hashValue: unknown = options.oaepHash;
        if (hashValue !== undefined) {
          if (typeof hashValue !== "string") throw args().argType("options.oaepHash", "string", hashValue);
          // ncrypto's Digest::FromName, which createHmac shares.
          oaepHash = internal.require("node_digest").hmacName(hashValue);
          if (oaepHash === undefined)
            throw Object.assign(new Error("Invalid digest used"), { code: "ERR_OSSL_EVP_INVALID_DIGEST" });
        }
        encoding = options.encoding;
        const labelValue: unknown = options.oaepLabel;
        if (labelValue !== undefined) label = Uint8Array.from(cipherBytes(labelValue, "options.oaepLabel", encoding));
      }
      const r = nodeRecord(importAsymmetric(parseInput(inputKey), op === 1 || op === 2));
      const bytes = cipherBytes(data, "buffer", encoding);
      if (r.key.kty !== "RSA")
        throw args().opensslError("0600007d", "public key routines", "OPERATION_NOT_SUPPORTED_FOR_THIS_KEYTYPE", "ERR_OSSL_EVP_OPERATION_NOT_SUPPORTED_FOR_THIS_KEYTYPE");
      if (op === 1 && padding === constants.RSA_PKCS1_PADDING)
        throw Object.assign(new TypeError("RSA_PKCS1_PADDING is no longer supported for private decryption"), {
          code: "ERR_INVALID_ARG_VALUE",
        });
      const result = internal.native.nodeCrypto.rsaCipher(op, JSON.stringify(r.key), padding, oaepHash, label, bytes);
      return Buffer.from(result.buffer, result.byteOffset, result.byteLength);
    }
    function sign(algorithm: string | null | undefined, data: CryptoKeys.Input, key: CryptoKeys.KeyInput, callback?: null): CryptoKeys.Buffer;
    function sign(algorithm: string | null | undefined, data: CryptoKeys.Input, key: CryptoKeys.KeyInput, callback: CryptoKeys.SignCallback): void;
    function sign(algorithm: string | null | undefined, data: CryptoKeys.Input, key: CryptoKeys.KeyInput, callback?: CryptoKeys.SignCallback | null): CryptoKeys.Buffer | void {
      if (typeof callback !== "function")
        return signVerify(false, algorithm, data, key);
      internal.realTimers.setImmediate(() => {
        let value: CryptoKeys.Buffer;
        try {
          value = signVerify(false, algorithm, data, key);
        } catch (e) {
          (callback as (error: Error) => unknown)(e as Error);
          return;
        }
        callback(null, value);
      });
    }
    function verify(algorithm: string | null | undefined, data: CryptoKeys.Input, key: CryptoKeys.KeyInput, signature: CryptoKeys.Input, callback?: null): boolean;
    function verify(algorithm: string | null | undefined, data: CryptoKeys.Input, key: CryptoKeys.KeyInput, signature: CryptoKeys.Input, callback: CryptoKeys.VerifyCallback): void;
    function verify(algorithm: string | null | undefined, data: CryptoKeys.Input, key: CryptoKeys.KeyInput, signature: CryptoKeys.Input, callback?: CryptoKeys.VerifyCallback | null): boolean | void {
      // Node's one-shot verify takes the signature only as a view, checked before the key.
      if (!ArrayBuffer.isView(signature))
        throw args().argType("signature", "an instance of Buffer, TypedArray, or DataView", signature);
      // The signature's bytes are read at call time, before the key's options (and their getters).
      const encoded = c.encode(inputBytes(signature));
      if (typeof callback !== "function")
        return signVerify(true, algorithm, data, key, encoded);
      internal.realTimers.setImmediate(() => {
        let value: boolean;
        try {
          value = signVerify(true, algorithm, data, key, encoded);
        } catch (e) {
          (callback as (error: Error) => unknown)(e as Error);
          return;
        }
        callback(null, value);
      });
    }
    const { Writable } = internal.builtin("node:stream");
    class Sign extends Writable {
      #chunks: CryptoKeys.Buffer[] | null = [];
      declare readonly algorithm: string;
      constructor(algorithm: string, options?: unknown) {
        super(options);
        this.algorithm = hash(algorithm, true);
      }
      update(data: CryptoKeys.Input, encoding?: string): this {
        if (this.#chunks === null)
          throw Object.assign(new Error("Not initialised"), {
            code: "ERR_CRYPTO_INVALID_STATE",
          });
        this.#chunks.push(Buffer.from(inputBytes(data, encoding)));
        return this;
      }
      _write(data: CryptoKeys.Input, encoding: string, callback: (error?: unknown) => void): void {
        try {
          this.update(data, encoding);
        } catch (e) {
          callback(e as Error);
          return;
        }
        callback();
      }
      finalize(): CryptoKeys.Buffer {
        if (this.#chunks === null)
          throw Object.assign(new Error("Not initialised"), {
            code: "ERR_CRYPTO_INVALID_STATE",
          });
        const data = Buffer.concat(this.#chunks);
        this.#chunks = null;
        return data;
      }
      sign(key: CryptoKeys.KeyInput, encoding?: string): CryptoKeys.Buffer | string {
        const result = sign(this.algorithm, this.finalize(), key);
        return encoding ? result.toString(encoding) : result;
      }
    }
    class Verify extends Sign {
      verify(key: CryptoKeys.KeyInput, signature: CryptoKeys.Input, encoding?: string): boolean {
        return verify(
          this.algorithm,
          this.finalize(),
          key,
          inputBytes(signature, encoding),
        );
      }
    }
    // The digest is checked first, as in Node's hkdf validation.
    function hkdfDigest(digest: unknown): string {
      if (typeof digest !== "string") throw args().argType("digest", "string", digest);
      // BoringSSL's names for SHA-3, which the HKDF backend also takes.
      const sha3 = /^(?:sha3|SHA3)-(256|384|512)$/.exec(digest);
      return sha3 ? `SHA3-${sha3[1]}` : hash(digest);
    }
    function hkdfSync(digest: string, ikm: CryptoKeys.Input | KeyObject, salt: CryptoKeys.Input, info: CryptoKeys.Input, keylen: number): ArrayBuffer {
      const name = hkdfDigest(digest);
      const key = c.importKey(
        "raw",
        ikm instanceof KeyObject
          ? c.decode(nodeRecord(ikm).key.k)
          : inputBytes(ikm),
        "HKDF",
        false,
        ["deriveBits"],
      );
      // Node accepts a keylen of 0, then OpenSSL refuses the empty output: a plain Error.
      if (keylen === 0) throw new Error("HKDF derivation failed");
      return c.deriveBits(
        {
          name: "HKDF",
          hash: name,
          salt: inputBytes(salt),
          info: inputBytes(info),
        },
        key,
        keylen * 8,
      );
    }
    function callbackVersion<Args extends unknown[], Result>(fn: (...args: Args) => Result): (...args: [...Args, callback: (error: Error | null, value: Result) => unknown]) => void;
    function callbackVersion(fn: (...args: unknown[]) => unknown): (...args: unknown[]) => void {
      return (...args) => {
        const callback = args.pop();
        if (typeof callback !== "function")
          throw error("Callback must be a function");
        internal.realTimers.setImmediate(() => {
          let value;
          try {
            value = fn(...args);
          } catch (e) {
            callback(e as Error);
            return;
          }
          callback(null, value);
        });
      };
    }
    const hkdfCallback = callbackVersion(hkdfSync);
    // crypto.Certificate (Netscape SPKAC), as Bun's src/js/node/crypto.ts and ncrypto do.
    function spkacBytes(spkac: unknown, encoding?: string): Uint8Array {
      if (spkac instanceof ArrayBuffer || ArrayBuffer.isView(spkac)) return inputBytes(spkac as CryptoKeys.Input);
      if (typeof spkac === "string") return Buffer.from(spkac, encoding === "buffer" ? "utf8" : encoding);
      throw args().argType("spkac", "string or an instance of ArrayBuffer, Buffer, TypedArray, or DataView", spkac);
    }
    const spkac = (mode: number, value: unknown, encoding?: string) => c.backend("spkac", {}, { mode, data: c.encode(spkacBytes(value, encoding)) });
    const certificateMethods = {
      verifySpkac: (value: unknown, encoding?: string): boolean => spkac(0, value, encoding).verified!,
      // An SPKAC that does not decode gives "", as in Bun.
      exportPublicKey(value: unknown, encoding?: string): string {
        return Buffer.from(c.decode(spkac(1, value, encoding).data)).toString();
      },
      exportChallenge(value: unknown, encoding?: string): CryptoKeys.Buffer | string {
        const bytes = c.decode(spkac(2, value, encoding).data);
        return bytes.length ? Buffer.from(bytes) : "";
      },
    };
    function Certificate(this: object | undefined): object {
      if (!new.target) return new (Certificate as unknown as new () => object)();
      return Object.assign(this!, certificateMethods);
    }
    Certificate.prototype = {};
    Object.assign(Certificate, certificateMethods);
    return {
      KeyObject,
      createSecretKey,
      createPrivateKey,
      createPublicKey,
      generateKeySync,
      generateKey,
      generateKeyPairSync,
      generateKeyPair,
      publicEncrypt: (key: CryptoKeys.KeyInput, data: CryptoKeys.Input) => rsaCipher(0, key, data),
      privateDecrypt: (key: CryptoKeys.KeyInput, data: CryptoKeys.Input) => rsaCipher(1, key, data),
      privateEncrypt: (key: CryptoKeys.KeyInput, data: CryptoKeys.Input) => rsaCipher(2, key, data),
      publicDecrypt: (key: CryptoKeys.KeyInput, data: CryptoKeys.Input) => rsaCipher(3, key, data),
      sign,
      verify,
      Sign,
      Verify,
      createSign: (a: string, o?: unknown) => new Sign(a, o),
      createVerify: (a: string, o?: unknown) => new Verify(a, o),
      constants,
      Certificate,
      hkdfSync,
      // The digest is checked synchronously, as in Node; derivation errors reach the callback.
      hkdf: (...args: Parameters<typeof hkdfCallback>) => {
        hkdfDigest(args[0]);
        hkdfCallback(...args);
      },
    };
  };
});
