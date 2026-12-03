import { existsSync, readFileSync } from "node:fs";
import * as hostStreams from "node:stream/web";
import { createContext, runInContext } from "node:vm";
import { netAddressSource } from "../net-address-source";
import { nativeTextDecoderCodec } from "./native-text-decoder";

// The real bootstrap.js in a VM realm, loading the real polyfill factories through a
// test native binding. Lookup capabilities and the provider are configurable.

export type Address = { address: string; family: 4 | 6 };

export const completeCaps = { poll: true, lookup_start: true, lookup_head: true, error: true, close: true };

export function bootstrapFixture(caps: Record<string, boolean> = completeCaps, provider?: (hostname: string, family: number, hints: number) => Promise<Address[]>) {
  const realm = createContext({ ...hostStreams });
  const loaded: string[] = [];
  const closed: number[] = [];
  const started: [string, number, number][] = [];
  let head: string | number = -2;
  const native = {
    engine: "host",
    platformInfo: { version: "1.4.4", revision: "startup-test", arch: "wasm32" },
    hostCaps: caps,
    hostLookup: provider,
    hostLookupStart(hostname: string, family: number, hints: number) {
      started.push([hostname, family, hints]);
      return 17;
    },
    hostLookupHead: () => head,
    hostError: () => JSON.stringify({ name: "Error", message: "getaddrinfo ENOTFOUND localhost", code: "ENOTFOUND", syscall: "getaddrinfo", hostname: "localhost" }),
    hostClose(handle: number) { closed.push(handle); return 0; },
    hostSignal: () => 0,
    mainPath: () => "/startup.ts",
    env: () => ({}),
    argv: () => ["bun", "/startup.ts"],
    execArgv: () => [], processIdentity: () => [44, 7],
    execPath: () => "/bun",
    isatty: () => false,
    now: () => 0,
    timeOrigin: () => 0,
    utf8Encode: (text: string) => new TextEncoder().encode(text),
    utf8Decode: (bytes: Uint8Array, fatal: boolean) => new TextDecoder("utf-8", { fatal, ignoreBOM: true }).decode(bytes),
    getAsyncContext: () => undefined,
    setAsyncContext() {},
    tlsDispose() {},
    closeAllDirs() {},
    streams: nativeTextDecoderCodec().streams,
    loadPolyfill(name: string): unknown {
      loaded.push(name);
      const typed = new URL(`../../crates/bunwasm-runtime/src/js/${name}.ts`, import.meta.url);
      const path = existsSync(typed) ? typed : new URL(`../../crates/bunwasm-runtime/src/js/${name}.js`, import.meta.url);
      if (name === "net_address") return runInContext(netAddressSource(), realm, { filename: path.pathname });
      const text = readFileSync(path, "utf8");
      const code = path.pathname.endsWith(".ts") ? new Bun.Transpiler({ loader: "ts" }).transformSync(`globalThis.__factory = ${text}`) : text;
      return runInContext(code, realm, { filename: path.pathname });
    },
  };
  realm.native = native;
  const bootstrap = readFileSync(new URL("../../crates/bunwasm-runtime/src/js/bootstrap.js", import.meta.url), "utf8");
  runInContext(`globalThis.runtime = ${bootstrap}(native)`, realm, { filename: "bootstrap.js" });
  return {
    evaluate(code: string): unknown { return runInContext(code, realm); },
    loaded, closed, started, native,
    setHead(value: string | number) { head = value; },
  };
}
