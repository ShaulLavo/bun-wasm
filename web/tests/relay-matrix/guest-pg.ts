// Guest workload: the unmodified pg client over TLS through bun-wasm's guest sockets and the relay.
// Each row is one JSON line on stdout. The driver asserts them; this file only observes.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { Client } = require("pg");
const ca = readFileSync("/home/user/ca.pem", "utf8");
const base = {
  host: "db.internal.test", port: 5432, user: "waffle", database: "waffle", password: process.env.PGPASSWORD,
  connectionTimeoutMillis: 20_000, application_name: process.env.MATRIX_APPLICATION ?? "relay-matrix",
};
const verified = { ssl: { ca, servername: "db.internal.test" } };
const out = (row: Record<string, unknown>) => process.stdout.write(`${JSON.stringify(row)}\n`);
// Unclipped: the driver redacts whole values before anything is clipped or written.
const failure = (error: unknown) => ({ name: Reflect.get(Object(error), "name") ?? null, code: Reflect.get(Object(error), "code") ?? null, message: String(Reflect.get(Object(error), "message") ?? error) });

function bounded<T>(label: string, ms: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error(`${label} exceeded ${ms} ms`), { code: "MATRIX_HANG" })), ms); });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

async function verifiedSession(): Promise<void> {
  const client = new Client({ ...base, ...verified });
  const started = performance.now();
  try {
    await bounded("connect", 30_000, client.connect());
  } catch (error) {
    for (const row of ["pg-tls", "pg-200k", "pg-error-then-query", "pg-end"]) out({ row, connected: false, error: failure(error) });
    await client.end().catch(() => {});
    return;
  }
  try {
    await session(client, started);
  } catch (error) {
    out({ row: "pg-session-error", error: failure(error) });
    await client.end().catch(() => {});
  }
}

async function session(client: { query(text: string): Promise<{ rows: Record<string, unknown>[] }>; end(): Promise<void> }, started: number): Promise<void> {
  const ssl = await bounded("pg_stat_ssl", 30_000, client.query("SELECT ssl, version, cipher, bits, pg_backend_pid() AS pid FROM pg_stat_ssl WHERE pid = pg_backend_pid()"));
  out({ row: "pg-tls", connected: true, ...ssl.rows[0], ms: Math.round(performance.now() - started) });
  const rowsStarted = performance.now();
  const big = await bounded("200k rows", 120_000, client.query("SELECT g, md5(g::text) AS h FROM generate_series(1, 200000) g ORDER BY g"));
  const digest = createHash("sha256");
  for (const { g, h } of big.rows) digest.update(`${String(g)}:${String(h)}\n`);
  out({ row: "pg-200k", rows: big.rows.length, sha256: digest.digest("hex"), ms: Math.round(performance.now() - rowsStarted) });
  let divide: unknown;
  await bounded("division", 30_000, client.query("SELECT 1/0")).catch((error: unknown) => { divide = error; });
  const after = await bounded("after error", 30_000, client.query("SELECT 42 AS answer"));
  out({ row: "pg-error-then-query", error: divide ? failure(divide) : null, answer: after.rows[0]?.answer ?? null });
  const ending = performance.now();
  try {
    await bounded("end", 30_000, client.end());
    out({ row: "pg-end", ended: true, pid: ssl.rows[0]?.pid ?? null, ms: Math.round(performance.now() - ending) });
  } catch (error) {
    out({ row: "pg-end", ended: false, pid: ssl.rows[0]?.pid ?? null, error: failure(error) });
  }
}

/** Control: close TLS without sending Terminate. The server must record it, proving pg-end's evidence can fail. */
async function noTerminateControl(): Promise<void> {
  const row = "pg-no-terminate-control";
  const client = new Client({ ...base, ...verified });
  client.on("error", () => {});
  try {
    await bounded("control connect", 30_000, client.connect());
    const result: { rows: { pid?: unknown }[] } = await bounded("control pid", 30_000, client.query("SELECT pg_backend_pid() AS pid"));
    const stream: { end(): void; once(event: string, listener: () => void): void } = client.connection.stream;
    const closed = new Promise<void>(resolve => stream.once("close", resolve));
    stream.end();
    await bounded("control close", 15_000, closed);
    out({ row, pid: result.rows[0]?.pid ?? null, closedWithoutTerminate: true });
  } catch (error) {
    out({ row, closedWithoutTerminate: false, error: failure(error) });
  }
}

async function rejected(row: string, options: Record<string, unknown>): Promise<void> {
  const client = new Client({ ...base, ...options });
  const started = performance.now();
  try {
    await bounded(row, 45_000, client.connect());
    out({ row, connected: true });
  } catch (error) {
    out({ row, connected: false, error: failure(error), ms: Math.round(performance.now() - started) });
  } finally {
    await bounded(`${row} end`, 15_000, client.end()).catch(() => {});
  }
}

process.on("uncaughtException", error => out({ row: "uncaught", error: failure(error) }));
await verifiedSession();
await noTerminateControl();
await rejected("pg-missing-ca", { ssl: true });
await rejected("pg-wrong-password", { ...verified, password: "matrix-wrong-password" });
await rejected("pg-denied", { host: process.env.MATRIX_DENIED_HOST, ssl: false, connectionTimeoutMillis: 10_000 });
out({ row: "done" });
