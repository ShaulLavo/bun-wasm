import { expect, spyOn, test } from "bun:test";
import { createToolsLoader } from "../web/src/engine-loader";

// A custom section names these bytes, so a compile elsewhere in the process is never mistaken for them.
const wasm = Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0, 0, 18, 17].concat(Array.from(new TextEncoder().encode("bun-tools-fixture"))));
const origin = "https://tools-cache.test";
const build = new Bun.CryptoHasher("sha256").update(wasm).digest("hex");
const substituted = Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0, 0, 2, 1, 120]);

async function withTools(check: (fixture: {
  load: ReturnType<typeof createToolsLoader>;
  downloads(): number;
  compilations(): number;
  writes(): number;
  stored(): Promise<void>;
  persist(error?: Error): void;
  valid(value: boolean): void;
}) => Promise<void>) {
  const names = ["location", "caches", "fetch", "__bunwasmBuilds"];
  const previous = names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  const persistence = Promise.withResolvers<Error | undefined>();
  const stored = Promise.withResolvers<void>();
  const compile = spyOn(WebAssembly, "compile");
  // Test files share one process, and other files' background work can call the global fetch or
  // compile while this fixture has them replaced: only the tools bytes and the tools origin count.
  const compilations = () => compile.mock.calls.filter(([source]) => isTools(source)).length;
  const realFetch = globalThis.fetch;
  const pending = new Set<Promise<WebAssembly.Module>>();
  const load = createToolsLoader();
  const trackedLoad = () => {
    const result = load();
    pending.add(result);
    void result.then(() => pending.delete(result), () => pending.delete(result));
    return result;
  };
  let downloads = 0;
  let writes = 0;
  let valid = true;
  let cached: Response | undefined;
  const cache = {
    async put(_url: string, response: Response) {
      writes++;
      const error = await persistence.promise;
      if (error) throw error;
      cached = response;
      stored.resolve();
    },
  };
  const values = {
    location: new URL(`${origin}/`),
    caches: { match: async () => cached?.clone(), open: async () => cache },
    // A negotiating host: fetch has already decoded the native Content-Encoding. The invalid payload
    // is still a WebAssembly module, just not the expected build.
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!requestUrl(input).startsWith(`${origin}/`)) return realFetch(input, init);
      downloads++;
      return new Response(valid ? wasm : substituted, { headers: { "content-type": "application/wasm", "content-encoding": "br" } });
    },
    __bunwasmBuilds: { "bun-tools.wasm": build },
  };
  for (const [name, value] of Object.entries(values)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  try {
    await check({ load: trackedLoad, downloads: () => downloads, compilations,
      writes: () => writes, stored: () => stored.promise, persist: persistence.resolve, valid: value => { valid = value; } });
  } finally {
    persistence.resolve();
    await Promise.allSettled(pending);
    compile.mockRestore();
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
}

function requestUrl(input: RequestInfo | URL): string {
  if (input instanceof Request) return input.url;
  return String(input);
}

function isTools(source: unknown): boolean {
  if (!ArrayBuffer.isView(source) && !(source instanceof ArrayBuffer)) return false;
  const bytes = ArrayBuffer.isView(source) ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength) : new Uint8Array(source);
  return bytes.length === wasm.length && bytes.every((byte, index) => byte === wasm[index]);
}

test("concurrent and later tools commands reuse one module before persistence finishes", () => withTools(async fixture => {
  const first = fixture.load();
  expect(fixture.load()).toBe(first);
  const module = await first;
  expect(await fixture.load()).toBe(module);
  expect(fixture.downloads()).toBe(1);
  expect(fixture.compilations()).toBe(1);
  expect(fixture.writes()).toBe(1);
  fixture.persist();
  await fixture.stored();
  expect(await fixture.load()).toBe(module);
  expect(fixture.compilations()).toBe(1);
}));

test("integrity rejection is shared, never compiled or stored, and a later command can load verified tools", () => withTools(async fixture => {
  fixture.valid(false);
  const rejected = fixture.load();
  expect(fixture.load()).toBe(rejected);
  await expect(rejected).rejects.toThrow("bun-tools.wasm integrity mismatch");
  expect(fixture.compilations()).toBe(0);
  expect(fixture.writes()).toBe(0);
  fixture.valid(true);
  const module = await fixture.load();
  expect(await fixture.load()).toBe(module);
  expect(fixture.downloads()).toBe(2);
  expect(fixture.compilations()).toBe(1);
}));

test("optional persistence failure cannot discard a prepared tools module", () => withTools(async fixture => {
  fixture.persist(new Error("storage unavailable"));
  const module = await fixture.load();
  expect(await fixture.load()).toBe(module);
  expect(fixture.downloads()).toBe(1);
  expect(fixture.compilations()).toBe(1);
}));

test("a new tools consumer compiles persisted verified bytes without another download", () => withTools(async fixture => {
  const first = await fixture.load();
  fixture.persist();
  await fixture.stored();
  const reload = createToolsLoader();
  const second = await reload();
  expect(second).not.toBe(first);
  expect(await reload()).toBe(second);
  expect(fixture.downloads()).toBe(1);
  expect(fixture.compilations()).toBe(2);
}));

test("fetches and compiles from other work in the process are not counted as the tools loader's", () => withTools(async fixture => {
  // Another test file's leftover readiness poll reached this fixture's fetch in CI (run 47467741668).
  const foreign = await fetch("http://127.0.0.1:9/readyz").then(() => "answered", () => "refused");
  expect(foreign).toBe("refused");
  await WebAssembly.compile(Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0]));
  await fixture.load();
  expect(fixture.downloads()).toBe(1);
  expect(fixture.compilations()).toBe(1);
}));
