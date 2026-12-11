import { expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { ENGINES, isEngine, loadWasm } from "../src/engine-loader";
import { copy } from "../src/playground/showcase-copy";

const valid = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
const substituted = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 0, 2, 1, 120]);
const hash = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

test("the loader and ordinary menu register SpiderMonkey alongside the other engines", () => {
  expect(Object.keys(ENGINES).toSorted()).toEqual(["browser", "jsc", "quickjs", "spidermonkey"]);
  expect(isEngine("spidermonkey")).toBe(true);
  for (const name of ["hermes", "unknown"]) expect(isEngine(name)).toBe(false);
  expect(Object.keys(copy.engineOptions)).toEqual(["browser", "quickjs", "jsc", "spidermonkey"]);
  const source = readFileSync(new URL("../src/playground/app.tsx", import.meta.url), "utf8");
  expect(source).toMatch(/^const ENGINE_OPTIONS = Object\.entries\(copy\.engineOptions\)/m);
});

for (const asset of ["bun-tools.wasm", "bun-pm.wasm"] as const) {
  for (const source of ["download", "cache"] as const) {
    for (const bytes of [valid, substituted]) test(`${asset} integrity rejects ${source} mismatch before compilation (${bytes.length} bytes)`, async () => {
      const expected = "0".repeat(64);
      await withTools(asset, bytes, expected, source, async state => {
        await expect(loadWasm(asset, () => {})).rejects.toThrow(
          `${asset} integrity mismatch: expected ${expected}, received ${hash(bytes)}`,
        );
        expect(state.compile).not.toHaveBeenCalled();
        expect(state.streaming).not.toHaveBeenCalled();
        expect(state.downloads()).toBe(source === "cache" ? 0 : 1);
        expect(state.puts()).toBe(0);
        expect(state.cached()).toBe(false);
      });
    });
  }

  test(`verified ${asset} compiles, runs and enters the cache`, async () => {
    await withTools(asset, valid, hash(valid), "download", async state => {
      const result = await loadWasm(asset, () => {});
      expect(await WebAssembly.instantiate(result.module)).toBeInstanceOf(WebAssembly.Instance);
      expect(state.compile).toHaveBeenCalledTimes(1);
      expect(state.streaming).not.toHaveBeenCalled();
      expect(state.puts()).toBe(1);
      expect(state.cached()).toBe(true);
    });
  });
}

async function withTools(asset: "bun-tools.wasm" | "bun-pm.wasm", bytes: Uint8Array, expected: string, source: "download" | "cache", check: (state: {
  compile: ReturnType<typeof spyOn<typeof WebAssembly, "compile">>;
  streaming: ReturnType<typeof spyOn<typeof WebAssembly, "compileStreaming">>;
  downloads(): number;
  puts(): number;
  cached(): boolean;
}) => Promise<void>): Promise<void> {
  const originals = new Map(["location", "__bunwasmBuilds", "caches", "fetch"].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  const compile = spyOn(WebAssembly, "compile");
  const streaming = spyOn(WebAssembly, "compileStreaming");
  let downloads = 0, puts = 0;
  let cached = source === "cache" ? new Response(new Uint8Array(bytes), { headers: { "x-bunwasm-build": expected } }) : undefined;
  const globals = {
    location: new URL("http://localhost/"),
    __bunwasmBuilds: { [asset]: expected },
    caches: {
      async match() { return cached?.clone(); },
      async open() { return {
        async put(_key: string, response: Response) { puts++; cached = response; },
        async delete() { cached = undefined; return true; },
      }; },
    },
    // A negotiating host: fetch has already decoded the native Content-Encoding.
    async fetch() { downloads++; return new Response(new Uint8Array(bytes), { headers: { "content-type": "application/wasm", "content-encoding": "br" } }); },
  };
  try {
    for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { configurable: true, value });
    await check({ compile, streaming, downloads: () => downloads, puts: () => puts, cached: () => cached !== undefined });
  } finally {
    compile.mockRestore();
    streaming.mockRestore();
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
}
