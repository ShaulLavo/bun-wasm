import { expect, spyOn, test } from "bun:test";
import { createToolsLoader } from "../web/src/engine-loader";

// A custom section names each payload, so a compile elsewhere in the process is never mistaken for
// either, and a compile of the substituted payload, before or without verification, is counted too.
const wasm = marked("bun-tools-fixture");
const substituted = marked("bun-tools-substituted");
const origin = "https://tools-cache.test";
const build = new Bun.CryptoHasher("sha256").update(wasm).digest("hex");

/** An empty module with one custom section named `name`. */
function marked(name: string): Uint8Array<ArrayBuffer> {
  const bytes = Array.from(new TextEncoder().encode(name));
  return Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0, 0, bytes.length + 1, bytes.length].concat(bytes));
}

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
  const compilations = () => compile.mock.calls.filter(([source]) => isFixturePayload(source)).length;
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

/** The verified or the substituted payload: either one compiled is the tools loader's work. */
function isFixturePayload(source: unknown): boolean {
  if (!ArrayBuffer.isView(source) && !(source instanceof ArrayBuffer)) return false;
  const bytes = ArrayBuffer.isView(source) ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength) : new Uint8Array(source);
  return [wasm, substituted].some(payload => bytes.length === payload.length && bytes.every((byte, index) => byte === payload[index]));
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

// A loader that compiled the payload before checking its integrity would compile these substituted
// bytes. The count must see that, or "never compiled" in the integrity test proves nothing.
test("a compile of the substituted payload counts as the tools loader's", () => withTools(async fixture => {
  fixture.valid(false);
  const response = await fetch(`${origin}/bun-tools.wasm`);
  await WebAssembly.compile(new Uint8Array(await response.arrayBuffer()));
  expect(fixture.compilations()).toBe(1);
}));

test("fetches and compiles from other work in the process are not counted as the tools loader's", async () => {
  // Another test file's leftover readiness poll reached this fixture's fetch in CI (run 47467741668).
  // It must reach its own server, unchanged, and not count as a tools download.
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ready from elsewhere") });
  try {
    await withTools(async fixture => {
      const foreign = await fetch(`http://127.0.0.1:${server.port}/readyz`);
      expect(await foreign.text()).toBe("ready from elsewhere");
      expect(fixture.downloads()).toBe(0);
      await WebAssembly.compile(Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0]));
      await fixture.load();
      expect(fixture.downloads()).toBe(1);
      expect(fixture.compilations()).toBe(1);
    });
  } finally {
    await server.stop(true);
  }
});
