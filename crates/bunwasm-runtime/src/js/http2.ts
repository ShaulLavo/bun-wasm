(function (internal: BunWasm.Internal) {
  "use strict";
  // node:http2's public module shape. Sessions, servers and clients need Bun's
  // native frame parser, so their entry points throw. The constants table and the
  // settings helpers are adapted from Bun's src/js/node/http2.ts.
  type Settings = Record<string, unknown> & { customSettings?: Record<string, unknown> };
  type Bytes = ArrayLike<number> & { length: number };
  interface PackedBuffer { length: number; writeUInt16BE(value: number, offset: number): number; writeUInt32BE(value: number, offset: number): number }
  interface StreamModule { new(options?: unknown): object; Readable: new(options?: unknown) => object }
  const { Buffer } = internal.require("buffer") as unknown as {
    Buffer: { alloc(size: number): PackedBuffer; isBuffer(value: unknown): boolean };
  };
  const Stream = internal.builtin("node:stream") as unknown as StreamModule;
  const WHY = "HTTP/2 sessions are not implemented";

  function unsupported(what: string): Error {
    return Object.assign(new Error(`http2.${what} is not supported in bun-wasm: ${WHY}`), { code: "ERR_NOT_SUPPORTED_IN_WASM" });
  }
  function thrower(what: string) {
    const fn = function () { throw unsupported(what); };
    Object.defineProperty(fn, "name", { value: what });
    return fn;
  }

  // Only an HTTP/2 server creates these; `instanceof` checks still need the classes.
  class Http2ServerRequest extends Stream.Readable {
    constructor() { super(); throw unsupported("Http2ServerRequest"); }
  }
  class Http2ServerResponse extends Stream {
    constructor() { super(); throw unsupported("Http2ServerResponse"); }
  }
  const EventEmitter = internal.require("events");
  class ClientHttp2Session extends EventEmitter {
    constructor() { super(); throw unsupported("ClientHttp2Session"); }
  }

  const constants = {
    NGHTTP2_ERR_FRAME_SIZE_ERROR: -522,
    NGHTTP2_SESSION_SERVER: 0,
    NGHTTP2_SESSION_CLIENT: 1,
    NGHTTP2_STREAM_STATE_IDLE: 1,
    NGHTTP2_STREAM_STATE_OPEN: 2,
    NGHTTP2_STREAM_STATE_RESERVED_LOCAL: 3,
    NGHTTP2_STREAM_STATE_RESERVED_REMOTE: 4,
    NGHTTP2_STREAM_STATE_HALF_CLOSED_LOCAL: 5,
    NGHTTP2_STREAM_STATE_HALF_CLOSED_REMOTE: 6,
    NGHTTP2_STREAM_STATE_CLOSED: 7,
    NGHTTP2_FLAG_NONE: 0,
    NGHTTP2_FLAG_END_STREAM: 1,
    NGHTTP2_FLAG_END_HEADERS: 4,
    NGHTTP2_FLAG_ACK: 1,
    NGHTTP2_FLAG_PADDED: 8,
    NGHTTP2_FLAG_PRIORITY: 32,
    DEFAULT_SETTINGS_HEADER_TABLE_SIZE: 4096,
    DEFAULT_SETTINGS_ENABLE_PUSH: 1,
    DEFAULT_SETTINGS_MAX_CONCURRENT_STREAMS: 4294967295,
    DEFAULT_SETTINGS_INITIAL_WINDOW_SIZE: 65535,
    DEFAULT_SETTINGS_MAX_FRAME_SIZE: 16384,
    DEFAULT_SETTINGS_MAX_HEADER_LIST_SIZE: 65535,
    DEFAULT_SETTINGS_ENABLE_CONNECT_PROTOCOL: 0,
    MAX_MAX_FRAME_SIZE: 16777215,
    MIN_MAX_FRAME_SIZE: 16384,
    MAX_INITIAL_WINDOW_SIZE: 2147483647,
    NGHTTP2_SETTINGS_HEADER_TABLE_SIZE: 1,
    NGHTTP2_SETTINGS_ENABLE_PUSH: 2,
    NGHTTP2_SETTINGS_MAX_CONCURRENT_STREAMS: 3,
    NGHTTP2_SETTINGS_INITIAL_WINDOW_SIZE: 4,
    NGHTTP2_SETTINGS_MAX_FRAME_SIZE: 5,
    NGHTTP2_SETTINGS_MAX_HEADER_LIST_SIZE: 6,
    NGHTTP2_SETTINGS_ENABLE_CONNECT_PROTOCOL: 8,
    PADDING_STRATEGY_NONE: 0,
    PADDING_STRATEGY_ALIGNED: 1,
    PADDING_STRATEGY_MAX: 2,
    PADDING_STRATEGY_CALLBACK: 1,
    NGHTTP2_NO_ERROR: 0,
    NGHTTP2_PROTOCOL_ERROR: 1,
    NGHTTP2_INTERNAL_ERROR: 2,
    NGHTTP2_FLOW_CONTROL_ERROR: 3,
    NGHTTP2_SETTINGS_TIMEOUT: 4,
    NGHTTP2_STREAM_CLOSED: 5,
    NGHTTP2_FRAME_SIZE_ERROR: 6,
    NGHTTP2_REFUSED_STREAM: 7,
    NGHTTP2_CANCEL: 8,
    NGHTTP2_COMPRESSION_ERROR: 9,
    NGHTTP2_CONNECT_ERROR: 10,
    NGHTTP2_ENHANCE_YOUR_CALM: 11,
    NGHTTP2_INADEQUATE_SECURITY: 12,
    NGHTTP2_HTTP_1_1_REQUIRED: 13,
    NGHTTP2_DEFAULT_WEIGHT: 16,
    HTTP2_HEADER_STATUS: ":status",
    HTTP2_HEADER_METHOD: ":method",
    HTTP2_HEADER_AUTHORITY: ":authority",
    HTTP2_HEADER_SCHEME: ":scheme",
    HTTP2_HEADER_PATH: ":path",
    HTTP2_HEADER_PROTOCOL: ":protocol",
    HTTP2_HEADER_ACCEPT_ENCODING: "accept-encoding",
    HTTP2_HEADER_ACCEPT_LANGUAGE: "accept-language",
    HTTP2_HEADER_ACCEPT_RANGES: "accept-ranges",
    HTTP2_HEADER_ACCEPT: "accept",
    HTTP2_HEADER_ACCESS_CONTROL_ALLOW_CREDENTIALS: "access-control-allow-credentials",
    HTTP2_HEADER_ACCESS_CONTROL_ALLOW_HEADERS: "access-control-allow-headers",
    HTTP2_HEADER_ACCESS_CONTROL_ALLOW_METHODS: "access-control-allow-methods",
    HTTP2_HEADER_ACCESS_CONTROL_ALLOW_ORIGIN: "access-control-allow-origin",
    HTTP2_HEADER_ACCESS_CONTROL_EXPOSE_HEADERS: "access-control-expose-headers",
    HTTP2_HEADER_ACCESS_CONTROL_REQUEST_HEADERS: "access-control-request-headers",
    HTTP2_HEADER_ACCESS_CONTROL_REQUEST_METHOD: "access-control-request-method",
    HTTP2_HEADER_AGE: "age",
    HTTP2_HEADER_AUTHORIZATION: "authorization",
    HTTP2_HEADER_CACHE_CONTROL: "cache-control",
    HTTP2_HEADER_CONNECTION: "connection",
    HTTP2_HEADER_CONTENT_DISPOSITION: "content-disposition",
    HTTP2_HEADER_CONTENT_ENCODING: "content-encoding",
    HTTP2_HEADER_CONTENT_LENGTH: "content-length",
    HTTP2_HEADER_CONTENT_TYPE: "content-type",
    HTTP2_HEADER_COOKIE: "cookie",
    HTTP2_HEADER_DATE: "date",
    HTTP2_HEADER_ETAG: "etag",
    HTTP2_HEADER_FORWARDED: "forwarded",
    HTTP2_HEADER_HOST: "host",
    HTTP2_HEADER_IF_MODIFIED_SINCE: "if-modified-since",
    HTTP2_HEADER_IF_NONE_MATCH: "if-none-match",
    HTTP2_HEADER_IF_RANGE: "if-range",
    HTTP2_HEADER_LAST_MODIFIED: "last-modified",
    HTTP2_HEADER_LINK: "link",
    HTTP2_HEADER_LOCATION: "location",
    HTTP2_HEADER_RANGE: "range",
    HTTP2_HEADER_REFERER: "referer",
    HTTP2_HEADER_SERVER: "server",
    HTTP2_HEADER_SET_COOKIE: "set-cookie",
    HTTP2_HEADER_STRICT_TRANSPORT_SECURITY: "strict-transport-security",
    HTTP2_HEADER_TRANSFER_ENCODING: "transfer-encoding",
    HTTP2_HEADER_TE: "te",
    HTTP2_HEADER_UPGRADE_INSECURE_REQUESTS: "upgrade-insecure-requests",
    HTTP2_HEADER_UPGRADE: "upgrade",
    HTTP2_HEADER_USER_AGENT: "user-agent",
    HTTP2_HEADER_VARY: "vary",
    HTTP2_HEADER_X_CONTENT_TYPE_OPTIONS: "x-content-type-options",
    HTTP2_HEADER_X_FRAME_OPTIONS: "x-frame-options",
    HTTP2_HEADER_KEEP_ALIVE: "keep-alive",
    HTTP2_HEADER_PROXY_CONNECTION: "proxy-connection",
    HTTP2_HEADER_X_XSS_PROTECTION: "x-xss-protection",
    HTTP2_HEADER_ALT_SVC: "alt-svc",
    HTTP2_HEADER_CONTENT_SECURITY_POLICY: "content-security-policy",
    HTTP2_HEADER_EARLY_DATA: "early-data",
    HTTP2_HEADER_EXPECT_CT: "expect-ct",
    HTTP2_HEADER_ORIGIN: "origin",
    HTTP2_HEADER_PURPOSE: "purpose",
    HTTP2_HEADER_TIMING_ALLOW_ORIGIN: "timing-allow-origin",
    HTTP2_HEADER_X_FORWARDED_FOR: "x-forwarded-for",
    HTTP2_HEADER_PRIORITY: "priority",
    HTTP2_HEADER_ACCEPT_CHARSET: "accept-charset",
    HTTP2_HEADER_ACCESS_CONTROL_MAX_AGE: "access-control-max-age",
    HTTP2_HEADER_ALLOW: "allow",
    HTTP2_HEADER_CONTENT_LANGUAGE: "content-language",
    HTTP2_HEADER_CONTENT_LOCATION: "content-location",
    HTTP2_HEADER_CONTENT_MD5: "content-md5",
    HTTP2_HEADER_CONTENT_RANGE: "content-range",
    HTTP2_HEADER_DNT: "dnt",
    HTTP2_HEADER_EXPECT: "expect",
    HTTP2_HEADER_EXPIRES: "expires",
    HTTP2_HEADER_FROM: "from",
    HTTP2_HEADER_IF_MATCH: "if-match",
    HTTP2_HEADER_IF_UNMODIFIED_SINCE: "if-unmodified-since",
    HTTP2_HEADER_MAX_FORWARDS: "max-forwards",
    HTTP2_HEADER_PREFER: "prefer",
    HTTP2_HEADER_PROXY_AUTHENTICATE: "proxy-authenticate",
    HTTP2_HEADER_PROXY_AUTHORIZATION: "proxy-authorization",
    HTTP2_HEADER_REFRESH: "refresh",
    HTTP2_HEADER_RETRY_AFTER: "retry-after",
    HTTP2_HEADER_TRAILER: "trailer",
    HTTP2_HEADER_TK: "tk",
    HTTP2_HEADER_VIA: "via",
    HTTP2_HEADER_WARNING: "warning",
    HTTP2_HEADER_WWW_AUTHENTICATE: "www-authenticate",
    HTTP2_HEADER_HTTP2_SETTINGS: "http2-settings",
    HTTP2_METHOD_ACL: "ACL",
    HTTP2_METHOD_BASELINE_CONTROL: "BASELINE-CONTROL",
    HTTP2_METHOD_BIND: "BIND",
    HTTP2_METHOD_CHECKIN: "CHECKIN",
    HTTP2_METHOD_CHECKOUT: "CHECKOUT",
    HTTP2_METHOD_CONNECT: "CONNECT",
    HTTP2_METHOD_COPY: "COPY",
    HTTP2_METHOD_DELETE: "DELETE",
    HTTP2_METHOD_GET: "GET",
    HTTP2_METHOD_HEAD: "HEAD",
    HTTP2_METHOD_LABEL: "LABEL",
    HTTP2_METHOD_LINK: "LINK",
    HTTP2_METHOD_LOCK: "LOCK",
    HTTP2_METHOD_MERGE: "MERGE",
    HTTP2_METHOD_MKACTIVITY: "MKACTIVITY",
    HTTP2_METHOD_MKCALENDAR: "MKCALENDAR",
    HTTP2_METHOD_MKCOL: "MKCOL",
    HTTP2_METHOD_MKREDIRECTREF: "MKREDIRECTREF",
    HTTP2_METHOD_MKWORKSPACE: "MKWORKSPACE",
    HTTP2_METHOD_MOVE: "MOVE",
    HTTP2_METHOD_OPTIONS: "OPTIONS",
    HTTP2_METHOD_ORDERPATCH: "ORDERPATCH",
    HTTP2_METHOD_PATCH: "PATCH",
    HTTP2_METHOD_POST: "POST",
    HTTP2_METHOD_PRI: "PRI",
    HTTP2_METHOD_PROPFIND: "PROPFIND",
    HTTP2_METHOD_PROPPATCH: "PROPPATCH",
    HTTP2_METHOD_PUT: "PUT",
    HTTP2_METHOD_REBIND: "REBIND",
    HTTP2_METHOD_REPORT: "REPORT",
    HTTP2_METHOD_SEARCH: "SEARCH",
    HTTP2_METHOD_TRACE: "TRACE",
    HTTP2_METHOD_UNBIND: "UNBIND",
    HTTP2_METHOD_UNCHECKOUT: "UNCHECKOUT",
    HTTP2_METHOD_UNLINK: "UNLINK",
    HTTP2_METHOD_UNLOCK: "UNLOCK",
    HTTP2_METHOD_UPDATE: "UPDATE",
    HTTP2_METHOD_UPDATEREDIRECTREF: "UPDATEREDIRECTREF",
    HTTP2_METHOD_VERSION_CONTROL: "VERSION-CONTROL",
    HTTP_STATUS_CONTINUE: 100,
    HTTP_STATUS_SWITCHING_PROTOCOLS: 101,
    HTTP_STATUS_PROCESSING: 102,
    HTTP_STATUS_EARLY_HINTS: 103,
    HTTP_STATUS_OK: 200,
    HTTP_STATUS_CREATED: 201,
    HTTP_STATUS_ACCEPTED: 202,
    HTTP_STATUS_NON_AUTHORITATIVE_INFORMATION: 203,
    HTTP_STATUS_NO_CONTENT: 204,
    HTTP_STATUS_RESET_CONTENT: 205,
    HTTP_STATUS_PARTIAL_CONTENT: 206,
    HTTP_STATUS_MULTI_STATUS: 207,
    HTTP_STATUS_ALREADY_REPORTED: 208,
    HTTP_STATUS_IM_USED: 226,
    HTTP_STATUS_MULTIPLE_CHOICES: 300,
    HTTP_STATUS_MOVED_PERMANENTLY: 301,
    HTTP_STATUS_FOUND: 302,
    HTTP_STATUS_SEE_OTHER: 303,
    HTTP_STATUS_NOT_MODIFIED: 304,
    HTTP_STATUS_USE_PROXY: 305,
    HTTP_STATUS_TEMPORARY_REDIRECT: 307,
    HTTP_STATUS_PERMANENT_REDIRECT: 308,
    HTTP_STATUS_BAD_REQUEST: 400,
    HTTP_STATUS_UNAUTHORIZED: 401,
    HTTP_STATUS_PAYMENT_REQUIRED: 402,
    HTTP_STATUS_FORBIDDEN: 403,
    HTTP_STATUS_NOT_FOUND: 404,
    HTTP_STATUS_METHOD_NOT_ALLOWED: 405,
    HTTP_STATUS_NOT_ACCEPTABLE: 406,
    HTTP_STATUS_PROXY_AUTHENTICATION_REQUIRED: 407,
    HTTP_STATUS_REQUEST_TIMEOUT: 408,
    HTTP_STATUS_CONFLICT: 409,
    HTTP_STATUS_GONE: 410,
    HTTP_STATUS_LENGTH_REQUIRED: 411,
    HTTP_STATUS_PRECONDITION_FAILED: 412,
    HTTP_STATUS_PAYLOAD_TOO_LARGE: 413,
    HTTP_STATUS_URI_TOO_LONG: 414,
    HTTP_STATUS_UNSUPPORTED_MEDIA_TYPE: 415,
    HTTP_STATUS_RANGE_NOT_SATISFIABLE: 416,
    HTTP_STATUS_EXPECTATION_FAILED: 417,
    HTTP_STATUS_TEAPOT: 418,
    HTTP_STATUS_MISDIRECTED_REQUEST: 421,
    HTTP_STATUS_UNPROCESSABLE_ENTITY: 422,
    HTTP_STATUS_LOCKED: 423,
    HTTP_STATUS_FAILED_DEPENDENCY: 424,
    HTTP_STATUS_TOO_EARLY: 425,
    HTTP_STATUS_UPGRADE_REQUIRED: 426,
    HTTP_STATUS_PRECONDITION_REQUIRED: 428,
    HTTP_STATUS_TOO_MANY_REQUESTS: 429,
    HTTP_STATUS_REQUEST_HEADER_FIELDS_TOO_LARGE: 431,
    HTTP_STATUS_UNAVAILABLE_FOR_LEGAL_REASONS: 451,
    HTTP_STATUS_INTERNAL_SERVER_ERROR: 500,
    HTTP_STATUS_NOT_IMPLEMENTED: 501,
    HTTP_STATUS_BAD_GATEWAY: 502,
    HTTP_STATUS_SERVICE_UNAVAILABLE: 503,
    HTTP_STATUS_GATEWAY_TIMEOUT: 504,
    HTTP_STATUS_HTTP_VERSION_NOT_SUPPORTED: 505,
    HTTP_STATUS_VARIANT_ALSO_NEGOTIATES: 506,
    HTTP_STATUS_INSUFFICIENT_STORAGE: 507,
    HTTP_STATUS_LOOP_DETECTED: 508,
    HTTP_STATUS_BANDWIDTH_LIMIT_EXCEEDED: 509,
    HTTP_STATUS_NOT_EXTENDED: 510,
    HTTP_STATUS_NETWORK_AUTHENTICATION_REQUIRED: 511,
  };

  const MAX_ADDITIONAL_SETTINGS = 10;
  const kMaxInt = 4294967295;
  const kSettingIds: Record<number, string> = {
    0x1: "headerTableSize", 0x2: "enablePush", 0x3: "maxConcurrentStreams", 0x4: "initialWindowSize",
    0x5: "maxFrameSize", 0x6: "maxHeaderListSize", 0x8: "enableConnectProtocol",
  };
  const kDefaultSettings = {
    headerTableSize: 4096, enablePush: true, maxConcurrentStreams: 2 ** 32 - 1, initialWindowSize: 65535,
    maxFrameSize: 16384, maxHeaderListSize: 65535, maxHeaderSize: 65535, enableConnectProtocol: false,
  };
  const ranges: [name: string, min: number, max: number][] = [
    ["headerTableSize", 0, kMaxInt], ["initialWindowSize", 0, 2147483647], ["maxFrameSize", 16384, 16777215],
    ["maxConcurrentStreams", 0, kMaxInt], ["maxHeaderListSize", 0, kMaxInt], ["maxHeaderSize", 0, kMaxInt],
  ];

  function settingError<T extends Error>(error: T): T {
    return Object.assign(error, { code: "ERR_HTTP2_INVALID_SETTING_VALUE" });
  }
  function invalidValue(name: string, value: unknown) {
    return settingError(new RangeError(`Invalid value for setting "${name}": ${String(value)}`));
  }
  function outOfRange(value: unknown, min: number, max: number): boolean {
    return typeof value !== "number" || value < min || value > max || Number.isNaN(value);
  }
  function validateCustom(custom: unknown) {
    if (typeof custom !== "object" || custom === null) throw invalidValue("customSettings", custom);
    const keys = Object.keys(custom);
    if (keys.length > MAX_ADDITIONAL_SETTINGS) {
      throw Object.assign(new Error("Number of custom settings exceeds MAX_ADDITIONAL_SETTINGS"), { code: "ERR_HTTP2_TOO_MANY_CUSTOM_SETTINGS" });
    }
    for (const key of keys) {
      const id = Number(key);
      const value = (custom as Record<string, unknown>)[key];
      if (!Number.isInteger(id) || id < 0 || id > 0xffff) throw invalidValue(key, value);
      if (typeof value !== "number" || value < 0 || value > kMaxInt || !Number.isFinite(value)) throw invalidValue(key, value);
    }
  }
  function validateSettings(settings: unknown): asserts settings is Settings {
    if (typeof settings !== "object" || settings === null || Array.isArray(settings)) {
      throw Object.assign(new TypeError(`The "settings" argument must be of type object. Received ${internal.describe(settings)}`), { code: "ERR_INVALID_ARG_TYPE" });
    }
    const values = settings as Settings;
    for (const [name, min, max] of ranges) {
      if (values[name] !== undefined && outOfRange(values[name], min, max)) throw invalidValue(name, values[name]);
    }
    for (const name of ["enablePush", "enableConnectProtocol"]) {
      if (values[name] !== undefined && typeof values[name] !== "boolean") {
        throw settingError(new TypeError(`Invalid value for setting "${name}": ${String(values[name])}`));
      }
    }
    if (values.customSettings !== undefined) validateCustom(values.customSettings);
  }

  function getPackedSettings(settings?: unknown) {
    if (settings === undefined) return Buffer.alloc(0);
    validateSettings(settings);
    const flag = (value: unknown) => (value ? 1 : 0);
    const entries: [number, unknown][] = [];
    const push = (id: number, value: unknown) => { if (value !== undefined) entries.push([id, value]); };
    push(0x1, settings.headerTableSize);
    push(0x2, settings.enablePush === undefined ? undefined : flag(settings.enablePush));
    push(0x3, settings.maxConcurrentStreams);
    push(0x4, settings.initialWindowSize);
    push(0x5, settings.maxFrameSize);
    push(0x6, settings.maxHeaderListSize ?? settings.maxHeaderSize);
    push(0x8, settings.enableConnectProtocol === undefined ? undefined : flag(settings.enableConnectProtocol));
    const custom = settings.customSettings ?? {};
    for (const key of Object.keys(custom).sort((a, b) => Number(a) - Number(b))) entries.push([Number(key), custom[key]]);
    const buffer = Buffer.alloc(entries.length * 6);
    entries.forEach(([id, value], index) => {
      buffer.writeUInt16BE(id, index * 6);
      buffer.writeUInt32BE(value as number, index * 6 + 2);
    });
    return buffer;
  }

  function received(value: unknown): string {
    if (value === null) return "null";
    if (typeof value === "object") return "an instance of " + ((value as { constructor?: { name?: string } }).constructor?.name || "Object");
    if (typeof value === "function") return `function ${value.name}`;
    if (typeof value === "string") return `type string ('${value}')`;
    if (typeof value === "symbol" || typeof value === "number") return `type ${typeof value} (${String(value)})`;
    return `type ${typeof value} (${JSON.stringify(value)})`;
  }

  function getUnpackedSettings(buf?: unknown, options?: { validate?: boolean }) {
    if (buf === undefined) return { ...kDefaultSettings };
    if (!Buffer.isBuffer(buf) && !ArrayBuffer.isView(buf) || buf instanceof DataView) {
      throw Object.assign(new TypeError(`The "buf" argument must be an instance of Buffer or TypedArray. Received ${received(buf)}`), { code: "ERR_INVALID_ARG_TYPE" });
    }
    const bytes = buf as Bytes;
    if (bytes.length % 6 !== 0) {
      throw Object.assign(new RangeError("Packed settings length must be a multiple of six"), { code: "ERR_HTTP2_INVALID_PACKED_SETTINGS_LENGTH" });
    }
    const settings: Settings = {};
    const custom: Record<string, number> = {};
    for (let i = 0; i < bytes.length; i += 6) {
      const type = bytes[i] * 256 + bytes[i + 1];
      const value = ((bytes[i + 2] << 24) | (bytes[i + 3] << 16) | (bytes[i + 4] << 8) | bytes[i + 5]) >>> 0;
      const name = kSettingIds[type];
      if (!name) {
        custom[String(type)] = value;
        continue;
      }
      settings[name] = name === "enablePush" || name === "enableConnectProtocol" ? value !== 0 : value;
      if (name === "maxHeaderListSize") settings.maxHeaderSize = value;
    }
    if (Object.keys(custom).length) settings.customSettings = custom;
    if (options?.validate) validateSettings(settings);
    return settings;
  }

  return {
    constants,
    createServer: thrower("createServer"),
    createSecureServer: thrower("createSecureServer"),
    getDefaultSettings: () => getUnpackedSettings(),
    getPackedSettings,
    getUnpackedSettings,
    performServerHandshake: thrower("performServerHandshake"),
    sensitiveHeaders: Symbol.for("nodejs.http2.sensitiveHeaders"),
    Http2ServerRequest,
    Http2ServerResponse,
    connect: thrower("connect"),
    ClientHttp2Session,
  };
})
