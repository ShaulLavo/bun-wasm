declare namespace BunWasm.Tls {
  type HttpMaterial = string | Uint8Array;
  type HttpMaterialList = HttpMaterial | readonly HttpMaterial[];
  type HttpAlpn = readonly string[] | Uint8Array;
  type HttpVersion = "TLSv1.2" | "TLSv1.3";
  interface HttpOptions {
    protocol?: string;
    hostname?: string;
    host?: string;
    port?: number | string;
    path?: string;
    socketPath?: unknown;
    socket?: HttpSocket;
    ca?: HttpMaterialList;
    cert?: HttpMaterialList;
    key?: HttpMaterialList;
    passphrase?: string | Uint8Array;
    servername?: string;
    rejectUnauthorized?: boolean;
    checkServerIdentity?: (...args: never[]) => unknown;
    ALPNProtocols?: HttpAlpn;
    minVersion?: HttpVersion;
    maxVersion?: HttpVersion;
    secureContext?: object;
    [name: string]: unknown;
  }
  interface HttpSocket {
    readonly encrypted?: boolean;
    readonly secureConnecting?: boolean;
    readonly destroyed: boolean;
    readonly closed?: boolean;
    readonly readable: boolean;
    readonly writable: boolean;
    on(event: string, listener: (...args: never[]) => void): unknown;
    removeListener(event: string, listener: (...args: never[]) => void): unknown;
    destroy(error?: Error): unknown;
    ref(): unknown;
    unref(): unknown;
    setTimeout(milliseconds: number): unknown;
    setKeepAlive(enable: boolean, delay: number): unknown;
  }
  interface TlsModule {
    connect(options: HttpOptions): HttpSocket;
  }
  interface HttpSocketPool {
    readonly sockets: Record<string, HttpSocket[]>;
    readonly freeSockets: Record<string, HttpSocket[]>;
    readonly size: number;
    take(key: string): HttpSocket | undefined;
    track(key: string, socket: HttpSocket): void;
    complete(socket: HttpSocket): void;
    release(socket: HttpSocket, reusable: boolean): void;
    forget(socket: HttpSocket): void;
    destroy(): void;
  }
  interface HttpAgentOptions {
    keepAlive?: boolean;
    keepAliveMsecs?: number;
    maxFreeSockets?: number;
    timeout?: number;
    [name: string]: unknown;
  }
  interface HttpAgent {
    on(event: string, listener: (...args: unknown[]) => void): unknown;
    once(event: string, listener: (...args: unknown[]) => void): unknown;
    removeListener(event: string, listener: (...args: unknown[]) => void): unknown;
    emit(event: string, ...args: unknown[]): boolean;
    readonly options: HttpAgentOptions;
    readonly keepAlive: boolean;
    readonly sockets: Record<string, HttpSocket[]>;
    readonly freeSockets: Record<string, HttpSocket[]>;
    readonly _pool: HttpSocketPool;
    readonly totalSocketCount: number;
    getName(options: HttpOptions): string;
    createConnection(options: HttpOptions): HttpSocket;
    destroy(): void;
  }
  interface HttpInternal {
    builtin(name: "node:tls"): TlsModule;
    require(name: "events"): new () => {
      on(event: string, listener: (...args: unknown[]) => void): unknown;
      once(event: string, listener: (...args: unknown[]) => void): unknown;
      removeListener(event: string, listener: (...args: unknown[]) => void): unknown;
      emit(event: string, ...args: unknown[]): boolean;
    };
    require(name: "http_agent"): { SocketPool: new (options: HttpAgentOptions) => HttpSocketPool };
  }
  interface HttpAdapter {
    isSecureProtocol(protocol: unknown): boolean;
    normalize(options: HttpOptions): HttpOptions;
    createConnection(options: HttpOptions): HttpSocket;
    assertSecureSocket(socket: HttpSocket): HttpSocket;
    isReusableSocket(socket: HttpSocket): boolean;
  }
  interface HttpAgentFactory {
    poolKey(options: HttpOptions): string;
    createAgent(options: HttpAgentOptions, connector: (options: HttpOptions) => HttpSocket, reusable: (socket: HttpSocket) => boolean): HttpAgent;
  }
}
