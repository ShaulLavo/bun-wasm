import { pairedEngineKinds, programProfile, type PairedEngine } from "../../src/engine-kind";
import { expect, test } from "bun:test";
import { loadWasm } from "../src/engine-loader";
import { programMetadata } from "../../src/assets";
import { quickjsPair } from "../../tests/package/quickjs-plan-fixture";
import { linkedFixtureValue } from "../../tests/package/linked-fixture";
import { fetchInputUrl } from "../../tests/helpers/fetch-input.ts";

const digest = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

/** A negotiating host: the `.gz` twin as requested, else the logical URL with a native encoding fetch already decoded. */
function hosted(url: string, bytes: Uint8Array<ArrayBuffer>): Response {
  if (new URL(url, "https://example.test/").pathname.endsWith(".gz")) return new Response(Bun.gzipSync(bytes));
  return new Response(bytes, { headers: { "content-type": "application/wasm", "content-encoding": "br" } });
}

for (const kind of pairedEngineKinds) test(`${kind} downloads its side while the core response is pending`, async () => {
  const profile = programProfile(kind);
  const core = Promise.withResolvers<void>();
  const side = Promise.withResolvers<void>();
  await withPair("download", undefined, async () => {
    const pending = loadWasm(profile.core, () => {});
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Side download waited for the core response")), 1000);
    });
    try { await Promise.race([side.promise, deadline]); }
    finally { clearTimeout(timer); core.resolve(); await pending; }
  }, kind, async name => {
    if (name === profile.core) await core.promise;
    else side.resolve();
  });
});

for (const kind of ["quickjs", "jsc"] as const) {
  const profile = programProfile(kind);
  for (const source of ["download", "cache"] as const) test(`${kind} ${source} rejects changed core and side`, async () => {
    for (const changed of [profile.core, profile.side]) await withPair(source, changed, async () => {
      await expect(loadWasm(profile.core, () => {})).rejects.toThrow(`${changed} integrity mismatch`);
    }, kind);
  });
}

for (const filename of ["bun.wasm", "bun.wasm.gz", "custom.wasm"]) {
  for (const manifest of [undefined, { "bun.wasm": "unrelated-core", "quickjs.wasm": "unrelated-side" }]) {
    test(`custom QuickJS URL ${filename} ignores the unrelated local manifest ${Boolean(manifest)}`, async () => {
      await customPair(filename, manifest);
    });
  }
}

async function customPair(filename: string, manifest: Record<string, string> | undefined, kind: PairedEngine = "quickjs") {
  const { core, side } = quickjsPair(kind);
  const profile = programProfile(kind);
  const originals = new Map(["location", "__bunwasmBuilds", "fetch"].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  const requested: string[] = [];
  try {
    Object.defineProperty(globalThis, "location", { configurable: true, value: new URL("https://app.test/") });
    Object.defineProperty(globalThis, "__bunwasmBuilds", { configurable: true, value: manifest });
    Object.defineProperty(globalThis, "fetch", { configurable: true, value: async (input: Parameters<typeof fetch>[0]) => {
      const url = fetchInputUrl(input);
      requested.push(url);
      return hosted(url, new URL(url).pathname.endsWith(`/${profile.side}`) ? side : core);
    } });
    const result = await loadWasm(`https://cdn.test/build/${filename}`, () => {});
    expect(result.build).toBeNull();
    expect(linkedFixtureValue(programMetadata(result.module).linkPlan)).toBe(42);
    expect(requested).toEqual([`https://cdn.test/build/${filename}`, `https://cdn.test/build/${profile.side}`]);
  } finally {
    restoreGlobals(originals);
  }
}

test("downloaded and cached pairs preserve executable plans without retaining inputs", async () => {
  await withPair("download", undefined, async ({ core, side, downloads }) => {
    const first = await loadWasm("bun.wasm", () => {});
    expect(first.size).toBe(core.length + side.length);
    const plan = programMetadata(first.module).linkPlan;
    expect(linkedFixtureValue(plan)).toBe(42);
    expect(downloads()).toBe(2);
    const cached = await loadWasm("bun.wasm", () => {});
    expect(linkedFixtureValue(programMetadata(cached.module).linkPlan)).toBe(42);
    expect(downloads()).toBe(2);
  });
});

async function withPair(source: "download" | "cache", changed: string | undefined, check: (state: ReturnType<typeof quickjsPair> & { downloads(): number }) => Promise<void>, kind: PairedEngine = "quickjs", beforeResponse?: (name: string) => Promise<void>) {
  const { core, side } = quickjsPair(kind);
  const profile = programProfile(kind);
  const files = new Map<string, Uint8Array<ArrayBuffer>>([[profile.core, core], [profile.side, side]]);
  const originals = new Map(["location", "__bunwasmBuilds", "caches", "fetch"].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  const cache = new Map<string, Response>();
  let downloads = 0;
  const bytesFor = (name: string) => {
    const bytes = files.get(name);
    if (!bytes) throw new Error(`unexpected artifact ${name}`);
    return name === changed ? Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0]) : bytes;
  };
  if (source === "cache") for (const [name, bytes] of files) cache.set(`https://example.test/${name}`, new Response(bytesFor(name), { headers: { "x-bunwasm-build": digest(bytes) } }));
  const globals = {
    location: new URL("https://example.test/"), __bunwasmBuilds: Object.fromEntries(Array.from(files, ([name, bytes]) => [name, digest(bytes)])),
    caches: {
      async match(key: string) { return cache.get(key)?.clone(); },
      async open() { return { async put(key: string, response: Response) { cache.set(key, response); }, async delete(key: string) { return cache.delete(key); } }; },
    },
    async fetch(url: string) {
      downloads++;
      const name = new URL(url, "https://example.test/").pathname.slice(1).replace(/\.gz$/, "");
      await beforeResponse?.(name);
      return hosted(url, bytesFor(name));
    },
  };
  try {
    for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { configurable: true, value });
    await check({ core, side, downloads: () => downloads });
  } finally {
    restoreGlobals(originals);
  }
}

test("default gzipped QuickJS URL still requires the build fingerprints", async () => {
  await withPair("download", "quickjs.wasm", async () => {
    await expect(loadWasm("bun.wasm.gz", () => {})).rejects.toThrow("quickjs.wasm integrity mismatch");
  });
});

function restoreGlobals(originals: Map<string, PropertyDescriptor | undefined>): void {
  for (const [name, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
}

for (const filename of ["bun-jsc.wasm", "bun-jsc.wasm.gz", "bun.wasm", "renamed.wasm"]) test(`custom JSC declaration selects its side at ${filename}`, async () => {
  await customPair(filename, { "bun.wasm": "unrelated", "bun-jsc.wasm": "unrelated", "jsc-engine.wasm": "unrelated" }, "jsc");
});

test("cached generic custom URL still prepares the declared JSC side", async () => {
  const { core, side } = quickjsPair("jsc");
  const url = "https://cdn.test/renamed.wasm";
  const originals = new Map(["location", "__bunwasmBuilds", "caches", "fetch"].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  const requested: string[] = [];
  try {
    Object.defineProperty(globalThis, "location", { configurable: true, value: new URL("https://app.test/") });
    Object.defineProperty(globalThis, "__bunwasmBuilds", { configurable: true, value: { [url]: digest(core) } });
    Object.defineProperty(globalThis, "caches", { configurable: true, value: { async match(key: string) {
      return key === url ? new Response(core, { headers: { "x-bunwasm-build": digest(core) } }) : undefined;
    } } });
    Object.defineProperty(globalThis, "fetch", { configurable: true, value: async (input: string) => {
      requested.push(input); return hosted(input, side);
    } });
    const loaded = await loadWasm(url, () => {});
    expect(linkedFixtureValue(programMetadata(loaded.module).linkPlan)).toBe(42);
    expect(loaded.size).toBe(core.length + side.length);
    expect(requested).toEqual(["https://cdn.test/jsc-engine.wasm"]);
  } finally { restoreGlobals(originals); }
});
