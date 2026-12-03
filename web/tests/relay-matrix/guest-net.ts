// Guest workload: HTTP/1.1 and raw TCP over bun-wasm's guest sockets (node:tls, node:net) through
// the relay. bun-wasm's node:http(s) client uses host Fetch, so this file speaks HTTP itself.
// Each row is one JSON line on stdout. The driver asserts them; this file only observes.
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import net from "node:net";
import tls from "node:tls";

const HOST = "fixture.internal.test";
const ca = readFileSync("/home/user/ca.pem", "utf8");
const seedBase = Number(process.env.MATRIX_SEED) >>> 0;
const deniedHost = process.env.MATRIX_DENIED_HOST ?? "";
const out = (row: Record<string, unknown>) => process.stdout.write(`${JSON.stringify(row)}\n`);
// Unclipped: the driver redacts whole values before anything is clipped or written.
const failure = (error: unknown) => ({ name: Reflect.get(Object(error), "name") ?? null, code: Reflect.get(Object(error), "code") ?? null, message: String(Reflect.get(Object(error), "message") ?? error) });
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
let seedIndex = 0;
const nextSeed = () => (seedBase + ++seedIndex) >>> 0;

interface Response {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly length: number;
  readonly sha256: string;
  readonly body: Buffer;
}

/** Parses one Content-Length response from a socket. Keeps the body only when asked, hashes it always. */
class ResponseReader {
  private head = Buffer.alloc(0);
  private status = 0;
  private headers: Record<string, string> = {};
  private expected = -1;
  private received = 0;
  private readonly hash = createHash("sha256");
  private readonly kept: Buffer[] = [];
  constructor(private readonly keep: boolean) {}
  /** Returns the response once complete. */
  accept(chunk: Buffer): Response | undefined {
    if (this.expected < 0) chunk = this.parseHead(chunk);
    if (this.expected < 0) return undefined;
    const body = chunk.subarray(0, this.expected - this.received);
    this.received += body.byteLength;
    this.hash.update(body);
    if (this.keep) this.kept.push(body);
    if (this.received < this.expected) return undefined;
    return { status: this.status, headers: this.headers, length: this.received, sha256: this.hash.digest("hex"), body: Buffer.concat(this.kept) };
  }
  private parseHead(chunk: Buffer): Buffer {
    this.head = Buffer.concat([this.head, chunk]);
    const end = this.head.indexOf("\r\n\r\n");
    if (end < 0) return Buffer.alloc(0);
    const [first = "", ...lines] = this.head.subarray(0, end).toString("latin1").split("\r\n");
    this.status = Number(first.split(" ")[1]);
    this.headers = Object.fromEntries(lines.map(line => [line.slice(0, line.indexOf(":")).trim().toLowerCase(), line.slice(line.indexOf(":") + 1).trim()]));
    this.expected = Number(this.headers["content-length"] ?? 0);
    return this.head.subarray(end + 4);
  }
}

interface RequestOptions {
  readonly method?: string;
  readonly body?: Uint8Array;
  readonly keep?: boolean;
}

function request(url: string, options: RequestOptions = {}): Promise<Response> {
  const target = new URL(url);
  const secure = target.protocol === "https:";
  const port = Number(target.port || (secure ? 443 : 80));
  return new Promise((resolve, reject) => {
    const reader = new ResponseReader(options.keep ?? false);
    const send = () => {
      const lines = [`${options.method ?? "GET"} ${target.pathname}${target.search} HTTP/1.1`, `Host: ${target.host}`, "Connection: close"];
      if (options.body) lines.push("Content-Type: application/octet-stream", `Content-Length: ${options.body.byteLength}`);
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (options.body) socket.write(options.body);
    };
    const socket = secure ? tls.connect({ host: target.hostname, port, ca, servername: target.hostname }, send) : net.connect({ host: target.hostname, port }, send);
    socket.on("data", (chunk: Buffer) => {
      const response = reader.accept(chunk);
      if (!response) return;
      socket.destroy();
      resolve(response);
    });
    socket.on("error", reject);
    socket.on("close", () => reject(Object.assign(new Error("closed before a complete response"), { code: "MATRIX_SHORT_RESPONSE" })));
  });
}

function bounded<T>(label: string, ms: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error(`${label} exceeded ${ms} ms`), { code: "MATRIX_HANG" })), ms); });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

async function row(name: string, ms: number, work: () => Promise<Record<string, unknown>>): Promise<void> {
  const started = performance.now();
  try {
    out({ row: name, ...(await bounded(name, ms, work())), ms: Math.round(performance.now() - started) });
  } catch (error) {
    out({ row: name, error: failure(error), ms: Math.round(performance.now() - started) });
  }
}

async function download(url: string, size: number): Promise<Record<string, unknown>> {
  const seed = nextSeed();
  const response = await request(`${url}/bytes/${size}?seed=${seed}`);
  return { status: response.status, seed, length: response.length, sha256: response.sha256 };
}

function expectFailure(url: string): () => Promise<Record<string, unknown>> {
  return async () => {
    const response = await request(url);
    return { unexpectedStatus: response.status };
  };
}

function idleTimeout(): Promise<Record<string, unknown>> {
  return new Promise(resolve => {
    const started = performance.now();
    let connected = false, bytes = 0;
    const socket = net.connect({ host: HOST, port: 13 }, () => { connected = true; });
    socket.on("data", (chunk: Buffer) => { bytes += chunk.byteLength; });
    socket.setTimeout(3000, () => {
      const elapsed = Math.round(performance.now() - started);
      socket.destroy();
      resolve({ connected, timedOut: true, bytes, elapsedMs: elapsed });
    });
    socket.on("error", error => resolve({ connected, timedOut: false, error: failure(error) }));
  });
}

/** Starts a 50 MB download, records its seed and status, and destroys the socket after 1 MB. */
function cancelled(): Promise<Record<string, unknown>> {
  return new Promise(resolve => {
    const seed = nextSeed();
    let received = 0, head = "", error: unknown;
    const socket = tls.connect({ host: HOST, port: 443, ca, servername: HOST }, () => {
      socket.write(`GET /bytes/50000000?seed=${seed} HTTP/1.1\r\nHost: ${HOST}\r\nConnection: close\r\n\r\n`);
    });
    socket.on("data", (chunk: Buffer) => {
      if (head.length < 64) head += chunk.toString("latin1", 0, 64 - head.length);
      received += chunk.byteLength;
      if (received > 1_000_000) socket.destroy();
    });
    socket.on("error", failed => { error = failed; });
    socket.on("close", () => {
      const status = /^HTTP\/1\.1 (\d{3}) /.exec(head)?.[1];
      resolve({ seed, status: status ? Number(status) : null, received, error: error ? failure(error) : null });
    });
  });
}

function sinkUpload(): Promise<Record<string, unknown>> {
  return new Promise(resolve => {
    // Offset-sensitive words under a random salt, so every trial has its own digest.
    const words = new Uint32Array(2 << 20);
    const salt = randomBytes(4).readUInt32LE(0);
    for (let index = 0; index < words.length; index++) words[index] = (Math.imul(index, 0x9e3779b1) ^ salt) >>> 0;
    const body = new Uint8Array(words.buffer);
    const digest = sha256(body);
    let error: unknown, ended = false;
    const socket = net.connect({ host: HOST, port: 9 }, () => socket.end(body));
    socket.on("end", () => { ended = true; });
    socket.on("error", failed => { error = failed; });
    socket.on("close", () => resolve({ bytes: body.byteLength, sha256: digest, peerEnded: ended, error: error ? failure(error) : null }));
  });
}

process.on("uncaughtException", error => out({ row: "uncaught", error: failure(error) }));
const https = `https://${HOST}`;
await row("http-1MB", 60_000, () => download(`http://${HOST}`, 1_000_000));
await row("https-5MB", 60_000, () => download(https, 5_000_000));
await row("https-redirect", 60_000, async () => {
  const seed = nextSeed();
  const first = await request(`${https}/redirect?seed=${seed}`);
  const second = await request(first.headers.location ?? "");
  return { first: first.status, location: first.headers.location ?? null, status: second.status, seed, length: second.length, sha256: second.sha256 };
});
await row("https-upload-3MiB", 60_000, async () => {
  const body = randomBytes(3 << 20);
  const response = await request(`${https}/upload`, { method: "POST", body, keep: true });
  return { status: response.status, sent: { length: body.byteLength, sha256: sha256(body) }, echoed: JSON.parse(response.body.toString("utf8")) };
});
await row("https-cert-mismatch", 30_000, expectFailure(`${https}:8443/`));
await row("https-refused", 30_000, expectFailure(`${https}:81/`));
await row("https-dns-failure", 30_000, expectFailure("https://nonexistent.invalid/"));
await row("https-denied", 30_000, expectFailure(`https://${deniedHost}/`));
await row("idle-timeout", 30_000, idleTimeout);
await row("cancel-then-download", 90_000, async () => {
  const cancel = await cancelled();
  return { cancel, after: await download(https, 1_000_000) };
});
await row("https-64MiB", 180_000, () => download(https, 64 << 20));
await row("https-8-concurrent", 90_000, async () => ({ downloads: await Promise.all(Array.from({ length: 8 }, () => download(https, 1_000_000))) }));
for (let trial = 1; trial <= 5; trial++) await row(`upload-8MiB-end-${trial}`, 60_000, sinkUpload);
out({ row: "done" });
