(function (internal: BunWasm.Tls.HttpInternal) {
  "use strict";
  const HTTP1 = "http/1.1";

  function failure(code: string, message: string, Ctor: ErrorConstructor | TypeErrorConstructor = Error): Error {
    return Object.assign(new Ctor(message), { code });
  }

  function isSecureProtocol(protocol: unknown): boolean {
    return protocol === "https:";
  }

  function protocol(options: BunWasm.Tls.HttpOptions): string {
    return options.protocol === undefined ? "https:" : String(options.protocol);
  }

  function host(options: BunWasm.Tls.HttpOptions): string {
    const value = options.hostname ?? options.host ?? "localhost";
    return String(value);
  }

  function port(options: BunWasm.Tls.HttpOptions): number {
    const value = options.port;
    if (value === undefined || value === null || value === "") return 443;
    const result = Number(value);
    if (!Number.isSafeInteger(result) || result < 0 || result > 65535) throw failure("ERR_SOCKET_BAD_PORT", `Invalid port: ${String(value)}`, RangeError);
    return result;
  }

  function alpn(value: BunWasm.Tls.HttpAlpn | undefined): readonly string[] {
    if (value === undefined) return [HTTP1];
    if (!Array.isArray(value)) throw failure("ERR_TLS_ALPN_INVALID", "HTTPS requires ALPNProtocols to contain only http/1.1", TypeError);
    if (value.length === 0 || value.some(protocol => protocol !== HTTP1)) throw failure("ERR_TLS_ALPN_INVALID", "HTTPS supports only the http/1.1 ALPN protocol", TypeError);
    return [HTTP1];
  }

  function normalize(options: BunWasm.Tls.HttpOptions): BunWasm.Tls.HttpOptions {
    const selected = protocol(options);
    if (!isSecureProtocol(selected)) throw failure("ERR_TLS_NOT_SUPPORTED", "The HTTPS adapter requires the https: protocol", TypeError);
    if (options.socketPath !== undefined) throw failure("ERR_TLS_NOT_SUPPORTED", "HTTPS over Unix sockets is not supported in bun-wasm");
    const selectedHost = host(options);
    const selectedPort = port(options);
    const rejectUnauthorized = options.rejectUnauthorized === undefined ? true : options.rejectUnauthorized;
    if (typeof rejectUnauthorized !== "boolean") throw failure("ERR_INVALID_ARG_TYPE", "The rejectUnauthorized option must be a boolean", TypeError);
    return Object.assign({}, options, {
      protocol: selected,
      hostname: selectedHost,
      host: selectedHost,
      port: selectedPort,
      rejectUnauthorized,
      ALPNProtocols: alpn(options.ALPNProtocols),
    });
  }

  function assertSecureSocket(socket: BunWasm.Tls.HttpSocket): BunWasm.Tls.HttpSocket {
    if (socket && socket.encrypted === true) return socket;
    socket?.destroy(failure("ERR_TLS_NOT_SUPPORTED", "The TLS connector did not return an encrypted socket"));
    throw failure("ERR_TLS_NOT_SUPPORTED", "The TLS connector did not return an encrypted socket");
  }

  function createConnection(options: BunWasm.Tls.HttpOptions): BunWasm.Tls.HttpSocket {
    const selected = normalize(options);
    return assertSecureSocket(internal.builtin("node:tls").connect(selected));
  }

  function isReusableSocket(socket: BunWasm.Tls.HttpSocket): boolean {
    return socket.encrypted === true && socket.secureConnecting === false && !socket.destroyed && socket.closed !== true && socket.readable && socket.writable;
  }

  return { isSecureProtocol, normalize, createConnection, assertSecureSocket, isReusableSocket } satisfies BunWasm.Tls.HttpAdapter;
})
