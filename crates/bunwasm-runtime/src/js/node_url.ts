// node:url: WHATWG URL plus Node's file-URL helpers and the legacy
// url.parse/format/resolve API.
(function (internal: BunWasm.Internal) {
  "use strict";
  const { Boolean } = internal.primordials;
  type HttpOptions = Record<string, string | number>;
  type UrlFields = { [Key in "protocol" | "auth" | "host" | "port" | "hostname" | "hash" | "search" | "pathname"]?: string | null } & { slashes?: boolean | null; query?: unknown };
  const native = internal.native;

  function invalidArg(name: string, expected: string, value: unknown) {
    return Object.assign(new TypeError(`The "${name}" argument must be ${expected}. Received ${internal.describe(value)}`), { code: "ERR_INVALID_ARG_TYPE" });
  }

  const hrefGetter = Object.getOwnPropertyDescriptor(URL.prototype, "href")?.get;

  function isURL(value: unknown): value is URL {
    if (!hrefGetter) return false;
    try { hrefGetter.call(value); return true; }
    catch { return false; }
  }

  function fileURLToPath(input: unknown) {
    if (typeof input !== "string" && !isURL(input)) throw invalidArg("url", "of type string", input);
    const url = typeof input === "string" ? URL.parse(input) : input;
    if (!url || url.protocol !== "file:") {
      throw Object.assign(new TypeError("The URL must be of scheme file"), { code: "ERR_INVALID_URL_SCHEME" });
    }
    if (url.hostname !== "" && url.hostname !== "localhost") {
      throw Object.assign(new TypeError(`File URL host must be "localhost" or empty on linux`), { code: "ERR_INVALID_FILE_URL_HOST" });
    }
    if (/%2f/i.test(url.pathname)) {
      throw Object.assign(new TypeError("File URL path must not include encoded / characters"), { code: "ERR_INVALID_FILE_URL_PATH" });
    }
    return decodeURIComponent(url.pathname);
  }

  function pathToFileURL(path: unknown) {
    const resolved = internal.require("path").resolve(String(path));
    const withSlash = String(path).endsWith("/") && !resolved.endsWith("/") ? resolved + "/" : resolved;
    const encoded = withSlash.replace(/%/g, "%25").replace(/\\/g, "%5C").replace(/\n/g, "%0A").replace(/\r/g, "%0D").replace(/\t/g, "%09");
    const url = new URL("file://");
    url.pathname = encoded;
    return url;
  }

  // --- legacy API -------------------------------------------------------------

  class Url {
    declare protocol: string | null;
    declare slashes: boolean | null;
    declare auth: string | null;
    declare host: string | null;
    declare port: string | null;
    declare hostname: string | null;
    declare hash: string | null;
    declare search: string | null;
    declare query: string | Record<string, unknown> | null;
    declare pathname: string | null;
    declare path: string | null;
    declare href: string | null;
    constructor() {
      this.protocol = null;
      this.slashes = null;
      this.auth = null;
      this.host = null;
      this.port = null;
      this.hostname = null;
      this.hash = null;
      this.search = null;
      this.query = null;
      this.pathname = null;
      this.path = null;
      this.href = null;
    }

    format() {
      return format(this);
    }

    resolve(relative: string | Url) {
      return this.resolveObject(parse(relative, false, true)).format();
    }

    // Port of Url.prototype.resolveObject in vendor/bun/src/js/node/url.ts (Node's legacy resolver).
    resolveObject(relative: string | Url): Url {
      return resolveUrlObject(this, relative);
    }
  }

  const SLASHED_PROTOCOLS = new Set<string | null>(["http:", "https:", "ftp:", "gopher:", "file:", "ws:", "wss:"]);
  const UNSAFE_PROTOCOLS = new Set<string | null | undefined>(["javascript:"]);
  // Bun's slashedProtocol table names each protocol with and without its colon.
  function isSlashedProtocol(protocol: string | null | undefined) {
    return protocol != null && (SLASHED_PROTOCOLS.has(protocol) || SLASHED_PROTOCOLS.has(protocol + ":"));
  }

  // The legacy resolver reads and writes any field, including ones a caller added.
  // Url's text fields; Array.prototype.shift can also leave them undefined, as in Node.
  type Fields = { [Key in keyof Url]: Url[Key] extends string | null ? Url[Key] | undefined : Url[Key] };

  function copyFields(target: Fields, source: Fields, except?: string) {
    for (const key of Object.keys(source)) if (key !== except) (target as Record<string, unknown>)[key] = (source as Record<string, unknown>)[key];
  }

  function finishResolved(result: Fields): Url {
    result.href = result.format();
    return result as Url;
  }

  function prependHost(path: string[], host: string) {
    if (path[0] === "") path[0] = host;
    else path.unshift(host);
  }

  // user@host left in a host field moves to auth and host.
  function splitAuthFromHost(result: Fields) {
    const authInHost = result.host && result.host.indexOf("@") > 0 ? result.host.split("@") : false;
    if (!authInHost) return;
    result.auth = authInHost.shift();
    result.hostname = result.host = authInHost.shift();
  }

  function setPath(result: Fields) {
    if (result.pathname !== null || result.search !== null) result.path = (result.pathname || "") + (result.search || "");
  }

  // Port of Url.prototype.resolveObject in vendor/bun/src/js/node/url.ts (Node's legacy resolver).
  function resolveUrlObject(base: Url, relativeInput: string | Url): Url {
    const relative: Fields = typeof relativeInput === "string" ? parse(relativeInput, false, true) : relativeInput;
    const result: Fields = new Url();
    copyFields(result, base);
    // The hash is always overridden, even by href="".
    result.hash = relative.hash;
    if (relative.href === "") return finishResolved(result);
    if (relative.slashes && !relative.protocol) return resolveSchemeRelative(result, relative);
    if (relative.protocol && relative.protocol !== result.protocol) return resolveOtherProtocol(result, relative);
    return resolvePath(result, relative);
  }

  // hrefs like //foo/bar always cut to the protocol.
  function resolveSchemeRelative(result: Fields, relative: Fields): Url {
    copyFields(result, relative, "protocol");
    if (isSlashedProtocol(result.protocol) && result.hostname && !result.pathname) {
      result.pathname = "/";
      result.path = result.pathname;
    }
    return finishResolved(result);
  }

  function takeHostFromPath(result: Fields, relative: Fields) {
    const relPath: string[] = (relative.pathname || "").split("/");
    while (relPath.length && !(relative.host = relPath.shift())) {}
    relative.host ||= "";
    relative.hostname ||= "";
    if (relPath[0] !== "") relPath.unshift("");
    if (relPath.length < 2) relPath.unshift("");
    result.pathname = relPath.join("/");
  }

  function resolveOtherProtocol(result: Fields, relative: Fields): Url {
    const protocol = relative.protocol;
    // A protocol outside the known URL schemes is taken as absolute.
    if (!isSlashedProtocol(protocol)) {
      copyFields(result, relative);
      return finishResolved(result);
    }
    result.protocol = protocol;
    const hostless = protocol === "file" || protocol === "file:" || UNSAFE_PROTOCOLS.has(protocol) || UNSAFE_PROTOCOLS.has(protocol + ":");
    if (!relative.host && !hostless) takeHostFromPath(result, relative);
    else result.pathname = relative.pathname;
    result.search = relative.search;
    result.query = relative.query;
    result.host = relative.host || "";
    result.auth = relative.auth;
    result.hostname = relative.hostname || relative.host;
    result.port = relative.port;
    if (result.pathname || result.search) result.path = (result.pathname || "") + (result.search || "");
    result.slashes = result.slashes || relative.slashes;
    return finishResolved(result);
  }

  // A non-slashed url's relative links like ../.. can crawl up to the hostname too.
  // Node keeps the operand of its && / || chain rather than a strict boolean.
  type EndsAbsolute = string | boolean | null | undefined;

  function crawlToHost(result: Fields, relative: Fields, srcPath: string[], relPath: string[], mustEndAbs: EndsAbsolute) {
    result.hostname = "";
    result.port = null;
    if (result.host) prependHost(srcPath, result.host);
    result.host = "";
    if (relative.protocol) {
      relative.hostname = null;
      relative.port = null;
      result.auth = null;
      if (relative.host) prependHost(relPath, relative.host);
      relative.host = null;
    }
    return mustEndAbs && (relPath[0] === "" || srcPath[0] === "");
  }

  function takeAbsoluteHost(result: Fields, relative: Fields) {
    if (relative.host || relative.host === "") {
      if (result.host !== relative.host) result.auth = null;
      result.host = relative.host;
      result.port = relative.port;
    }
    if (relative.hostname || relative.hostname === "") {
      if (result.hostname !== relative.hostname) result.auth = null;
      result.hostname = relative.hostname;
    }
  }

  // Only the search is pulled out, like href='?foo'.
  function resolveSearchOnly(result: Fields, relative: Fields, srcPath: string[], crawled: boolean): Url {
    if (crawled) {
      result.hostname = result.host = srcPath.shift();
      splitAuthFromHost(result);
    }
    result.search = relative.search;
    result.query = relative.query;
    setPath(result);
    return finishResolved(result);
  }

  function resolvePath(result: Fields, relative: Fields): Url {
    const isSourceAbs = result.pathname && result.pathname.charAt(0) === "/";
    const isRelAbs = relative.host || (relative.pathname && relative.pathname.charAt(0) === "/");
    let mustEndAbs: EndsAbsolute = isRelAbs || isSourceAbs || (result.host && relative.pathname);
    const removeAllDots = mustEndAbs;
    let srcPath: string[] = (result.pathname && result.pathname.split("/")) || [];
    const relPath: string[] = (relative.pathname && relative.pathname.split("/")) || [];
    const psychotic = Boolean(result.protocol && !isSlashedProtocol(result.protocol));
    if (psychotic) mustEndAbs = crawlToHost(result, relative, srcPath, relPath, mustEndAbs);

    if (isRelAbs) {
      takeAbsoluteHost(result, relative);
      result.search = relative.search;
      result.query = relative.query;
      srcPath = relPath;
    } else if (relPath.length) {
      // Throw away the existing file and take the new path instead.
      srcPath.pop();
      srcPath = srcPath.concat(relPath);
      result.search = relative.search;
      result.query = relative.query;
    } else if (relative.search !== null && relative.search !== undefined) {
      return resolveSearchOnly(result, relative, srcPath, psychotic);
    }
    if (!srcPath.length) {
      result.pathname = null;
      result.path = result.search ? "/" + result.search : null;
      return finishResolved(result);
    }
    return finishPath(result, relative, srcPath, { mustEndAbs, removeAllDots, psychotic });
  }

  // Strips single dots and resolves double dots to the parent directory; returns how many
  // `..` went above the root.
  function removeDots(srcPath: string[]) {
    let up = 0;
    for (let i = srcPath.length; i >= 0; i--) {
      const part = srcPath[i];
      if (part === ".") {
        srcPath.splice(i, 1);
      } else if (part === "..") {
        srcPath.splice(i, 1);
        up++;
      } else if (up) {
        srcPath.splice(i, 1);
        up--;
      }
    }
    return up;
  }

  function finishPath(result: Fields, relative: Fields, srcPath: string[], flags: { mustEndAbs: unknown; removeAllDots: unknown; psychotic: boolean }): Url {
    let mustEndAbs = flags.mustEndAbs;
    // A url that ends in . or .. gets a trailing slash; one that ends in anything else does not.
    const last = srcPath[srcPath.length - 1];
    const hasTrailingSlash = ((result.host || relative.host || srcPath.length > 1) && (last === "." || last === "..")) || last === "";
    let up = removeDots(srcPath);
    // A path allowed to go above the root keeps its leading ..s.
    if (!mustEndAbs && !flags.removeAllDots) for (; up--; up) srcPath.unshift("..");
    if (mustEndAbs && srcPath[0] !== "" && (!srcPath[0] || srcPath[0].charAt(0) !== "/")) srcPath.unshift("");
    if (hasTrailingSlash && srcPath.join("/").slice(-1) !== "/") srcPath.push("");

    const isAbsolute = srcPath[0] === "" || (srcPath[0] && srcPath[0].charAt(0) === "/");
    if (flags.psychotic) {
      result.hostname = isAbsolute ? "" : srcPath.length ? srcPath.shift() : "";
      result.host = result.hostname;
      splitAuthFromHost(result);
    }
    mustEndAbs ||= result.host && srcPath.length;
    if (mustEndAbs && !isAbsolute) srcPath.unshift("");

    if (srcPath.length > 0) {
      result.pathname = srcPath.join("/");
    } else {
      result.pathname = null;
      result.path = null;
    }
    setPath(result);
    result.auth = relative.auth || result.auth;
    result.slashes = result.slashes || relative.slashes;
    return finishResolved(result);
  }
  const codes = (text: string) => new Set(Array.from(text, (char) => char.charCodeAt(0)));
  // Bun's legacy parser (vendor/bun/src/js/node/url.ts): characters never allowed in a host
  // end it, as do the host-ending /, ? and #. Forbidden sets apply after IDNA.
  const NON_HOST = codes(" \"%';<>\\^`{|}");
  const HOST_END = codes("#/?");
  const FORBIDDEN_HOST = codes("\0\t\n\r #%/:<>?@[\\]^|");
  const FORBIDDEN_IPV6_HOST = codes("\0\t\n\r #%/<>?@\\^|");
  const HOSTNAME_END = codes("/\\#?:");
  const AUTO_ESCAPE = /['{}|\\^`<>" \r\n\t]/g;
  const HOSTNAME_MAX_LENGTH = 255;

  function invalidURL(input: string) {
    return internal.require("url_errors").invalidURL(input);
  }

  function hasCode(text: string, set: Set<number>) {
    for (let i = 0; i < text.length; i++) if (set.has(text.charCodeAt(i))) return true;
    return false;
  }

  function hasNonAscii(text: string) {
    for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) > 0x7f) return true;
    return false;
  }

  /** The last @ before a host-ending character ends the auth; the first non-host character ends the host. */
  function splitAuthority(text: string) {
    let atSign = -1;
    let nonHost = -1;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code === 64) {
        atSign = i;
        nonHost = -1;
        continue;
      }
      if (nonHost === -1 && (NON_HOST.has(code) || HOST_END.has(code))) nonHost = i;
      if (HOST_END.has(code)) break;
    }
    const end = nonHost === -1 ? text.length : nonHost;
    return { auth: atSign === -1 ? null : text.slice(0, atSign), host: text.slice(atSign + 1, end), rest: text.slice(end) };
  }

  /** Bun's getHostname: a hostname character that cannot appear there moves the remainder into the path. */
  function cutHostname(hostname: string, rest: string) {
    for (let i = 0; i < hostname.length; i++) {
      if (HOSTNAME_END.has(hostname.charCodeAt(i))) return { hostname: hostname.slice(0, i), rest: `/${hostname.slice(i)}${rest}` };
    }
    return { hostname, rest };
  }

  function asciiHostname(hostname: string, input: string) {
    const ascii = hasNonAscii(hostname) ? native.domainToASCII(hostname) : hostname;
    if (ascii === "" || hasCode(ascii, FORBIDDEN_HOST)) throw invalidURL(input);
    return ascii;
  }

  function autoEscape(text: string) {
    return text.replace(AUTO_ESCAPE, (char) => "%" + char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0"));
  }

  /** Bun escapes these characters before splitting the hash and query, so each part gets the same escape. */
  function escapeParts(result: Url) {
    if (result.hash) result.hash = autoEscape(result.hash);
    if (result.search) result.search = autoEscape(result.search);
    if (typeof result.query === "string") result.query = autoEscape(result.query);
  }

  /** Parses the authority after `//` into result and returns the post-host remainder. */
  function parseAuthority(result: Url, text: string, input: string) {
    const lineEnd = text.search(/[#/?]/);
    const head = lineEnd < 0 ? text : text.slice(0, lineEnd);
    const split = splitAuthority(head.replace(/[\t\n\r]/g, "") + (lineEnd < 0 ? "" : text.slice(lineEnd)));
    if (split.auth !== null) result.auth = decodeURIComponent(split.auth);
    let host = split.host;
    const portMatch = /:\d*$/.exec(host);
    if (portMatch) {
      if (portMatch[0] !== ":") result.port = portMatch[0].slice(1);
      host = host.slice(0, portMatch.index);
    }
    const ipv6 = host.startsWith("[") && host.endsWith("]");
    const cut = ipv6 ? { hostname: host, rest: split.rest } : cutHostname(host, split.rest);
    let rest = cut.rest;
    let hostname = cut.hostname.length > HOSTNAME_MAX_LENGTH ? "" : cut.hostname.toLowerCase();
    if (hostname !== "" && ipv6 && hasCode(hostname, FORBIDDEN_IPV6_HOST)) throw invalidURL(input);
    if (hostname !== "" && !ipv6) hostname = asciiHostname(hostname, input);
    result.host = hostname + (result.port ? ":" + result.port : "");
    result.hostname = ipv6 ? hostname.slice(1, -1) : hostname;
    if (ipv6 && !rest.startsWith("/")) rest = "/" + rest;
    return rest;
  }

  // Bun's fast path for a plain path with an optional query: no `@` before the first `?` or `#`,
  // and no `#` at all. Its result keeps the text as given.
  const SIMPLE_PATH = /^(\/\/?(?!\/)[^?\s]*)(\?[^\s]*)?$/;

  function parseSimplePath(trimmed: string, parseQueryString: boolean): Url | null {
    const split = trimmed.search(/[?#]/);
    const head = split < 0 ? trimmed : trimmed.slice(0, split);
    if (head.includes("@") || trimmed.includes("#")) return null;
    const text = head.replaceAll("\\", "/") + trimmed.slice(head.length);
    const match = SIMPLE_PATH.exec(text);
    if (match === null) return null;
    const result = new Url();
    result.path = text;
    result.href = text;
    result.pathname = match[1];
    if (match[2]) {
      result.search = match[2];
      const query = match[2].slice(1);
      result.query = parseQueryString ? internal.builtin("node:querystring").parse(query) : query;
    } else if (parseQueryString) {
      result.query = Object.create(null);
    }
    return result;
  }

  // `user@host` after the protocol always starts a host, even without slashesDenoteHost.
  function startsWithAuthority(text: string) {
    const unslashed = text.replace(/^[^?#]*/, (head) => head.replaceAll("\\", "/"));
    const protocol = /^[a-z0-9.+-]+:/i.exec(unslashed);
    return /^\/\/[^@/]+@[^@/]+/.test(protocol ? unslashed.slice(protocol[0].length) : unslashed);
  }

  function parse(input: unknown, parseQueryString = false, slashesDenoteHost = false): Url {
    if (input instanceof Url) return input;
    if (typeof input !== "string") throw invalidArg("url", "of type string", input);
    const result = new Url();
    let rest = input.trim();
    if (!slashesDenoteHost) {
      const simple = parseSimplePath(rest, parseQueryString);
      if (simple !== null) return simple;
    }
    // Bun decides whether `//` starts a host on the whole string, query and fragment included.
    const hostMarked = slashesDenoteHost || startsWithAuthority(rest);

    const hashAt = rest.indexOf("#");
    if (hashAt >= 0) {
      result.hash = rest.slice(hashAt);
      rest = rest.slice(0, hashAt);
    }
    const queryAt = rest.indexOf("?");
    if (queryAt >= 0) {
      result.search = rest.slice(queryAt);
      result.query = rest.slice(queryAt + 1);
      rest = rest.slice(0, queryAt);
    } else if (parseQueryString) {
      result.search = null;
      result.query = Object.create(null);
    }
    // Bun turns backslashes into slashes before the first ? or #, which is all that is left here.
    rest = rest.replaceAll("\\", "/");
    if (parseQueryString && typeof result.query === "string") {
      result.query = internal.builtin("node:querystring").parse(result.query);
    }

    const proto = /^([a-z0-9.+-]+:)/i.exec(rest);
    if (proto) {
      result.protocol = proto[1].toLowerCase();
      rest = rest.slice(proto[1].length);
    }
    const hostless = UNSAFE_PROTOCOLS.has(result.protocol);
    let slashes = false;
    // Without a protocol, `//` starts a host only when asked to, or when it is followed by `user@host`.
    if (hostMarked || result.protocol !== null) {
      slashes = rest.startsWith("//");
      if (slashes && !hostless) {
        rest = rest.slice(2);
        result.slashes = true;
      }
    }
    // A protocol outside the slashed ones (mailto:, for one) has its host before the path too.
    if (!hostless && (slashes || (result.protocol !== null && !isSlashedProtocol(result.protocol)))) {
      rest = parseAuthority(result, rest, input);
    }
    if (!hostless) {
      rest = autoEscape(rest);
      escapeParts(result);
    }
    if (rest) result.pathname = rest;
    if (isSlashedProtocol(result.protocol) && result.hostname && !result.pathname) result.pathname = "/";
    const search = result.search || "";
    result.path = result.pathname === null && !search ? null : (result.pathname || "") + search;
    result.href = format(result);
    return result;
  }

  function format(obj: string | URL | UrlFields, options?: Partial<Record<"auth" | "fragment" | "search", boolean>>) {
    if (typeof obj === "string") obj = parse(obj);
    if (obj instanceof URL) {
      const opts = options || {};
      const url = new URL(obj.href);
      if (opts.auth === false) {
        url.username = "";
        url.password = "";
      }
      if (opts.fragment === false) url.hash = "";
      if (opts.search === false) url.search = "";
      return url.href;
    }
    let auth = obj.auth ? encodeURIComponent(obj.auth).replace(/%3A/i, ":") + "@" : "";
    const protocol = obj.protocol ? (obj.protocol.endsWith(":") ? obj.protocol : obj.protocol + ":") : "";
    let host = "";
    if (obj.host) host = auth + obj.host;
    else if (obj.hostname) host = auth + obj.hostname + (obj.port ? ":" + obj.port : "");
    auth = "";
    let pathname = obj.pathname || "";
    // Bun converts the query, including its accessors and value coercion, before it reads an explicit search.
    const query = obj.query;
    const queryString = query && typeof query === "object" && Object.keys(query).length
      ? new internal.web.URLSearchParams(query).toString()
      : "";
    let search = obj.search || "";
    if (!search && queryString) search = "?" + queryString;
    if (search && !search.startsWith("?")) search = "?" + search;
    let hash = obj.hash || "";
    if (hash && !hash.startsWith("#")) hash = "#" + hash;
    const slashes = obj.slashes || SLASHED_PROTOCOLS.has(protocol);
    if (slashes && (obj.slashes || host || protocol === "file:")) {
      host = "//" + host;
      if (pathname && !pathname.startsWith("/")) pathname = "/" + pathname;
    }
    pathname = pathname.replace(/[?#]/g, encodeURIComponent);
    search = search.replace(/#/g, "%23");
    return protocol + host + pathname + search + hash;
  }

  function resolve(from: string, to: string) {
    const base = new URL(from, "resolve://");
    const resolved = new URL(to, base);
    if (resolved.protocol === "resolve:") {
      const { pathname, search, hash } = resolved;
      return pathname + search + hash;
    }
    return resolved.href;
  }

  function urlToHttpOptions(url: URL) {
    const options: HttpOptions = {
      protocol: url.protocol,
      hostname: url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname,
      hash: url.hash,
      search: url.search,
      pathname: url.pathname,
      path: `${url.pathname || ""}${url.search || ""}`,
      href: url.href,
    };
    Object.setPrototypeOf(options, null);
    if (url.port !== "") options.port = Number(url.port);
    if (url.username || url.password) options.auth = `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`;
    return options;
  }

  return {
    URL,
    URLSearchParams,
    Url,
    fileURLToPath,
    pathToFileURL,
    parse,
    format,
    resolve,
    resolveObject: (from: string, to: string) => (from ? parse(from, false, true).resolveObject(to) : to),
    domainToASCII: (domain: unknown) => native.domainToASCII(String(domain)),
    domainToUnicode: (domain: unknown) => native.domainToUnicode(`${domain}`),
    urlToHttpOptions,
  };
})
