import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

interface FakeSocket {
  encrypted?: boolean;
  secureConnecting?: boolean;
  destroyed: boolean;
  closed?: boolean;
  readable: boolean;
  writable: boolean;
  destroyedBy?: Error;
  destroy(error?: Error): void;
  on(): void;
  removeListener(): void;
  ref(): void;
  unref(): void;
  setTimeout(): void;
  setKeepAlive(): void;
}

type Factory = (internal: object) => Record<string, (...args: never[]) => unknown>;

function load(name: "tls_http" | "tls_agent", internal: object): Record<string, (...args: never[]) => unknown> {
  const source = readFileSync(new URL(`../crates/bunwasm-runtime/src/js/${name}.ts`, import.meta.url), "utf8");
  const code = new Bun.Transpiler({ loader: "ts" }).transformSync(`globalThis.factory = ${source}`);
  const context: { factory?: Factory } = { TextEncoder, Uint8Array, ArrayBuffer, Map, WeakMap };
  runInNewContext(code, context);
  if (!context.factory) throw new Error(`Missing ${name} factory`);
  return context.factory(internal);
}

function socket(overrides: Partial<FakeSocket> = {}): FakeSocket {
  return {
    encrypted: true,
    secureConnecting: false,
    destroyed: false,
    readable: true,
    writable: true,
    destroy(error?: Error) { this.destroyed = true; this.destroyedBy = error; },
    on() {},
    removeListener() {},
    ref() {},
    unref() {},
    setTimeout() {},
    setKeepAlive() {},
    ...overrides,
  };
}

function poolSource(queue: FakeSocket[]) {
  return class {
    readonly sockets: Record<string, FakeSocket[]> = Object.create(null);
    readonly freeSockets: Record<string, FakeSocket[]> = Object.create(null);
    get size() { return queue.length; }
    take() { return queue.shift(); }
    track() {}
    complete() {}
    release() {}
    forget(value: FakeSocket) { value.destroy(); }
    destroy() { for (const value of queue.splice(0)) value.destroy(); }
  };
}

test("HTTPS adapter normalizes verification, port and HTTP/1.1 ALPN", () => {
  const calls: Record<string, unknown>[] = [];
  const tlsSocket = socket();
  const internal = {
    builtin() { return { connect(options: Record<string, unknown>) { calls.push(options); return tlsSocket; } }; },
  };
  const adapter = load("tls_http", internal);
  const normalized = Reflect.get(adapter, "normalize")({ hostname: "example.test" });
  expect(normalized).toMatchObject({ protocol: "https:", host: "example.test", hostname: "example.test", port: 443, rejectUnauthorized: true, ALPNProtocols: ["http/1.1"] });
  const connected = Reflect.get(adapter, "createConnection")({ hostname: "example.test", ca: "private-ca" });
  expect(connected).toBe(tlsSocket);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ host: "example.test", port: 443, rejectUnauthorized: true, ALPNProtocols: ["http/1.1"], ca: "private-ca" });
});

test("HTTPS adapter rejects non-HTTP/1.1 ALPN and non-TCP socket paths before TLS", () => {
  let connections = 0;
  const internal = { builtin() { return { connect() { connections++; return socket(); } }; } };
  const adapter = load("tls_http", internal);
  expect(() => Reflect.get(adapter, "createConnection")({ hostname: "example.test", ALPNProtocols: ["h2"] })).toThrow(expect.objectContaining({ code: "ERR_TLS_ALPN_INVALID" }));
  expect(() => Reflect.get(adapter, "createConnection")({ socketPath: "/tmp/socket" })).toThrow(expect.objectContaining({ code: "ERR_TLS_NOT_SUPPORTED" }));
  expect(connections).toBe(0);
  const raw = socket({ encrypted: false });
  expect(() => Reflect.get(adapter, "assertSecureSocket")(raw)).toThrow(expect.objectContaining({ code: "ERR_TLS_NOT_SUPPORTED" }));
});

test("HTTPS connector never invokes host fetch and rejects a non-encrypted factory result", () => {
  const source = readFileSync(new URL("../crates/bunwasm-runtime/src/js/tls_http.ts", import.meta.url), "utf8");
  expect(source).not.toContain("hostFetch");
  expect(source).not.toContain("fetch(");
  const internal = { builtin() { return { connect() { return socket({ encrypted: false }); } }; } };
  const adapter = load("tls_http", internal);
  expect(() => Reflect.get(adapter, "createConnection")({ hostname: "example.test" })).toThrow(expect.objectContaining({ code: "ERR_TLS_NOT_SUPPORTED" }));
});

test("HTTPS Agent keys partition TLS policy and preserves secure socket reuse", () => {
  const first = socket({ encrypted: false });
  const second = socket();
  const Pool = poolSource([first, second]);
  const internal = {
    builtin() { throw new Error("unused"); },
    require(name: string) {
      if (name === "events") return EventEmitter;
      if (name === "http_agent") return { SocketPool: Pool };
      throw new Error(`unexpected module ${name}`);
    },
  };
  const agent = load("tls_agent", internal);
  const createAgent = Reflect.get(agent, "createAgent");
  const connector = () => second;
  const value = createAgent({ keepAlive: true }, connector, (candidate: FakeSocket) => candidate.encrypted === true && candidate.secureConnecting === false && !candidate.destroyed && candidate.readable && candidate.writable);
  const same = Reflect.get(value, "getName")({ hostname: "example.test", port: 443, ca: "ca" });
  const sameAgain = Reflect.get(value, "getName")({ hostname: "example.test", port: 443, ca: "ca" });
  const explicitAlpn = Reflect.get(value, "getName")({ hostname: "example.test", port: 443, ca: "ca", ALPNProtocols: ["http/1.1"] });
  const otherCa = Reflect.get(value, "getName")({ hostname: "example.test", port: 443, ca: "other" });
  const otherName = Reflect.get(value, "getName")({ hostname: "other.test", port: 443, ca: "ca" });
  const otherIdentity = Reflect.get(value, "getName")({ hostname: "example.test", port: 443, ca: "ca", cert: "cert", key: "key" });
  const optional = Reflect.get(value, "getName")({ hostname: "example.test", port: 443, ca: "ca", rejectUnauthorized: false });
  const otherVersion = Reflect.get(value, "getName")({ hostname: "example.test", port: 443, ca: "ca", minVersion: "TLSv1.3" });
  const checkServerIdentity = () => undefined;
  const otherCallback = Reflect.get(value, "getName")({ hostname: "example.test", port: 443, ca: "ca", checkServerIdentity });
  expect(same).toBe(sameAgain);
  expect(explicitAlpn).toBe(same);
  expect(otherCa).not.toBe(same);
  expect(otherName).not.toBe(same);
  expect(otherIdentity).not.toBe(same);
  expect(optional).not.toBe(same);
  expect(otherVersion).not.toBe(same);
  expect(otherCallback).not.toBe(same);
  const reused = Reflect.get(value, "_pool").take(same);
  expect(reused).toBe(second);
  expect(first.destroyed).toBe(true);
});
