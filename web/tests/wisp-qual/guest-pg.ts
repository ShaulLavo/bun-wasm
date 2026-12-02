// Guest workload: unmodified pg 8.16.3 over TLS through the guest socket route.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
const require = createRequire(import.meta.url);
const { Client } = require("pg");
const out = (row: object) => process.stdout.write(JSON.stringify(row) + "\n");
const base = { host: "db.internal.test", port: 5432, user: "waffle", database: "waffle", password: process.env.PGPASSWORD, connectionTimeoutMillis: 20_000 };
const ca = readFileSync("/home/user/ca.pem", "utf8");
const err = (e: any) => ({ name: e?.name, code: e?.code, message: String(e?.message).slice(0, 200) });
async function run(label: string, options: object, body: (c: any) => Promise<object>) {
  const client = new Client({ ...base, ...options });
  const t0 = performance.now();
  let connected = false;
  try { await client.connect(); connected = true; out({ label, ...(await body(client)), ms: Math.round(performance.now() - t0) }); }
  catch (e) { out({ label, connected, error: err(e), ms: Math.round(performance.now() - t0) }); }
  finally { try { await client.end(); out({ label, end: "ok" }); } catch (e) { out({ label, end: "error", error: err(e) }); } }
}
process.on("uncaughtException", (e) => out({ label: "uncaught", error: err(e) }));
await run("verified", { ssl: { ca, servername: "db.internal.test" } }, async (c) => {
  const r = await c.query("SELECT ssl, version, cipher, bits FROM pg_stat_ssl WHERE pid = pg_backend_pid()");
  const big = await c.query("SELECT g, md5(g::text) AS h FROM generate_series(1, 200000) g");
  let e2: object | undefined; try { await c.query("SELECT 1/0"); } catch (e) { e2 = err(e); }
  const after = await c.query("SELECT 42 AS answer");
  return { ssl: r.rows[0], bigRows: big.rows.length, lastHash: big.rows.at(-1).h, divByZero: e2, afterError: after.rows[0].answer };
});
await run("no-ca", { ssl: true }, async () => ({ unexpected: "connected without CA" }));
await run("wrong-password", { ssl: { ca, servername: "db.internal.test" }, password: "wrong" }, async () => ({ unexpected: "authenticated" }));
await run("policy-denied-admin", { host: "admin.internal.test", port: 80, ssl: false, connectionTimeoutMillis: 5000 }, async () => ({ unexpected: "connected" }));
