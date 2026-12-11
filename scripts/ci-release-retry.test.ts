import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { releaseCacheKey, releaseDownload } from "./ci-release-download";

// Tests here start real processes or browsers. The limit only catches a hang.
setDefaultTimeout(120_000);

const url = "https://github.com/owner/project/releases/download/v1/input.tgz";
const api = "https://api.github.com/repos/owner/project/releases/tags/v1";
const asset = "https://api.github.com/repos/owner/project/releases/assets/42";
const metadata = () => Response.json({ assets: [{ name: "input.tgz", url: asset }] });

test.each([process.execPath, "node"])("%s retries a stalled body with a fresh deadline and publishes only complete bytes", async host => {
  const directory = await mkdtemp(join(tmpdir(), "bun-wasm-release-retry-"));
  let attempts = 0;
  let cancellations = 0;
  const server = Bun.serve({
    port: 0,
    fetch() {
      attempts++;
      if (attempts === 3) return new Response("complete archive");
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode("partial")); },
        cancel() { cancellations++; },
      }));
    },
  });
  try {
    const module = new URL("./ci-release-download.ts", import.meta.url).href;
    // The attempt deadline must also cover the successful third attempt end to end (metadata,
    // asset headers and body) in a cold process on a loaded runner. 150 ms did not on CI.
    const script = `const { releaseDownload } = await import(${JSON.stringify(module)});
      const response = await releaseDownload(${JSON.stringify(url)}, {
        token: "fixture-token", cache: ${JSON.stringify(directory)}, attemptTimeoutMs: 1500, timeoutMs: 20_000,
        sleep: async () => {}, fetch: async (url, init) => url === ${JSON.stringify(api)}
          ? Response.json({ assets: [{ name: "input.tgz", url: ${JSON.stringify(asset)} }] })
          : fetch(${JSON.stringify(server.url.href)}, init),
      });
      console.log(await response.text());`;
    const child = Bun.spawn([host, "--input-type=module", "--eval", script], {
      signal: AbortSignal.timeout(30_000), stdout: "pipe", stderr: "pipe",
    });
    const [exit, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(exit, stderr).toBe(0);
    expect(stdout).toBe("complete archive\n");
    expect(attempts).toBe(3);
    expect(cancellations).toBe(2);
    expect(await readdir(directory)).toEqual([releaseCacheKey(url)]);
    expect(await readFile(join(directory, releaseCacheKey(url)), "utf8")).toBe("complete archive");
  } finally { await server.stop(true); await rm(directory, { recursive: true, force: true }); }
});

test("three timed-out headers fail and remove staging instead of caching partial bytes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bun-wasm-release-timeout-"));
  let calls = 0;
  const download = (_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    calls++;
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
  });
  try {
    await expect(releaseDownload(url, { token: "fixture-token", cache: directory, fetch: download,
      attemptTimeoutMs: 20, sleep: async () => {},
    })).rejects.toThrow("request failed");
    expect(calls).toBe(3);
    expect(await readdir(directory)).toEqual([]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test.serial.each(["caller", "overall"])("%s cancellation stops the current attempt without retrying", async kind => {
  // Each abort fires only once the first request is in flight, so staging time can't move it.
  // Serial: the AbortSignal.timeout stub spans an await and must not reach concurrent tests.
  const controller = new AbortController();
  const overall = new AbortController();
  const timeout = AbortSignal.timeout;
  if (kind === "overall") AbortSignal.timeout = () => overall.signal;
  let calls = 0;
  const download = (_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    calls++;
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    if (kind === "caller") controller.abort();
    else overall.abort(new DOMException("The operation timed out.", "TimeoutError"));
  });
  try {
    await expect(releaseDownload(url, { token: "fixture-token", cache: undefined, fetch: download,
      signal: controller.signal,
    })).rejects.toThrow("request failed");
    expect(calls).toBe(1);
  } finally { AbortSignal.timeout = timeout; }
});

test("metadata body failures retry, but invalid metadata fails immediately", async () => {
  let calls = 0;
  const download = async (input: string) => {
    if (input !== api) return new Response("complete archive");
    calls++;
    if (calls > 1) return metadata();
    return new Response(new ReadableStream({ start(controller) { controller.error(new TypeError("connection closed")); } }));
  };
  const response = await releaseDownload(url, { token: "fixture-token", cache: undefined, fetch: download, sleep: async () => {} });
  expect(await response.text()).toBe("complete archive");
  expect(calls).toBe(2);
  calls = 0;
  await expect(releaseDownload(url, { token: "fixture-token", cache: undefined,
    fetch: async () => { calls++; return Response.json({ assets: [] }); },
  })).rejects.toThrow("Missing GitHub release asset");
  expect(calls).toBe(1);
});

test.each([process.execPath, "node"])("%s removes uncached staging on consumption and cancellation", async host => {
  const directory = await mkdtemp(join(tmpdir(), "bun-wasm-release-cleanup-"));
  try {
    const module = new URL("./ci-release-download.ts", import.meta.url).href;
    const script = `const { releaseDownload } = await import(${JSON.stringify(module)});
      const { readdir } = await import("node:fs/promises");
      const options = { token: "", cache: undefined, fetch: async () => new Response("archive") };
      await (await releaseDownload(${JSON.stringify(url)}, options)).text();
      await (await releaseDownload(${JSON.stringify(url)}, options)).body.cancel();
      console.log(JSON.stringify(await readdir(${JSON.stringify(directory)})));`;
    const child = Bun.spawn([host, "--input-type=module", "--eval", script], {
      env: { ...process.env, TMPDIR: directory, GITHUB_ACTIONS: "false" },
      signal: AbortSignal.timeout(30_000), stdout: "pipe", stderr: "pipe",
    });
    const [exit, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(exit, stderr).toBe(0);
    expect(stdout).toBe("[]\n");
  } finally { await rm(directory, { recursive: true, force: true }); }
});
