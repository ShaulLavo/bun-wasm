declare namespace BunWasm {
  type FunctionKind = "normal" | "async" | "generator" | "async-generator";
  type PrepareGoal = "script" | "eval" | "wrapper" | "vm-context";
  interface PreparedSource {
    version: number;
    alreadyPrepared: boolean;
    edits: Int32Array;
    columns: Int32Array;
    fallback: string | null;
    spreadEval: number;
    unhookedAwaitUsing: number;
    /** Goal "vm-context": the scope parameter no declaration in the source shadows. */
    scope?: string;
  }
  interface PreparedColumns { version: number; columns: Int32Array; }
  /** Builtins captured by bootstrap.js before user code can replace the globals. */
  interface Primordials {
    readonly Boolean: BooleanConstructor;
  }
  interface Internal {
    readonly primordials: Primordials;
    isProgramScriptHash?(hash: string): boolean;
    stringIsWellFormed(value: string): boolean;
    /** ERR_INVALID_ARG_TYPE's "Received ..." text (received_value.ts), resolved at bootstrap. */
    describeReceived(value: unknown, inspectObject: (value: object) => string): string;
    stringIntrinsics: {
      slice(value: string, start?: number, end?: number): string;
      indexOf(value: string, search: string, position?: number): number;
      lastIndexOf(value: string, search: string, position?: number): number;
      Int32Array: Int32ArrayConstructor;
    };
    mainPath: string;
    prepareText(source: string, goal: PrepareGoal, origin: string, name?: string): string;
    prepareFunctionArgs(args: string[], kind: FunctionKind, name?: string): string[];
    /** `(function (scope, scope_typeof) {…})` source for `evalScript(text, name, 0)`: references the
     * source leaves free read their scope parameter, and the final top-level expression statement
     * returns. Throws SyntaxError before anything runs when the parser rejects the source. */
    prepareContextScript(source: string, name: string): string;
    preparedColumns: Map<string, PreparedColumns>;
    preparation: {
      version: number; realm: string; counters: Record<string, number>;
      correctPosition(name: string, line: number, column: number): number;
      cacheBytes(): number; columnBytes(): number;
    };
  }
  interface Native {
    fsWatchReady(): boolean;
    readonly prepareVersion: number;
    readonly contextHooks: boolean;
    readonly preparedColumns: Map<string, PreparedColumns>;
    preparedSourceURL(version: number, name: string, columns: readonly number[], origin: string): string;
    preparedSourceName(filename: unknown): string | undefined;
    preparedSourceOrigin(filename: unknown): string | undefined;
    correctPreparedColumn(filename: string, line: number, column: number): number;
    prepareSource(source: string, goal: PrepareGoal): string;
    prepareFunction(args: readonly string[], kind: FunctionKind, hooks: boolean): string;
    resolve(specifier: string, referrer: string, require: boolean): string;
    resolveImport(specifier: string, referrer: string, mode: "inferred" | "text"): string;
    experimentalStreamIter?(): boolean;
    modulePath(name: string): string;
    importModule(path: string): Promise<unknown>;
    utf8Encode(value: string): Uint8Array<ArrayBuffer>;
    nodePath: {
      resolveWindows(cwd: Uint8Array, paths: Uint8Array[]): Uint8Array;
      // Windows operations only; POSIX operations run in src/js/path.ts.
      lexicalString(operation: "isAbsolute", path: string): boolean;
      lexicalString(operation: "parse", path: string): Record<"root" | "dir" | "base" | "ext" | "name", string>;
      lexicalString(operation: "basename" | "dirname" | "extname" | "normalize", path: string, suffix?: string): string;
      lexicalUnits(operation: "isAbsolute", path: Uint8Array): boolean;
      lexicalUnits(operation: "parse", path: Uint8Array): Record<"root" | "dir" | "base" | "ext" | "name", Uint8Array>;
      lexicalUnits(operation: "basename" | "dirname" | "extname" | "normalize", path: Uint8Array, suffix?: Uint8Array): Uint8Array;
      joinString(paths: readonly string[]): string;
      joinUnits(paths: readonly Uint8Array[]): Uint8Array;
      relativeString(from: string, to: string): string;
      relativeUnits(from: Uint8Array, to: Uint8Array): Uint8Array;
    };
    hostCaps: Record<string, boolean>;
    hostLocalAddr(handle: number): string | number;
    hostListenPath(path: string, flags: number): number;
    hostConnectPath(path: string): number;
    hostLookupStart?(hostname: string, family: 0 | 4 | 6, hints: number): number;
    hostLookupHead?(handle: number): string | number;
    /** Browser host only: switch the attached terminal session between raw and cooked input.
     * Returns a Waffle terminal failure code, or undefined when the mode changed. */
    terminalSetRawMode?(raw: boolean): string | undefined;
    hostLookup?: (hostname: string, family: 0 | 4 | 6, hints: number) => Promise<Array<{ address: string; family: 4 | 6 }>>;
    hostClose(handle: number): number;
    registerObjectModule(name: string): string;
    /** mock.module(spec) from `from`: later imports and requires of its target load the returned module key. */
    mockModule(spec: string, from: string): string;
    /** The path or builtin name a mock.module() key replaces. */
    mockTarget(key: string): string | undefined;
    /** Bun.markdown (bunwasm-build markdown.rs): ("html" | "ansi", text, options JSON). */
    markdown(mode: "html" | "ansi", text: Uint8Array, options: string): string;
    /** Bun.color (bunwasm-build color.rs): (format, CSS text) or (format, undefined, r, g, b, a). */
    color(format: string, css?: Uint8Array, red?: number, green?: number, blue?: number, alpha?: number): unknown;
    clearObjectModules(): void;
    readonly engine: "quickjs" | "jsc" | "host" | "hermes" | "spidermonkey";
    /** The running engine's `process.versions` entry; absent when the host reports none. */
    readonly engineVersion?: readonly [key: string, version: string];
    /** Optional slot 18: 0/0 dequeues; modes 0/1/2 publish DEFAULT/IGNORE/HANDLE, 3 raises. */
    hostSignal(signal: number, disposition: number): number;
    globMatch(pattern: string, path: string): boolean;
    globScan(pattern: string, cwd: string, dot: boolean, absolute: boolean, followSymlinks: boolean,
      throwErrorOnBrokenSymlink: boolean, onlyFiles: boolean, followMatchedSymlinks?: boolean): string[];
    getAsyncContext(): unknown;
    setAsyncContext(context: unknown): void;
    runMicrotasks(): void;
    isExecutionUnwind?(error: unknown): boolean;
    stringIs8Bit?(value: unknown): boolean | undefined;
    exit(code?: number): never;
  }

  type GlobScanOptions = Parameters<Native["globScan"]> extends [pattern: string, ...options: infer Options] ? Options : never;

  interface Internal {
    defineGlobal(name: string, value: unknown): void;
    stringDecoderMaxLength?: number;
    require(name: "buffer_source"): {
      empty: Uint8Array;
      isBuffer(input: unknown): input is ArrayBufferLike;
      viewBytes(view: ArrayBufferView): Uint8Array;
      inputBytes(input: ArrayBufferLike | ArrayBufferView): Uint8Array;
      readBufferSource(input: unknown): Uint8Array;
    };
    require(name: "jsc_internals"): {
      isLatin1String(value: unknown): boolean;
      isUTF16String(value: unknown): boolean;
    };
    require(name: "builtins"): { "bun:jsc": () => { callerSourceOrigin(): string | null } };
    require(name: "node_url"): { fileURLToPath(url: string | URL): string };
    /** QuickJS's process.env.TZ: the zone ID now in use, or null for an unknown zone. */
    require(name: "time_zone"): (zone: string) => string | null;
    /** ICU's long zone names, generated by scripts/generate-zone-names.ts. */
    require(name: "zone_names"): { names: string[]; zones: Record<string, string> };
    /** The zone Bun reports for the names whose zone differs from FormatJS's (scripts/generate-zone-names.ts). */
    require(name: "zone_ids"): Record<string, string>;
    readonly native: Native;
    readonly builtinFactories: Record<string, () => object>;
    /** bun_test.js: settles async mock.module() factories before a module graph that loads `name` links. */
    mockImportReady?: (name: string) => Promise<void> | undefined;
    /** Drops a cached builtin so its factory's settled value replaces it. */
    forgetBuiltin(id: string): void;
    /** Builtins whose `default` key is their default export: mock.module() results. */
    readonly esmShapedBuiltins: Set<string>;
    /** A builtin's exports and default export, for import. */
    builtinImport(id: string): [unknown, unknown];
    /** bun_test.js: a mock.module() key's exports for import. */
    mockImport?: (id: string) => unknown;
    readonly realTimers: import("./immediate_queue-types").ImmediateTimers;
    require(name: "net_address"): {
      isIP(value: string): 0 | 4 | 6;
      isIPv6(value: string): boolean;
      isTcpListenOptions(value: { path?: unknown; port?: unknown }): boolean;
      port(value?: unknown): number;
      error<T extends Error>(Ctor: new(message: string) => T, code: string, message: string): T & { code: string };
    };
    require(name: "path"): { resolve(...paths: string[]): string; dirname(path: string): string; basename(path: string): string };
    runInContext<This, Args extends readonly unknown[], R>(context: unknown, callback: (this: This, ...args: Args) => R, receiver: This, args: Args): R;
    handleUncaught(error: unknown): boolean;
  }
  interface AsyncResourceOptions { triggerAsyncId?: number; requireManualDestroy?: boolean }
  interface AsyncResource {
    runInAsyncScope<Args extends unknown[], Result>(callback: (...args: Args) => Result, receiver: unknown, ...args: Args): Result;
    asyncId(): number;
    triggerAsyncId(): number;
    emitDestroy(): this;
  }
  interface AsyncHooks {
    AsyncResource: { new(type: string, options?: AsyncResourceOptions): AsyncResource };
    AsyncLocalStorage: new<T>() => { getStore(): T | undefined; run<R>(store: T, callback: () => R): R };
  }
  interface Internal {
    builtin(name: "node:async_hooks"): AsyncHooks;
  }
  type EventListener = (...args: unknown[]) => void;
  type UncaughtCapture = (error: unknown, origin: "uncaughtException" | "unhandledRejection") => void;
  interface NodeEmitter {
    on(this: object, event: string | symbol, listener: EventListener): unknown;
    once(this: object, event: string | symbol, listener: EventListener): unknown;
    prependListener(this: object, event: string | symbol, listener: EventListener): unknown;
    prependOnceListener(this: object, event: string | symbol, listener: EventListener): unknown;
    removeListener(this: object, event: string | symbol, listener: EventListener): unknown;
    removeAllListeners(this: object, event?: string | symbol): unknown;
    emit(this: object, event: string | symbol, ...args: unknown[]): boolean;
    listenerCount(this: object, event: string | symbol): number;
    listeners(this: object, event: string | symbol): EventListener[];
    rawListeners(this: object, event: string | symbol): EventListener[];
    eventNames(this: object): (string | symbol)[];
    getMaxListeners(this: object): number;
    setMaxListeners(this: object, count: number): unknown;
  }
  interface Internal {
    require(name: "events"): { new(options?: { captureRejections?: boolean }): NodeEmitter; call(target: object): void; prototype: NodeEmitter };
    require(name: "v8"): { serialize(value: unknown): BufferBytes; deserialize(value: unknown): unknown };
    require(name: "structured_clone"): { structuredClone(value: unknown, options?: unknown): unknown };
    /** The ports and broadcast channels that keep the loop alive. A set, so that taking and
     * dropping a reference are each one operation that does nothing when repeated. */
    messagePortRefs: Set<object>;
    isMarkedAsUntransferable?: (value: unknown) => boolean;
  }
}

declare namespace BunWasm {
  interface ColorStream { hasColors?(): boolean; isTTY?: boolean }
  interface RuntimeProcess {
    exitCode?: number;
    cwd(): string;
    nextTick?(callback: (this: unknown, ...args: unknown[]) => unknown, ...args: unknown[]): void;
    emitWarning?(warning: Error): void;
    emitWarning?(message: string, kind?: string, code?: string): void;
    noDeprecation?: boolean;
    throwDeprecation?: boolean;
    pid?: number;
    env?: Record<string, string | undefined>;
    stdout?: ColorStream;
    stderr?: WorkerWritable;
    argv?: string[];
  }
}

declare var process: BunWasm.RuntimeProcess & {
  stdout: BunWasm.WorkerWritable;
  stderr: BunWasm.WorkerWritable;
};
declare const Buffer: unknown;
declare function setImmediate(callback: () => void): unknown;

declare namespace BunWasm {
  interface BufferBytes extends Uint8Array { toString(encoding?: string): string }
  interface BufferConstructor {
    from(data: unknown, encodingOrOffset?: string | number, length?: number): BufferBytes;
    isEncoding(encoding: string): boolean;
    isBuffer(value: unknown): value is BufferBytes;
  }
  interface CompressionTransform extends NodeEmitter {
    readonly destroyed: boolean;
    readonly writableEnded: boolean;
    readonly writableFinished: boolean;
    readonly writableLength: number;
    push(chunk: unknown): boolean;
    write(chunk: unknown, encoding?: string | (() => void), callback?: (error?: unknown) => void): boolean;
    end(chunk?: unknown): unknown;
    destroy(error?: unknown): this;
    _read(size: number): void;
    _transform(chunk: unknown, encoding: string, callback: (error?: unknown, result?: unknown) => void): void;
    _flush(callback: (error?: unknown, result?: unknown) => void): void;
    _destroy(error: unknown, callback: (error?: unknown, result?: unknown) => void): void;
  }
  interface CompressionConstructor { new(options?: object): CompressionTransform }
  interface WorkerReadable extends NodeEmitter {
    push(chunk: unknown): boolean;
    pipe(target: { write(chunk: unknown): unknown }): unknown;
    destroy(error?: unknown): void;
  }
  interface WorkerWritable extends NodeEmitter {
    write(chunk: unknown): unknown;
    end(): unknown;
  }
  interface Native {
    /** node:zlib processChunkSync: (data, mode, options JSON, dictionary, flush, chunkSize, maxOutputLength). */
    zlibConvert(data: Uint8Array, mode: string, options?: string, dictionary?: Uint8Array, flush?: number, chunkSize?: number, maxOutputLength?: number): Uint8Array;
    zstdCompress(data: Uint8Array, level: number): Uint8Array;
    zstdDecompress(data: Uint8Array): Uint8Array;
    crc32(data: Uint8Array, initial?: number): number;
    /** node:crypto and Bun hashers (node_digest.rs): (canonical name, data, output length). */
    nodeDigest(algorithm: string, data: Uint8Array, outputLength?: number): Uint8Array;
    nodeHmac(algorithm: string, key: Uint8Array, data: Uint8Array): Uint8Array;
    nodePbkdf2(algorithm: string, password: Uint8Array, salt: Uint8Array, iterations: number, keylen: number): Uint8Array;
    /** Bun.password (password.rs): (password, algorithm, bcrypt cost, argon2 memoryCost KiB, argon2 timeCost). */
    passwordHash(password: Uint8Array, algorithm: string, cost: number, memoryCost: number, timeCost: number): string;
    passwordVerify(password: Uint8Array, hash: Uint8Array, algorithm?: string): boolean;
    /** Bun.CSRF (csrf.rs): (algorithm, format, expiresIn ms, secret?, sessionId?). */
    csrfGenerate(algorithm: string, format: string, expiresIn: number, secret?: Uint8Array, sessionId?: Uint8Array): string;
    csrfVerify(token: Uint8Array, algorithm: string, format: string, maxAge: number, secret?: Uint8Array, sessionId?: Uint8Array): boolean;
    streams: {
      /** A node:zlib native handle: (mode, options JSON, dictionary). */
      codec(mode: string, options?: string, dictionary?: Uint8Array): number;
      /** One codec call into an `outLength` buffer. */
      write(handle: number, data: Uint8Array, flush: number, outLength: number): { bytes: Uint8Array; availIn: number };
      params(handle: number, level: number, strategy: number): void;
      /** Bun's CompressionStreamCoder: (format, decompress, highWaterMark, level). */
      webCodec(format: string, decompress: boolean, highWaterMark: number, level?: number): number;
      webStep(handle: number, data: Uint8Array, finish: boolean): { bytes: Uint8Array; more: boolean };
      decoder(label: string, fatal: boolean, ignoreBOM: boolean): { id: number; encoding: string };
      push(handle: number, data: Uint8Array, last: boolean): string;
      release(handle: number): void;
    };
    archive: {
      create(entries: [string, Uint8Array][], gzip: boolean, level: number, mtime: number): Uint8Array;
      files(bytes: Uint8Array, patterns: string[]): { name: string; bytes: Uint8Array; mtime: number }[];
      extract(bytes: Uint8Array, path: string, patterns: string[]): number;
    };
  }
  interface Internal {
    /** Short description of a value for ERR_INVALID_ARG_TYPE messages. */
    describe(value: unknown): string;
    nextTick(callback: (...args: unknown[]) => void, ...args: unknown[]): void;
    toUint8(value: ArrayBuffer | ArrayBufferView): Uint8Array;
    concatBytes(chunks: readonly Uint8Array[]): Uint8Array<ArrayBuffer>;
    require(name: "buffer"): { Buffer: BufferConstructor; kMaxLength?: number };
    require(name: "bun"): { isMainThread: boolean; write(path: unknown, data: Uint8Array): Promise<number> };
    require(name: "bun_provided_internals"): Record<string, unknown>;
    require(name: "direct_stream"): {
      directSource(source: object, highWaterMark: number, onController: (controller: object, error: (reason: unknown) => void) => void): UnderlyingDefaultSource<Uint8Array>;
      constructNativeReadable(target: Function, args: unknown[], newTarget: Function, original: unknown, onController: (controller: object, error: (reason: unknown) => void) => void): object;
    };
    require(name: "node_stream_core"): Record<string, unknown>;
    builtin(name: "node:stream"): {
      Duplex: unknown;
      Transform: CompressionConstructor;
      Readable: new(options: { read(): void; highWaterMark?: number; destroy?(error: unknown, callback: (error?: unknown) => void): void }) => NodeReadable;
      Writable: new(options: { write(chunk: unknown, encoding: string, callback: (error?: unknown) => void): void; final(callback: (error?: unknown) => void): void; destroy?(error: unknown, callback: (error?: unknown) => void): void }) => WorkerWritable;
      addAbortSignal: unknown;
    };
  }
  interface Internal { web: { Response: { _setUrl(response: Response, url: string): void }; URLSearchParams: new (init: object) => URLSearchParams; ReadableStream: typeof ReadableStream } }
  type HTMLHandlerKind = "element" | "comments" | "text" | "doctype" | "end" | "endTag";
  interface HTMLStepEvent { handler: number; kind: HTMLHandlerKind }
  interface HTMLStep { output: Uint8Array; event?: HTMLStepEvent }
  interface HTMLTokenValues {
    tagName: string; setTagName: void; selfClosing: boolean; canHaveContent: boolean; namespaceURI: string;
    removed: boolean; attributes: [string, string][]; getAttribute: string | null; hasAttribute: boolean;
    setAttribute: void; removeAttribute: void; before: void; after: void; replace: void; prepend: void;
    append: void; setInnerContent: void; remove: void; removeAndKeepContent: void; onEndTag: number | undefined;
    text: string; setText: void; lastInTextNode: boolean; name: string | null; setName: void;
    publicId: string | null; systemId: string | null;
  }
  interface Native {
    htmlValidateSelector(selector: string): void;
    htmlCreate(registrations: string): number;
    htmlStep(id: number, action: "write" | "end" | "resume", bytes: Uint8Array): HTMLStep;
    htmlToken<K extends keyof HTMLTokenValues>(id: number, action: K, value: string, html: boolean, extra?: string | number): HTMLTokenValues[K];
    htmlClose(id: number): void;
  }
}

declare namespace BunWasm {
  type DataFormat = "JSON" | "JSONC" | "JSON5" | "TOML" | "YAML";
  type TestCallback = () => unknown;
  type TestRegistrar = (name: string, callback?: TestCallback, timeout?: number) => unknown;
  type TestHook = (callback: TestCallback, timeout?: number) => unknown;
  interface Native {
    /** `fatal` throws on invalid UTF-8 instead of substituting U+FFFD. */
    utf8Decode(bytes: Uint8Array, fatal?: boolean): string;
  }
  interface Internal {
    require(name: "formats"): { parse(input: unknown, format: DataFormat): unknown };
    require(name: "bun_test"): { exports: {
      test: TestRegistrar & Record<"skip" | "todo" | "only", TestRegistrar>;
      describe(name: string, callback: () => unknown): unknown;
    } & Record<"beforeAll" | "afterAll" | "beforeEach" | "afterEach", TestHook> };
  }
  interface Native {
    /** Host of `http://<domain>/` as the URL crate parses it, or "" when it does not parse. */
    domainToASCII(domain: string): string;
    /** Validated, normalized hostname with IDNA labels decoded, or "" for invalid input. */
    domainToUnicode(domain: string): string;
  }
  interface Internal {
    builtin(name: "node:querystring"): { parse(query: string): Record<string, unknown>; stringify(query: object): string };
  }
}

declare namespace BunWasm {
  interface CertificateData {
    raw: Uint8Array;
    subject?: string; issuer?: string;
    subjectEntries: [string, string][]; issuerEntries: [string, string][];
    validFrom: string; validTo: string; serialNumber: string; ca: boolean;
    subjectAltName?: string; infoAccess?: string; keyUsage?: string[];
    signatureAlgorithm: string; signatureAlgorithmOid: string;
    fingerprint: string; fingerprint256: string; fingerprint512: string;
  }
  interface CertificateBuffer extends Uint8Array { toString(encoding?: string): string }
  interface CertificateBufferFactory { from(value: Uint8Array | ArrayBuffer | string, encoding?: string): CertificateBuffer }
  interface CertificateKey {
    readonly type: "public" | "private" | "secret";
    readonly asymmetricKeyDetails?: { modulusLength?: number; namedCurve?: string };
    export(options: { type: "spki"; format: "der" }): CertificateBuffer;
    export(options: { format: "jwk" }): Record<string, string>;
  }
  interface CertificateKeys {
    KeyObject: { new(): CertificateKey };
    createPublicKey(input: CertificateKey | { key: Uint8Array; type: "spki"; format: "der" }): CertificateKey;
  }
  interface Native {
    x509(op: "parse", data: Uint8Array): CertificateData;
    x509(op: "publicKey", data: Uint8Array): Uint8Array;
    x509(op: "checkHost" | "checkEmail" | "checkIP", data: Uint8Array, name: string, flags: number): string | undefined;
    x509(op: "checkIssued" | "verify", data: Uint8Array, other: Uint8Array): boolean;
  }
}

declare function __bunwasm_meta(meta: object, path: string): void;
declare function __bunwasm_dynamicImport(from: string): (specifier: unknown, options?: unknown) => Promise<unknown>;
declare namespace BunWasm {
  interface StackFrame { file: string; name: string; line: number; column: number; anonymousFunction?: boolean }
  interface InspectOptions {
    showHidden?: boolean; depth?: number | null; colors?: boolean; customInspect?: boolean;
    showProxy?: boolean; maxArrayLength?: number | null; maxStringLength?: number | null;
    breakLength?: number; compact?: boolean | number; sorted?: boolean | ((a: string, b: string) => number);
    getters?: boolean | "get" | "set"; numericSeparator?: boolean;
  }
  interface InspectFunction {
    (value: unknown, options?: InspectOptions): string;
    defaultOptions?: InspectOptions;
    colors?: Record<string, number[]>;
    styles?: Record<string, string>;
  }
  interface ConsoleInspector {
    nodeInspect: InspectFunction;
    parseStack(raw: unknown): StackFrame[];
    errorFrames(error: unknown, raw: unknown): StackFrame[];
    frameText(frame: StackFrame): string;
  }
  interface StackCallSite {
    getFileName(): string;
    getFunctionName(): string | null;
    getFunction(): unknown;
    getLineNumber(): number;
    getColumnNumber(): number;
    isNative(): boolean;
    isConstructor(): boolean;
    isToplevel(): boolean;
    isAsync(): boolean;
    isPromiseAll(): boolean;
    getPromiseIndex(): number | null;
  }
  interface Native {
    bunBuiltinNames(): string[];
    bunBuiltinSource(id: number): string | undefined;
    bunBuiltinHookName(id: number): string;
    bunBuiltinErrorCode(id: number): string;
    evalScript(source: string, filename: string, firstLine?: number): (intrinsics: Record<string, unknown>) => unknown;
    evalBuiltin(source: string, filename: string, firstLine?: number): (intrinsics: Record<string, unknown>) => unknown;
    isPromise(value: unknown): boolean;
    isProxy(value: unknown): boolean;
    isModuleNamespaceObject?(value: unknown): boolean | undefined;
    isError(value: unknown): boolean;
    sourceGeneration(): number;
  }
  interface Internal {
    bunBuiltinGlobals: Record<string, unknown> & {
      Array: ArrayConstructor; Error: ErrorConstructor; Function: FunctionConstructor;
      Map: MapConstructor; Object: ObjectConstructor; Proxy: ProxyConstructor;
      RangeError: RangeErrorConstructor; Reflect: typeof Reflect; Set: SetConstructor;
      String: StringConstructor; Symbol: SymbolConstructor; TypeError: TypeErrorConstructor;
      URIError: URIErrorConstructor;
    };
    builtin(name: "node:fs"): ShellFs;
    builtin(name: "node:os" | "node:crypto" | "node:zlib"): { readonly constants: object };
    builtin(name: string): unknown;
    defineHidden(target: object, values: object): void;
    hasNativeStackTrace: boolean;
    displayName?(file: string | null, isEval: boolean): string | null;
    pathToFileHref(path: string): string;
    require(name: "caller_origin"): () => string | null;
    mappedCallSites: WeakSet<object>;
    formatCallSite(site: StackCallSite, keepIdentity?: boolean, anonymousFunction?: boolean): string;
    stackHeader(error: object): string;
    showRuntimeFrames(): boolean;
    /** Bun's frame for its tick pass, printed in place of the runtime's own. */
    tickPassFrame: string;
    capturedStackLimit?(sites: object): number | undefined;
    hotErrorStacks: WeakMap<object, string>;
    require(name: "inspect"): ConsoleInspector;
    require(name: "host_call_sites"): object;
  }
  interface ShellFs {
    readonly constants: object;
    appendFileSync(path: string, data: string): void;
  }
}

interface ErrorConstructor {
  captureStackTrace(target: object, constructorOpt?: Function): void;
  prepareStackTrace: ((target: object, raw: unknown) => unknown) | undefined;
}

declare namespace BunWasm {
  interface FormatTemporalValue {
    toString(options: { calendarName: string; timeZoneName: string }): string;
  }
  interface FormatInstant extends FormatTemporalValue {
    epochNanoseconds: bigint;
    toZonedDateTimeISO(offset: string): FormatTemporalValue;
  }
  interface Native {
    /** Serialized tagged graph from bunwasm-transpiler/src/data.rs. */
    parseData(bytes: Uint8Array, format: DataFormat): string;
  }
  interface Internal {
    require(name: "yaml_coercion"): (value: unknown) => unknown;
    require(name: "formats_limit"): { checkSize(input: { readonly byteLength: number }): void };
    require(name: "function_brands"): { isNativePlaceholder(value: Function): boolean };
    toUint8(value: ArrayBuffer | SharedArrayBuffer | ArrayBufferView): Uint8Array;
  }
}

// Runtime Blob is installed by web.js, with synchronous access to its stored bytes.
interface Blob { _bytes(): Uint8Array }

declare var Bun: {
  inspect(value: unknown): string;
  stringWidth(value: string, options?: { ambiguousIsNarrow?: boolean; countAnsiEscapeCodes?: boolean }): number;
};
declare var Temporal: {
  Instant: { from(value: string): BunWasm.FormatInstant };
  PlainDate: { from(value: string): BunWasm.FormatTemporalValue };
  PlainDateTime: { from(value: string): BunWasm.FormatTemporalValue };
  PlainTime: { from(value: string): BunWasm.FormatTemporalValue };
  ZonedDateTime: { from(value: string): BunWasm.FormatTemporalValue };
};

declare namespace BunWasm {
  /** Exactly the values admitted by typeof callback === "function", with no argument validation. */
  type ProcessWriteCallback = Function;
  type ProcessCursorCallback = (error?: unknown) => void;
  interface ProcessWriter extends NodeEmitter {
    fd: number; writable: boolean; destroyed: boolean; isTTY: boolean; columns: number; rows: number;
    write(chunk: unknown, encoding?: unknown, callback?: unknown): boolean;
    end(chunk?: unknown, encoding?: unknown, callback?: unknown): ProcessWriter;
    cork(): void; uncork(): void; setDefaultEncoding(): ProcessWriter;
    clearLine(direction: number, callback?: ProcessCursorCallback): boolean;
    clearScreenDown(callback?: ProcessCursorCallback): boolean;
    cursorTo(x?: number, y?: number | ProcessCursorCallback, callback?: ProcessCursorCallback): boolean;
    moveCursor(dx: number, dy: number, callback?: ProcessCursorCallback): boolean;
    getColorDepth(): number; hasColors(): boolean; getWindowSize(): number[];
    _writableState: { ended: boolean };
  }
  interface NodeReadable extends WorkerReadable {
    readonly destroyed: boolean;
    readonly readableLength: number;
    readonly readableEnded: boolean;
    readable: boolean;
    setEncoding(encoding: unknown): this;
    resume(): this; pause(): this;
    read(size?: number): string | BufferBytes | null;
    [Symbol.asyncIterator](): AsyncGenerator<string | BufferBytes>;
  }
  interface ProcessReader extends NodeReadable {
    fd: number; isTTY: boolean; readable: boolean;
    isRaw: boolean;
    setRawMode(raw: boolean): ProcessReader;
    ref(): ProcessReader; unref(): ProcessReader;
    [Symbol.asyncIterator](): AsyncGenerator<string | BufferBytes>;
  }
  interface ProcessWarningOptions { type?: unknown; code?: unknown }
  /** What process_warning.ts reads and writes on the process object. stderr is an accessor
   * defined after the process object is assembled. */
  interface WarningProcess {
    readonly pid: number;
    argv0?: string;
    execArgv: string[];
    env: Record<string, unknown>;
    readonly stderr?: { write(text: string): unknown };
    noDeprecation?: unknown;
    throwDeprecation?: unknown;
    traceDeprecation?: unknown;
    traceProcessWarnings?: unknown;
    emitWarning?: Function;
    on(event: string, listener: EventListener): unknown;
    removeListener(event: string, listener: EventListener): unknown;
    emit(event: string, value: unknown): boolean;
  }
  interface Native {
    readonly platformInfo: { version: string; revision: string; arch: string };
    /** Starts as strings; the process Proxy keeps every string-named value a string. */
    env(): Record<PropertyKey, unknown>;
    /** Dotenv text to name/value pairs in file order (util.parseEnv, process.loadEnvFile). */
    parseEnv(content: string): [string, string][];
    /**
     * process.env.TZ: make `zone` the zone of local time ("" restores the host's). The zone ID
     * the engine now uses, null when it rejected `zone`, and undefined (or absent) where the
     * engine has no settable zone.
     */
    setTimeZone?(zone: string): string | null | undefined;
    /** QuickJS's local time from offsets (`[offset, time, offset, ...]`, seconds); null restores UTC. */
    setLocalTimeOffsets?(offsets: number[] | null): boolean;
    /** The zone a name stands for and its FormatJS `time,abbreviation,offset,dst` entries, read from the embedded tz_data.js. */
    timeZoneEntries?(name: string): [zone: string, entries: string | undefined] | undefined;
    /** FormatJS's offset list (base 36 seconds, `|`-separated) from the embedded tz_data.js. */
    timeZoneOffsets?(): string | undefined;
    /** The size of the core's linear memory in bytes, where the core runs as wasm32. */
    linearMemoryBytes?(): number;
    argv(): string[];
    execArgv(): string[];
    execPath(): string;
    chdir(path: string): void;
    nanoseconds(): number;
    isatty(fd: number): boolean;
    writeStdout(bytes: string | Uint8Array, flush?: boolean): void;
    writeStderr(bytes: string | Uint8Array, flush?: boolean): void;
    readStdin(): Uint8Array;
    memoryUsage(): { rss: number | null; heapTotal: number | null; heapUsed: number | null; external: number | null; arrayBuffers: number | null; arrayBufferCount?: number | null; wasmCapacity?: number | null; failedAllocation?: { size: number | null; category: string } | null };
  }
  interface Internal {
    nextTick(callback: Function, ...args: unknown[]): void;
    fakeTimers?: { elapsedNanoseconds: number; installIntl(intl: Pick<typeof Intl, "DateTimeFormat">): void };
    emitExit(code: number): void;
    /** The uncaught exception handlers of bootstrap.js; true when one claimed the error. */
    dispatchUncaught(error: unknown, isRejection: boolean): boolean;
    /**
     * Set just before the guest exits. Where native.exit unwinds with a throw (the browser
     * engine's ExitSignal), handlers that catch errors rethrow what they catch from then on.
     */
    exitStarted?: boolean;
    /** process.setUncaughtExceptionCaptureCallback's callback, while one is set. */
    uncaughtCapture?: UncaughtCapture;
    finalizeWorkerChildren?: () => void;
    traceExit(reason: string, code: number): void;
    getMainModule(): unknown;
    listenerChanged?: (target: object, name?: string | symbol) => void;
    require(name: "process_stdin"): () => ProcessReader;
    require(name: "process_signals"): (process: NodeEmitter, names: ReadonlyMap<number, readonly string[]>, handled?: () => boolean) => () => boolean;
    /** Loading it installs the default 'warning' listener on the process global. */
    require(name: "process_warning"): {
      configure(process: WarningProcess, argv: readonly string[]): void;
      emitWarning(process: WarningProcess, warning: unknown, type?: unknown, code?: unknown, ctor?: unknown): void;
    };
    pumpSignals?: () => boolean;
    require(name: "process_binding"): (name: unknown, own: Record<string, () => unknown>) => unknown;
    require(name: "process_allowed_flags"): ReadonlySet<string>;
    require(name: "process_report"): (process: object) => object;
    require(name: "os_priority"): {
      getPriority(pid?: unknown): number;
      setPriority(pid?: unknown, priority?: unknown): void;
    };
    require(name: "process_ids"): {
      getuid(): number; geteuid(): number; getgid(): number; getegid(): number; getgroups(): number[];
      setuid(id: unknown): number; seteuid(id: unknown): number; setgid(id: unknown): number; setegid(id: unknown): number;
      setgroups(groups: unknown): number;
      initgroups(user: unknown, extraGroup: unknown): void;
    };
    require(name: "process_args"): {
      umask(mask: unknown): number;
      cpuUsage(usage: { user: number; system: number }, previous: unknown): { user: number; system: number };
    };
    require(name: "uv_errors"): {
      binding(process: { pendingDeprecation?: boolean; emitWarning(message: string, type: string, code: string): void }): Record<string, unknown>;
      message(name: string): string | undefined;
    };
    /** The byte helper accepts arbitrary input and throws for unsupported shapes. */
    toUint8(value: unknown): Uint8Array;
  }
}

declare namespace BunWasm {
  type StreamGlobals = Pick<typeof globalThis,
    "ReadableStream" | "ReadableStreamDefaultReader" | "ReadableStreamBYOBReader" | "ReadableStreamBYOBRequest" |
    "ReadableByteStreamController" | "ReadableStreamDefaultController" | "WritableStream" | "WritableStreamDefaultWriter" |
    "WritableStreamDefaultController" | "TransformStream" | "TransformStreamDefaultController" |
    "ByteLengthQueuingStrategy" | "CountQueuingStrategy" | "TextEncoderStream" | "TextDecoderStream" |
    "CompressionStream" | "DecompressionStream">;
  type PortableStreams = Omit<StreamGlobals, "TextEncoderStream" | "TextDecoderStream" | "CompressionStream" | "DecompressionStream">;
  interface CompressionStreamPair {
    readonly readable: ReadableStream<Uint8Array>;
    readonly writable: WritableStream<unknown>;
  }
  interface WebCompressionConstructor {
    new(format: unknown, options?: unknown): CompressionStreamPair;
    readonly prototype: object;
  }
  type CompressionAdapters = {
    CompressionStream: WebCompressionConstructor;
    DecompressionStream: WebCompressionConstructor;
  };
  interface Internal {
    require(name: "streams_polyfill"): PortableStreams;
    require(name: "compression_streams"): {
      create(Transform: typeof TransformStream, Readable?: typeof ReadableStream, Writable?: typeof WritableStream): CompressionAdapters;
      decode(body: ReadableStream<Uint8Array>, encoding: string | null | undefined): ReadableStream<Uint8Array>;
    };
    /** web.js validates arbitrary input and throws before returning bytes. */
    toUint8(value: unknown): Uint8Array;
  }
}

interface String { toWellFormed(): string; isWellFormed(): boolean }
