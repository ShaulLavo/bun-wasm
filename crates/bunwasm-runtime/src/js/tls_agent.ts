(function (internal: BunWasm.Tls.HttpInternal) {
  "use strict";
  let nextIdentity = 1;
  const objectIdentities = new WeakMap<object, number>();
  const materialIdentities = new Map<string, number>();
  const textEncoder = new TextEncoder();

  function identity(value: object): number {
    const previous = objectIdentities.get(value);
    if (previous !== undefined) return previous;
    const result = nextIdentity++;
    objectIdentities.set(value, result);
    return result;
  }

  function bytes(value: string | Uint8Array): Uint8Array {
    return typeof value === "string" ? textEncoder.encode(value) : value;
  }

  function encoded(value: string | Uint8Array): string {
    const input = bytes(value);
    let result = "";
    for (const byte of input) result += byte.toString(16).padStart(2, "0");
    return `${input.length}:${result}`;
  }

  function material(value: unknown): string {
    if (value === undefined) return "-";
    if (typeof value === "string" || value instanceof Uint8Array) return encoded(value);
    if (Array.isArray(value)) return `[${value.map(material).join(",")}]`;
    if (typeof value === "object" && value !== null) return `@${identity(value)}`;
    return `${typeof value}:${String(value)}`;
  }

  function contextIdentity(options: BunWasm.Tls.HttpOptions): number {
    if (options.secureContext !== undefined) {
      if (typeof options.secureContext !== "object" || options.secureContext === null) throw new TypeError("secureContext must be an object");
      return identity(options.secureContext);
    }
    const key = [material(options.ca), material(options.cert), material(options.key), material(options.passphrase)].join("|");
    const previous = materialIdentities.get(key);
    if (previous !== undefined) return previous;
    const result = nextIdentity++;
    materialIdentities.set(key, result);
    return result;
  }

  function callbackIdentity(value: unknown): number {
    return typeof value === "function" ? identity(value) : 0;
  }

  function alpn(options: BunWasm.Tls.HttpOptions): string {
    return material(options.ALPNProtocols ?? ["http/1.1"]);
  }

  function poolKey(options: BunWasm.Tls.HttpOptions): string {
    const host = String(options.servername || options.hostname || options.host || "localhost").toLowerCase();
    const sni = options.servername === undefined ? "<default>" : String(options.servername).toLowerCase();
    const port = String(options.port ?? 443);
    const verify = options.rejectUnauthorized === false ? "optional" : "required";
    return [
      "https",
      host,
      `sni=${sni}`,
      port,
      `context=${contextIdentity(options)}`,
      `verify=${verify}`,
      `check=${callbackIdentity(options.checkServerIdentity)}`,
      `alpn=${alpn(options)}`,
      `min=${String(options.minVersion ?? "TLSv1.2")}`,
      `max=${String(options.maxVersion ?? "TLSv1.3")}`,
    ].join("|");
  }

  class SecureSocketPool implements BunWasm.Tls.HttpSocketPool {
    readonly sockets: Record<string, BunWasm.Tls.HttpSocket[]>;
    readonly freeSockets: Record<string, BunWasm.Tls.HttpSocket[]>;
    private readonly pool: BunWasm.Tls.HttpSocketPool;
    private readonly reusable: (socket: BunWasm.Tls.HttpSocket) => boolean;
    constructor(options: BunWasm.Tls.HttpAgentOptions, reusable: (socket: BunWasm.Tls.HttpSocket) => boolean) {
      this.pool = new (internal.require("http_agent").SocketPool)(options);
      this.sockets = this.pool.sockets;
      this.freeSockets = this.pool.freeSockets;
      this.reusable = reusable;
    }
    get size(): number { return this.pool.size; }
    take(key: string): BunWasm.Tls.HttpSocket | undefined {
      for (;;) {
        const socket = this.pool.take(key);
        if (!socket) return undefined;
        if (this.reusable(socket)) return socket;
        this.pool.forget(socket);
        socket.destroy();
      }
    }
    track(key: string, socket: BunWasm.Tls.HttpSocket): void { this.pool.track(key, socket); }
    complete(socket: BunWasm.Tls.HttpSocket): void { this.pool.complete(socket); }
    release(socket: BunWasm.Tls.HttpSocket, reusable: boolean): void { this.pool.release(socket, reusable && this.reusable(socket)); }
    forget(socket: BunWasm.Tls.HttpSocket): void { this.pool.forget(socket); }
    destroy(): void { this.pool.destroy(); }
  }

  class SecureAgent extends internal.require("events") {
    readonly options: BunWasm.Tls.HttpAgentOptions;
    readonly keepAlive: boolean;
    readonly _pool: BunWasm.Tls.HttpSocketPool;
    readonly sockets: Record<string, BunWasm.Tls.HttpSocket[]>;
    readonly freeSockets: Record<string, BunWasm.Tls.HttpSocket[]>;
    private readonly connector: (options: BunWasm.Tls.HttpOptions) => BunWasm.Tls.HttpSocket;
    constructor(options: BunWasm.Tls.HttpAgentOptions, connector: (options: BunWasm.Tls.HttpOptions) => BunWasm.Tls.HttpSocket, reusable: (socket: BunWasm.Tls.HttpSocket) => boolean) {
      super();
      this.options = options;
      this.keepAlive = Boolean(options.keepAlive);
      this._pool = new SecureSocketPool(options, reusable);
      this.sockets = this._pool.sockets;
      this.freeSockets = this._pool.freeSockets;
      this.connector = connector;
    }
    get totalSocketCount(): number { return this._pool.size; }
    getName(options: BunWasm.Tls.HttpOptions): string { return poolKey(options); }
    createConnection(options: BunWasm.Tls.HttpOptions): BunWasm.Tls.HttpSocket { return this.connector(options); }
    destroy(): void { this._pool.destroy(); }
  }

  function createAgent(options: BunWasm.Tls.HttpAgentOptions, connector: (options: BunWasm.Tls.HttpOptions) => BunWasm.Tls.HttpSocket, reusable: (socket: BunWasm.Tls.HttpSocket) => boolean): BunWasm.Tls.HttpAgent {
    return new SecureAgent(options, connector, reusable);
  }

  return { poolKey, createAgent } satisfies BunWasm.Tls.HttpAgentFactory;
})
