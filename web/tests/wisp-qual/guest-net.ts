// Guest workload: node:https / node:tls / node:net over guest sockets (not host fetch).
import tls from "node:tls";
import net from "node:net";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
const ca = readFileSync("/home/user/ca.pem", "utf8");
const out = (row: object) => process.stdout.write(JSON.stringify(row) + "\n");
const err = (e: any) => ({ name: e?.name, code: e?.code, message: String(e?.message).slice(0, 160) });
const pattern = (n: number) => { const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = (i * 31 + 7) & 0xff; return b; };
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
// HTTP/1.1 over node:tls/node:net. bun-wasm's node:http(s) client uses host Fetch, so it never reaches guest sockets.
function get(url: string, opts: { timeout?: number; method?: string; headers?: Record<string, string | number> } = {}, body?: Uint8Array): Promise<{ status?: number; headers: Record<string, string>; bytes: Buffer; ms: number }> {
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    const u = new URL(url);
    const secure = u.protocol === "https:";
    const port = Number(u.port || (secure ? 443 : 80));
    const onConnect = () => {
      const lines = [`${opts.method ?? (body ? "POST" : "GET")} ${u.pathname}${u.search} HTTP/1.1`, `Host: ${u.host}`, "Connection: close"];
      for (const [k, v] of Object.entries(opts.headers ?? {})) lines.push(`${k}: ${v}`);
      if (body) lines.push(`Content-Length: ${body.length}`);
      s.write(lines.join("\r\n") + "\r\n\r\n");
      if (body) s.write(body);
    };
    const s = secure ? tls.connect({ host: u.hostname, port, ca, servername: u.hostname }, onConnect) : net.connect({ host: u.hostname, port }, onConnect);
    let buf = Buffer.alloc(0); let head: { status: number; headers: Record<string, string>; length: number; at: number } | undefined;
    const finish = () => { const bytes = buf.subarray(head!.at, head!.at + head!.length); s.destroy(); resolve({ status: head!.status, headers: head!.headers, bytes, ms: Math.round(performance.now() - t0) }); };
    s.on("data", (c: Buffer) => {
      buf = Buffer.concat([buf, c]);
      if (!head) {
        const at = buf.indexOf("\r\n\r\n"); if (at < 0) return;
        const [first, ...rest] = buf.subarray(0, at).toString("latin1").split("\r\n");
        const headers = Object.fromEntries(rest.map((l) => [l.slice(0, l.indexOf(":")).toLowerCase(), l.slice(l.indexOf(":") + 1).trim()]));
        head = { status: Number(first!.split(" ")[1]), headers, length: Number(headers["content-length"] ?? 0), at: at + 4 };
      }
      if (buf.length - head.at >= head.length) finish();
    });
    s.on("error", reject);
    s.on("end", () => { if (!head) reject(new Error("closed before response")); });
    if (opts.timeout) s.setTimeout(opts.timeout, () => s.destroy(Object.assign(new Error("guest timeout"), { code: "GUEST_TIMEOUT" })));
  });
}
async function step(label: string, fn: () => Promise<object>) {
  const t0 = performance.now();
  try { out({ label, ...(await fn()), ms: Math.round(performance.now() - t0) }); } catch (e) { out({ label, error: err(e), ms: Math.round(performance.now() - t0) }); }
}
process.on("uncaughtException", (e) => out({ label: "uncaught", error: err(e) }));
const F = "https://fixture.internal.test";
await step("http-download-1MB", async () => { const r = await get("http://fixture.internal.test/bytes/1000000"); return { status: r.status, ok: sha(r.bytes) === sha(pattern(1_000_000)) }; });
await step("https-download-5MB", async () => { const r = await get(`${F}/bytes/5000000`); return { status: r.status, ok: sha(r.bytes) === sha(pattern(5_000_000)) }; });
await step("https-redirect", async () => { const r = await get(`${F}/redirect`); const loc = r.headers.location!; const r2 = await get(loc); return { first: r.status, location: loc, second: r2.status, ok: sha(r2.bytes) === sha(pattern(1000)) }; });
await step("https-upload-3MiB", async () => { const body = pattern(3 << 20); const r = await get(`${F}/upload`, { headers: { "content-type": "application/octet-stream" } }, body); const j = JSON.parse(r.bytes.toString()); return { status: r.status, ok: j.length === body.length && j.sha256 === sha(body) }; });
await step("https-cert-error", async () => { const r = await get("https://fixture.internal.test:8443/"); return { unexpected: r.status }; });
await step("https-refused", async () => { const r = await get("https://fixture.internal.test:81/"); return { unexpected: r.status }; });
await step("https-dns-failure", async () => { const r = await get("https://nonexistent.invalid/"); return { unexpected: r.status }; });
await step("https-policy-denied", async () => { const r = await get("https://admin.internal.test/"); return { unexpected: r.status }; });
await step("https-timeout", async () => { const r = await get("https://fixture.internal.test:13/", { timeout: 3000 }); return { unexpected: r.status }; });
await step("https-cancel-mid-download", async () => new Promise((resolve) => {
  const s = tls.connect({ host: "fixture.internal.test", port: 443, ca, servername: "fixture.internal.test" }, () => s.write("GET /bytes/50000000 HTTP/1.1\r\nHost: fixture.internal.test\r\n\r\n"));
  let n = 0; s.on("data", (c: Buffer) => { n += c.length; if (n > 1_000_000) s.destroy(); });
  s.on("close", () => resolve({ receivedBeforeCancel: n }));
  s.on("error", (e) => resolve({ cancelled: err(e) }));
}));
await step("after-cancel-download-1MB", async () => { const r = await get(`${F}/bytes/1000000`); return { status: r.status, ok: sha(r.bytes) === sha(pattern(1_000_000)) }; });
await step("https-download-64MiB", async () => { const r = await get(`${F}/bytes/67108864`); return { status: r.status, ok: sha(r.bytes) === sha(pattern(67108864)), mbps: Math.round((67108864 / (r.ms / 1000)) / 1e6) }; });
await step("concurrent-8x-1MB", async () => { const rs = await Promise.all(Array.from({ length: 8 }, () => get(`${F}/bytes/1000000`))); return { ok: rs.every((r) => sha(r.bytes) === sha(pattern(1_000_000))) }; });
await step("tls-raw-peer", async () => new Promise((resolve, reject) => {
  const s = tls.connect({ host: "fixture.internal.test", port: 443, ca, servername: "fixture.internal.test" }, () => {
    const info = { remoteAddress: s.remoteAddress ?? null, remotePort: s.remotePort ?? null, address: s.address(), authorized: s.authorized, protocol: s.getProtocol() };
    s.end("GET /bytes/10 HTTP/1.0\r\nHost: fixture.internal.test\r\n\r\n");
    const chunks: Buffer[] = []; s.on("data", (c) => chunks.push(c)); s.on("close", () => resolve({ ...info, head: Buffer.concat(chunks).toString("latin1").split("\r\n")[0] }));
  });
  s.on("error", (e) => resolve({ tlsError: err(e) }));
}));
await step("net-echo-end", async () => new Promise((resolve) => {
  const events: string[] = [];
  const s = net.connect({ host: "fixture.internal.test", port: 7 }, () => { events.push(`connect remote=${s.remoteAddress}:${s.remotePort}`); s.write("ping"); });
  s.on("data", (d) => { events.push(`data ${d}`); s.end(); });
  s.on("error", (e) => events.push(`error ${e.code ?? e.message}`));
  s.on("close", () => resolve({ events }));
  setTimeout(() => { s.destroy(); resolve({ events, timeout: true }); }, 5000);
}));
await step("net-peer-half-close", async () => new Promise((resolve) => {
  const events: string[] = [];
  const s = net.connect({ host: "fixture.internal.test", port: 10, allowHalfOpen: true });
  s.on("data", (d) => events.push(`data ${JSON.stringify(String(d))}`));
  s.on("end", () => { events.push("end"); s.write("after-fin", (e) => events.push(`write-cb ${e?.code ?? "ok"}`)); setTimeout(() => s.destroy(), 500); });
  s.on("error", (e) => events.push(`error ${e.code ?? e.message}`));
  s.on("close", () => resolve({ events }));
}));
