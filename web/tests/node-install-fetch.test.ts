import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { checkedDownloadSize } from "../scripts/node-install-net.ts";

const FIXTURE = new URL("./fixtures/node-install-fetch.ts", import.meta.url).pathname;

type HeldResponse = { release(): void };

test("Node installer publishes head and first bytes while EOF is held", async () => {
  await withFixture("progress", ({ release }) => release());
});

test("Node installer splits body packets at 64 KiB and preserves byte count", async () => {
  const body = new Uint8Array(90_000);
  body.fill(97);
  await withFixture("large", ({ release }) => release(), body);
});

test("Node installer drains buffered bytes before reporting a body error", async () => {
  await withFixture("error", ({ error }) => error());
});

test("Node installer survives guest memory growth before a body read", async () => {
  await withFixture("grow", ({ release }) => release(), new TextEncoder().encode("grow"));
});

test("Node installer closes an active request and worker without a reply", async () => {
  await withFixture("close", ({ release }) => release());
});

test("Node installer keeps the cumulative limit arithmetic exact", () => {
  expect(checkedDownloadSize(256 * 1024 * 1024 - 1, 1)).toBe(256 * 1024 * 1024);
  expect(() => checkedDownloadSize(256 * 1024 * 1024, 1)).toThrow("Download exceeds 256 MiB limit");
});

async function withFixture(mode: string, onReady: (response: HeldResponse) => void, body = new TextEncoder().encode("first-body")): Promise<void> {
  let release: (() => void) | undefined;
  let error: (() => void) | undefined;
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const pathname = new URL(request.url).pathname;
      if (pathname.endsWith("/error")) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("abc"));
            error = () => { controller.error(new Error("body failure")); error = undefined; };
          },
        });
        return new Response(stream, { status: 200 });
      }
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(body);
          release = () => { controller.close(); release = undefined; };
        },
      });
      return new Response(stream, { status: 200 });
    },
  });
  const child = spawn("node", ["--experimental-strip-types", FIXTURE, mode, `http://127.0.0.1:${server.port}`], { stdio: ["ignore", "pipe", "pipe"] });
  const lines: string[] = [];
  const output = createInterface({ input: child.stdout });
  const errors: string[] = [];
  child.stderr.on("data", chunk => errors.push(String(chunk)));
  const ready = { release: () => release?.(), error: () => error?.() };
  const exit = once(child, "exit");
  const line = new Promise<void>((resolve, reject) => {
    output.on("line", value => {
      lines.push(value);
      if (value === "first-read:fir") onReady(ready);
      if (value === "head:ok" && mode === "large") onReady(ready);
      if (value === "head:ok" && mode === "grow") onReady(ready);
      if (value === "head:ok" && mode === "error") onReady(ready);
      if (value === "closed") onReady(ready);
    });
    output.on("close", () => resolve());
    child.once("error", reject);
  });
  const timeout = setTimeout(() => {
    ready.release();
    ready.error();
    child.kill("SIGTERM");
  }, 5000);
  try {
    await line;
    const [code, signal] = await exit;
    if (code !== 0) throw new Error(`fixture failed (${code ?? signal}): ${lines.join(" | ")} ${errors.join("")}`);
    expect(lines).toContain("head:ok");
    if (mode === "progress") expect(lines).toContain("first-read:fir");
    if (mode === "progress") expect(lines).toContain("eof");
    if (mode === "large") { expect(lines).toContain("first-packet:65536"); expect(lines).toContain("total:90000"); }
    if (mode === "error") expect(lines).toContain("error-after-buffer");
    if (mode === "grow") expect(lines).toContain("memory-growth");
    if (mode === "close") expect(lines).toContain("closed");
  } finally {
    clearTimeout(timeout);
    ready.release();
    ready.error();
    if (!child.killed) child.kill("SIGTERM");
    await exit.catch(() => undefined);
    output.close();
    server.stop(true);
  }
}
