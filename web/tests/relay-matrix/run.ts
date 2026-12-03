// Relay guest matrix: real bun-wasm guests in headless Chromium against any server that speaks
// Waffle relay protocol v1. The server is an input command; this driver never imports it.
//
//   bun web/tests/relay-matrix/run.ts --wasm ABS --pg-modules ABS --output ABS [--carriers websocket,webtransport] \
//     -- <server argv, with {config} replaced by the generated `serve --config` JSON path>
//
// See docs/relay-guest-matrix.md. Exit status 0 means every row on every carrier passed and the lab,
// server, page and browser were torn down.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import { createWriteStream, existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { chromium, type Browser } from "playwright";
import { mintRelayToken } from "@waffle-os/relay/token";
import { buildBrowserEntries } from "../../../scripts/browser-build.ts";
import { startLab, type Lab } from "./lab.ts";
import { evaluate, evaluateCleanup, type Carrier, type Evidence, type GuestRun, type Row, type Verdict, type Workload } from "./matrix.ts";

const here = import.meta.dir;
const root = resolve(here, "../../..");
const CARRIERS: readonly Carrier[] = ["websocket", "webtransport"];
const WORKLOADS: readonly Workload[] = ["pg", "net"];
const DEADLINES: Record<Workload, number> = { pg: 240_000, net: 600_000 };
const COMMAND_DEADLINE_MS = 40 * 60_000;
const HEADERS = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp", "Cache-Control": "no-store" };

interface Options {
  readonly wasm: string;
  readonly pgModules: string;
  readonly output: string;
  readonly carriers: readonly Carrier[];
  readonly server: readonly string[];
}

/** Owns every resource the run creates; closes them in reverse order and reports each failure. */
class Owner {
  private readonly closers: (() => Promise<void>)[] = [];
  private closed = false;
  /** A resource acquired after close() (an interrupted run still unwinding) is closed at once. */
  add(close: () => Promise<void>): void {
    if (this.closed) void close().catch(() => {});
    else this.closers.push(close);
  }
  async close(): Promise<string[]> {
    this.closed = true;
    const problems: string[] = [];
    for (const close of this.closers.splice(0).toReversed()) await close().catch((error: unknown) => { problems.push(String(error)); });
    return problems;
  }
}

function usage(message: string): never {
  throw new Error(`${message}\nUsage: bun web/tests/relay-matrix/run.ts --wasm ABS --pg-modules ABS --output ABS [--carriers websocket,webtransport] -- <server argv with {config}>`);
}

export function parseArguments(argv: readonly string[]): Options {
  const split = argv.indexOf("--");
  const flags = split < 0 ? argv : argv.slice(0, split);
  const server = split < 0 ? [] : argv.slice(split + 1);
  const values = new Map<string, string>();
  for (let index = 0; index < flags.length; index += 2) {
    const flag = flags[index] ?? "", value = flags[index + 1];
    if (!["--wasm", "--pg-modules", "--output", "--carriers"].includes(flag) || !value || values.has(flag)) usage(`Unexpected argument ${flag}`);
    values.set(flag, value);
  }
  const path = (flag: string) => {
    const value = values.get(flag);
    if (!value || !isAbsolute(value)) usage(`${flag} needs an absolute path`);
    return resolve(value);
  };
  const carriers = (values.get("--carriers") ?? CARRIERS.join(",")).split(",");
  if (!carriers.length || carriers.some(carrier => !CARRIERS.includes(carrier as Carrier))) usage("--carriers takes websocket and/or webtransport");
  if (!server.length || !server.some(arg => arg.includes("{config}"))) usage("Give the server command after --, with {config} where its config path goes");
  return { wasm: path("--wasm"), pgModules: path("--pg-modules"), output: path("--output"), carriers: carriers as Carrier[], server };
}

async function files(dir: string, prefix = ""): Promise<string[]> {
  let found: string[] = [];
  for (const entry of await readdir(join(dir, prefix), { withFileTypes: true })) {
    const path = join(prefix, entry.name);
    if (entry.isDirectory()) found = found.concat(await files(dir, path));
    if (entry.isFile()) found.push(path);
  }
  return found;
}

function freeTcpPort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => typeof address === "object" && address ? resolvePort(address.port) : reject(new Error("no port")));
    });
  });
}

function freeUdpPort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const socket = createSocket("udp4");
    socket.once("error", reject);
    socket.bind(0, "127.0.0.1", () => {
      const { port } = socket.address();
      socket.close(() => resolvePort(port));
    });
  });
}

function tcpPortFree(port: number): Promise<boolean> {
  return new Promise(resolveFree => {
    const server = createServer();
    server.once("error", () => resolveFree(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolveFree(true)));
  });
}

interface Destination {
  readonly host: string;
  readonly port: number;
  readonly connect?: { readonly host: string; readonly port: number };
}

/** Today's `serve --config` JSON. Port 81 has no listener; nonexistent.invalid has no override and does not resolve. */
function relayConfig(lab: Lab, origin: string, relayPort: number, webtransportPort: number) {
  const fixture: Destination[] = [80, 443, 8443, 9, 13, 81].map(port => ({ host: "fixture.internal.test", port, connect: { host: lab.addresses.fixture, port } }));
  const destinations = ([{ host: "db.internal.test", port: 5432, connect: { host: lab.addresses.pg, port: 5432 } }] as Destination[]).concat(fixture, [{ host: "nonexistent.invalid", port: 443 }]);
  return {
    listen: { host: "127.0.0.1", port: relayPort },
    allowedOrigins: [origin],
    tcp: {
      tokenSecretFile: lab.tokenSecretPath,
      destinations,
      // Admission limits are raised so the matrix's opens are not rate limited; flow-control limits stay at their defaults.
      limits: { maxConnections: 256, maxConnectionsPerSubject: 128, attemptsPerMinute: 100_000 },
      webtransport: { bind: { host: "127.0.0.1", port: webtransportPort }, advertisedUrl: `https://127.0.0.1:${webtransportPort}/v1/tcp/wt`, certificate: "rotating-hash" },
    },
  };
}

interface Server {
  readonly child: ChildProcess;
  readonly exited: Promise<{ code: number | null; signal: string | null }>;
}

async function startServer(options: Options, configPath: string, scratch: string, relayPort: number, owner: Owner, shutdown: { result?: Record<string, unknown> }): Promise<Server> {
  const argv = options.server.map(arg => arg.replaceAll("{config}", configPath));
  const log = createWriteStream(join(options.output, "server.log"));
  const child = spawn(argv[0] ?? "", argv.slice(1), { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, WAFFLE_RELAY_TMPDIR: scratch } });
  child.stdout?.pipe(log, { end: false });
  child.stderr?.pipe(log, { end: false });
  const exited = new Promise<{ code: number | null; signal: string | null }>(resolveExit => {
    child.once("error", () => resolveExit({ code: null, signal: "spawn-error" }));
    child.once("exit", (code, signal) => resolveExit({ code, signal }));
  });
  owner.add(async () => {
    const graceful = child.exitCode === null && child.signalCode === null;
    if (graceful) child.kill("SIGTERM");
    const exit = await Promise.race([exited, Bun.sleep(15_000).then(() => undefined)]);
    if (!exit) child.kill("SIGKILL");
    const final = exit ?? await exited;
    log.end();
    shutdown.result = { signalSent: graceful ? "SIGTERM" : null, exitedWithinGrace: Boolean(exit), ...final, portReleased: await tcpPortFree(relayPort) };
    if (!shutdown.result.portReleased) throw new Error(`relay port ${relayPort} still bound after shutdown`);
  });
  const ready = await Promise.race([exited.then(() => false), waitReady(relayPort)]);
  if (!ready) throw new Error(`server exited before it was ready; see ${join(options.output, "server.log")}`);
  return { child, exited };
}

async function waitReady(port: number): Promise<boolean> {
  const end = Date.now() + 60_000;
  while (Date.now() < end) {
    const body = await fetch(`http://127.0.0.1:${port}/readyz`).then(response => response.ok ? response.json() : undefined, () => undefined);
    if (body && Reflect.get(body, "webtransport") !== false) return true;
    await Bun.sleep(250);
  }
  throw new Error(`server on 127.0.0.1:${port} not ready within 60 s`);
}

function redactor(secrets: readonly string[]): (text: string) => string {
  return text => secrets.filter(Boolean).reduce((value, secret) => value.split(secret).join("[redacted]"), text);
}

function parseRows(stdout: string): { rows: Row[]; unparsed: string[] } {
  const rows: Row[] = [], unparsed: string[] = [];
  for (const line of stdout.split("\n").filter(Boolean)) {
    try { rows.push(JSON.parse(line)); } catch { unparsed.push(line.slice(0, 400)); }
  }
  return { rows, unparsed };
}

function fixtureEvents(lines: readonly string[]): Row[] {
  return lines.filter(line => line.startsWith("{")).map(line => JSON.parse(line) as Row);
}

async function evidenceSince(lab: Lab, since: string): Promise<Evidence> {
  const canary = fixtureEvents(await lab.logs("canary", since));
  return { fixture: fixtureEvents(await lab.logs("fixture", since)), pgLog: await lab.logs("pg", since), canaryAccepts: canary.filter(event => event.event === "accept").length };
}

/** client.end() returns before the server logs the disconnection; wait for that line, bounded. */
async function settlePg(lab: Lab, since: string, rows: readonly Row[]): Promise<void> {
  const pid = rows.find(row => row.row === "pg-end")?.pid;
  if (typeof pid !== "number") return;
  const end = Date.now() + 15_000;
  while (Date.now() < end) {
    if ((await lab.logs("pg", since)).some(line => line.includes(`[${pid}]`) && line.includes("disconnection"))) return;
    await Bun.sleep(250);
  }
}

async function settleCleanup(lab: Lab) {
  const end = Date.now() + 15_000;
  let fixtureOpen: number | null = null, pgSessions: number | null = null;
  while (Date.now() < end) {
    fixtureOpen = await lab.fixtureOpen();
    pgSessions = await lab.pgSessions();
    if (fixtureOpen === 0 && pgSessions === 0) break;
    await Bun.sleep(500);
  }
  return { fixtureOpen, pgSessions };
}

interface Context {
  readonly lab: Lab;
  readonly browser: Browser;
  readonly origin: string;
}

async function runWorkload(context: Context, carrier: Carrier, workload: Workload) {
  const page = await context.browser.newPage();
  const consoleLines: string[] = [];
  page.on("console", message => { if (consoleLines.length < 200) consoleLines.push(`${message.type()}: ${message.text()}`.slice(0, 400)); });
  const since = new Date().toISOString();
  try {
    await page.goto(context.origin);
    await page.waitForFunction(() => Boolean(Reflect.get(globalThis, "relayMatrix")), null, { timeout: 60_000 });
    const hang = DEADLINES[workload] + 60_000;
    const result = await Promise.race([
      page.evaluate(([c, w]) => Reflect.get(globalThis, "relayMatrix").runCase(c, w), [carrier, workload] as const),
      Bun.sleep(hang).then(() => ({ exitCode: null, error: `page exceeded its ${hang} ms hang cap`, carriers: [], stdout: "", stderr: "", ms: hang })),
    ]) as { exitCode: number | null; error: string | null; carriers: string[]; stdout: string; stderr: string; ms: number };
    const { rows, unparsed } = parseRows(result.stdout);
    if (workload === "pg") await settlePg(context.lab, since, rows);
    const error = result.error ?? (unparsed.length ? `guest wrote non-JSON stdout: ${unparsed[0]}` : null);
    const run: GuestRun = { carrier, workload, rows, exitCode: result.exitCode, error, carriers: result.carriers };
    const verdicts = evaluate(run, await evidenceSince(context.lab, since));
    return { verdicts, record: { carrier, workload, startedAt: since, ms: result.ms, exitCode: result.exitCode, error, streams: result.carriers.length, carriers: Array.from(new Set(result.carriers)), rows, stderrTail: result.stderr.slice(-4000), console: consoleLines } };
  } finally {
    await page.close().catch(() => {});
  }
}

function summary(verdicts: readonly Verdict[], carriers: readonly Carrier[]): string {
  const names = Array.from(new Set(verdicts.map(verdict => verdict.row)));
  const cell = (name: string, carrier: Carrier) => {
    const found = verdicts.find(verdict => verdict.row === name && verdict.carrier === carrier);
    if (!found) return "not run";
    return found.pass ? "pass" : `**FAIL**: ${found.reason}`;
  };
  const header = `| Row | ${carriers.join(" | ")} |\n| --- | ${carriers.map(() => "---").join(" | ")} |`;
  return [header].concat(names.map(name => `| ${name} | ${carriers.map(carrier => cell(name, carrier)).join(" | ")} |`)).join("\n");
}

async function pagePrepared(options: Options, scratch: string, origin: string) {
  const pageRoot = join(scratch, "page");
  await buildBrowserEntries([join(here, "page.ts"), join(root, "web/src/worker.ts"), join(root, "web/src/fs-worker.ts"), join(root, "web/src/notification-worker.ts")], pageRoot, { runtimeWorker: true });
  await writeFile(join(pageRoot, "index.html"), '<!doctype html><title>Relay guest matrix</title><script type="module" src="/page.js"></script>');
  const wasm = new Uint8Array(await readFile(options.wasm));
  const asset = { kind: "single", core: { url: `${origin}/guest.wasm`, sha256: createHash("sha256").update(wasm).digest("hex"), bytes: wasm.byteLength } };
  const served = new Map((await files(pageRoot)).map(path => [`/${path}`, join(pageRoot, path)]));
  served.set("/", join(pageRoot, "index.html"));
  served.set("/guest.wasm", options.wasm);
  return { served, asset };
}

async function matrix(options: Options, owner: Owner, secrets: string[], shutdown: { result?: Record<string, unknown> }) {
  const pg: unknown = JSON.parse(await readFile(join(options.pgModules, "pg/package.json"), "utf8"));
  if (Reflect.get(Object(pg), "version") !== "8.16.3") throw new Error("--pg-modules must hold pg 8.16.3");
  const scratchRoot = existsSync("/work/tmp") ? "/work/tmp" : tmpdir();
  const scratch = await mkdtemp(join(scratchRoot, "bun-wasm-relay-matrix-"));
  owner.add(() => rm(scratch, { recursive: true, force: true }));
  const labStarted = new Date().toISOString();
  const lab = await startLab(join(scratch, "lab"), realpathSync(process.execPath), here, owner);
  secrets.push(lab.pgPassword, lab.tokenSecret);
  const [pagePort, relayPort, webtransportPort] = [await freeTcpPort(), await freeTcpPort(), await freeUdpPort()];
  const origin = `http://127.0.0.1:${pagePort}`;
  const configPath = join(scratch, "relay.json");
  await writeFile(configPath, JSON.stringify(relayConfig(lab, origin, relayPort, webtransportPort), null, 2), { mode: 0o600 });
  await startServer(options, configPath, scratch, relayPort, owner, shutdown);
  const token = await mintRelayToken(lab.tokenSecret, { exp: Math.floor(Date.now() / 1000) + 3600, sub: "bun-wasm-relay-matrix" });
  secrets.push(token);
  const { served, asset } = await pagePrepared(options, scratch, origin);
  const pgSeeds = (await files(options.pgModules)).map(path => [`node_modules/${path}`, join(options.pgModules, path)] as const);
  const guestFiles: (readonly [string, string])[] = [["ca.pem", lab.caPath], ["guest-pg.ts", join(here, "guest-pg.ts")], ["guest-net.ts", join(here, "guest-net.ts")]];
  const seeds = new Map<string, string>(guestFiles.concat(pgSeeds));
  const caseConfig = (carrier: Carrier, workload: Workload) => ({
    asset, token, carrier, relayEndpoint: `http://127.0.0.1:${relayPort}/`, deadlineMs: DEADLINES[workload], script: `guest-${workload}.ts`,
    seeds: ["ca.pem", `guest-${workload}.ts`].concat(workload === "pg" ? pgSeeds.map(([key]) => key) : []),
    env: workload === "pg"
      ? { PGPASSWORD: lab.pgPassword, MATRIX_APPLICATION: `relay-bw-${carrier}`, MATRIX_DENIED_HOST: lab.addresses.canary }
      : { MATRIX_SEED: String(randomBytes(4).readUInt32LE(0)), MATRIX_DENIED_HOST: lab.addresses.canary },
  });
  const server = Bun.serve({ hostname: "127.0.0.1", port: pagePort, fetch(request) {
    const path = new URL(request.url).pathname;
    const [, kind, carrier, workload] = path.split("/");
    if (kind === "config" && CARRIERS.includes(carrier as Carrier) && WORKLOADS.includes(workload as Workload)) return Response.json(caseConfig(carrier as Carrier, workload as Workload), { headers: HEADERS });
    const file = path.startsWith("/seed/") ? seeds.get(path.slice(6)) : served.get(path);
    return file ? new Response(Bun.file(file), { headers: HEADERS }) : new Response(null, { status: 404 });
  } });
  owner.add(async () => { await server.stop(true); });
  const browser = await chromium.launch({ headless: true });
  owner.add(() => browser.close());
  const context: Context = { lab, browser, origin };
  let verdicts: Verdict[] = [];
  const runs: object[] = [];
  for (const carrier of options.carriers) {
    for (const workload of WORKLOADS) {
      const result = await runWorkload(context, carrier, workload);
      verdicts = verdicts.concat(result.verdicts);
      runs.push(result.record);
      process.stderr.write(`${carrier} ${workload}: ${result.verdicts.filter(verdict => verdict.pass).length}/${result.verdicts.length} rows pass\n`);
    }
    const canaryAccepts = fixtureEvents(await lab.logs("canary", labStarted)).filter(event => event.event === "accept").length;
    verdicts = verdicts.concat(evaluateCleanup(carrier, { ...(await settleCleanup(lab)), canaryAccepts }));
  }
  const userAgent = await browser.version();
  return { verdicts, runs, environment: { guestSha256: asset.core.sha256, guestBytes: asset.core.bytes, browser: `chromium ${userAgent}`, pg: "8.16.3", labRun: lab.id, labSubnet: lab.subnet, server: options.server, relayEndpoint: `http://127.0.0.1:${relayPort}/`, webtransportPort } };
}

async function main(argv: readonly string[]): Promise<number> {
  const options = parseArguments(argv);
  await mkdir(options.output, { recursive: true });
  const owner = new Owner();
  const secrets: string[] = [];
  const shutdown: { result?: Record<string, unknown> } = {};
  const started = Date.now();
  const abort = new Promise<never>((_, reject) => {
    const stop = (reason: string) => reject(new Error(reason));
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(signal, () => stop(`interrupted by ${signal}`));
    setTimeout(() => stop(`command exceeded ${COMMAND_DEADLINE_MS} ms`), COMMAND_DEADLINE_MS).unref();
  });
  let result: Awaited<ReturnType<typeof matrix>> | undefined, failure: string | null = null;
  try {
    result = await Promise.race([matrix(options, owner, secrets, shutdown), abort]);
  } catch (error) {
    failure = error instanceof Error ? error.stack ?? error.message : String(error);
  }
  const cleanupProblems = await owner.close();
  const redact = redactor(secrets);
  const verdicts = result?.verdicts ?? [];
  const failed = verdicts.filter(verdict => !verdict.pass);
  const pass = !failure && !cleanupProblems.length && verdicts.length > 0 && !failed.length;
  const record = { pass, startedAt: new Date(started).toISOString(), seconds: Math.round((Date.now() - started) / 1000), carriers: options.carriers, failure, cleanupProblems, serverShutdown: shutdown.result ?? null,
    environment: result?.environment ?? null, verdicts, runs: result?.runs ?? [] };
  await writeFile(join(options.output, "result.json"), `${redact(JSON.stringify(record, null, 2))}\n`);
  await writeFile(join(options.output, "summary.md"), `${redact(summary(verdicts, options.carriers))}\n`);
  const server = await readFile(join(options.output, "server.log"), "utf8").catch(() => "");
  if (server) await writeFile(join(options.output, "server.log"), redact(server));
  process.stderr.write(`${pass ? "PASS" : "FAIL"}: ${verdicts.length - failed.length}/${verdicts.length} rows pass in ${record.seconds} s; ${join(options.output, "result.json")}\n`);
  for (const verdict of failed) process.stderr.write(`  ${verdict.carrier} ${verdict.row}: ${redact(verdict.reason ?? "")}\n`);
  if (failure) process.stderr.write(`${redact(failure)}\n`);
  for (const problem of cleanupProblems) process.stderr.write(`cleanup: ${redact(problem)}\n`);
  return pass ? 0 : 1;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
