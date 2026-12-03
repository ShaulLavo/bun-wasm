// Relay guest matrix: real bun-wasm guests in headless Chromium against any server that speaks
// Waffle relay protocol v1. The server is an input command; this driver never imports it.
//
//   bun web/tests/relay-matrix/run.ts --wasm ABS --pg-modules ABS --output ABS [--carriers websocket,webtransport] \
//     -- <server argv, with {config} replaced by the generated `serve --config` JSON path>
//   bun web/tests/relay-matrix/run.ts clean   # removes lab resources of dead owners on this host
//
// See docs/relay-guest-matrix.md. Exit status 0 means every row on every carrier passed and the lab,
// server, page and browser were torn down.
import { createHash, randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { chromium, type Browser } from "playwright";
import { mintRelayToken } from "@waffle-os/relay/token";
import { buildBrowserEntries } from "../../../scripts/browser-build.ts";
import { RunSecrets } from "../../../tests/servers/tls.ts";
import { dockerCli, removeDeadOwners, startLab, type Lab, type LabOptions } from "./lab.ts";
import { evaluate, evaluateCleanup, evaluateFinalCanary, evaluateShutdown, type Carrier, type Evidence, type GuestRun, type Row, type Verdict, type Workload } from "./matrix.ts";
import { startServer, type SupervisedServer } from "./server.ts";

const here = import.meta.dir;
const root = resolve(here, "../../..");
const CARRIERS: readonly Carrier[] = ["websocket", "webtransport"];
const WORKLOADS: readonly Workload[] = ["pg", "net"];
const DEADLINES: Record<Workload, number> = { pg: 240_000, net: 600_000 };
const HEADERS = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp", "Cache-Control": "no-store" };

interface Options {
  readonly wasm: string;
  readonly pgModules: string;
  readonly output: string;
  readonly carriers: readonly Carrier[];
  readonly server: readonly string[];
}

/** Owns every resource the run creates; closes them in reverse order and reports each failure. */
export class Owner {
  private readonly closers: (() => Promise<void>)[] = [];
  add(close: () => Promise<void>): void {
    this.closers.push(close);
  }
  async close(): Promise<string[]> {
    const problems: string[] = [];
    for (const close of this.closers.splice(0).toReversed()) await close().catch((error: unknown) => { problems.push(String(error)); });
    return problems;
  }
}

function usage(message: string): never {
  throw new Error(`${message}\nUsage: bun web/tests/relay-matrix/run.ts --wasm ABS --pg-modules ABS --output ABS [--carriers websocket,webtransport] -- <server argv with {config}>\n   or: bun web/tests/relay-matrix/run.ts clean`);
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

/** Guest stdout as rows; a non-JSON line is redacted whole, then clipped, before it can reach the run error. */
export function parseRows(stdout: string, secrets: RunSecrets): { rows: Row[]; unparsed: string[] } {
  const rows: Row[] = [], unparsed: string[] = [];
  for (const line of stdout.split("\n").filter(Boolean)) {
    try { rows.push(JSON.parse(line)); } catch { unparsed.push(secrets.redact(line).slice(0, 400)); }
  }
  return { rows, unparsed };
}

function fixtureEvents(lines: readonly string[]): Row[] {
  return lines.filter(line => line.startsWith("{")).map(line => JSON.parse(line) as Row);
}

async function evidenceSince(lab: Lab, since: string): Promise<Evidence> {
  const canary = fixtureEvents(await lab.logs("canary", since));
  return { fixture: fixtureEvents(await lab.logs("fixture", since)), pgLog: await lab.logs("pg", since), pgLogLevel: lab.pgLogLevel, canaryAccepts: canary.filter(event => event.event === "accept").length };
}

/** The guest returns before the server logs its disconnections; wait for both backends' lines, bounded. */
async function settlePg(lab: Lab, since: string, rows: readonly Row[]): Promise<void> {
  const pids = rows.filter(row => row.row === "pg-end" || row.row === "pg-no-terminate-control").map(row => row.pid).filter(pid => typeof pid === "number");
  const end = Date.now() + 15_000;
  while (pids.length && Date.now() < end) {
    const log = await lab.logs("pg", since);
    if (pids.every(pid => log.some(line => line.includes(`[${pid}]`) && line.includes("disconnection")))) return;
    await Bun.sleep(250);
  }
}

/** Polls until both counts are zero, bounded. A failed probe (null) ends the poll: no later reply can pass the row. */
export async function settleCleanup(lab: Pick<Lab, "fixtureOpen" | "pgSessions">) {
  const end = Date.now() + 15_000;
  let fixtureOpen: number | null = null, pgSessions: number | null = null;
  while (Date.now() < end) {
    fixtureOpen = await lab.fixtureOpen();
    pgSessions = await lab.pgSessions();
    if (fixtureOpen === null || pgSessions === null) break;
    if (fixtureOpen === 0 && pgSessions === 0) break;
    await Bun.sleep(500);
  }
  return { fixtureOpen, pgSessions };
}

interface Context {
  readonly lab: Lab;
  readonly browser: Browser;
  readonly origin: string;
  readonly secrets: RunSecrets;
}

/** Each diagnostic is redacted whole, then clipped: a secret across the clip leaves no fragment. */
export function guestDiagnostics(secrets: RunSecrets, consoleLines: readonly string[], stderr: string): { console: string[]; stderrTail: string } {
  const tail = secrets.tail(4000);
  tail.write(stderr);
  return { console: consoleLines.map(line => secrets.redact(line).slice(0, 400)), stderrTail: tail.read() };
}

/**
 * Registered between the lab and the relay, so it runs after the relay has stopped and before the
 * lab is removed: the canary's accepts since the lab started, including any during relay shutdown.
 */
export function watchCanary(owner: Owner, lab: Pick<Lab, "logs">, since: string): () => number | null {
  let accepts: number | null = null;
  owner.add(async () => { accepts = fixtureEvents(await lab.logs("canary", since)).filter(event => event.event === "accept").length; });
  return () => accepts;
}

async function runWorkload(context: Context, carrier: Carrier, workload: Workload) {
  const page = await context.browser.newPage();
  const consoleLines: string[] = [];
  page.on("console", message => { if (consoleLines.length < 200) consoleLines.push(`${message.type()}: ${message.text()}`); });
  const since = new Date().toISOString();
  try {
    await page.goto(context.origin);
    await page.waitForFunction(() => Boolean(Reflect.get(globalThis, "relayMatrix")), null, { timeout: 60_000 });
    const hang = DEADLINES[workload] + 60_000;
    const result = await Promise.race([
      page.evaluate(([c, w]) => Reflect.get(globalThis, "relayMatrix").runCase(c, w), [carrier, workload] as const),
      Bun.sleep(hang).then(() => ({ exitCode: null, error: `page exceeded its ${hang} ms hang cap`, carriers: [], stdout: "", stderr: "", ms: hang })),
    ]) as { exitCode: number | null; error: string | null; carriers: string[]; stdout: string; stderr: string; ms: number };
    const { rows, unparsed } = parseRows(result.stdout, context.secrets);
    if (workload === "pg") await settlePg(context.lab, since, rows);
    const error = result.error ?? (unparsed.length ? `guest wrote non-JSON stdout: ${unparsed[0]}` : null);
    const run: GuestRun = { carrier, workload, rows, exitCode: result.exitCode, error, carriers: result.carriers };
    const verdicts = evaluate(run, await evidenceSince(context.lab, since));
    return { verdicts, record: { carrier, workload, startedAt: since, ms: result.ms, exitCode: result.exitCode, error, streams: result.carriers.length, carriers: Array.from(new Set(result.carriers)), rows, ...guestDiagnostics(context.secrets, consoleLines, result.stderr) } };
  } finally {
    await page.close().catch(() => {});
  }
}

function summary(verdicts: readonly Verdict[], carriers: readonly Carrier[]): string {
  const names = Array.from(new Set(verdicts.filter(verdict => verdict.carrier !== "server").map(verdict => verdict.row)));
  const server = verdicts.filter(verdict => verdict.carrier === "server").map(verdict => `\n${verdict.row}: ${verdict.pass ? "pass" : `**FAIL**: ${verdict.reason}`}`);
  const cell = (name: string, carrier: Carrier) => {
    const found = verdicts.find(verdict => verdict.row === name && verdict.carrier === carrier);
    if (!found) return "not run";
    return found.pass ? "pass" : `**FAIL**: ${found.reason}`;
  };
  const header = `| Row | ${carriers.join(" | ")} |\n| --- | ${carriers.map(() => "---").join(" | ")} |`;
  return [header].concat(names.map(name => `| ${name} | ${carriers.map(carrier => cell(name, carrier)).join(" | ")} |`), server).join("\n");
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

/** What main needs from the outside world; tests replace the lab. */
export interface Dependencies {
  readonly startLab: (options: LabOptions, owner: Owner) => Promise<Lab>;
}

interface Run {
  readonly options: Options;
  readonly owner: Owner;
  readonly secrets: RunSecrets;
  readonly dependencies: Dependencies;
  server?: SupervisedServer;
  finalCanary?: () => number | null;
}

async function matrix(state: Run) {
  const { options, owner, secrets } = state;
  const pg: unknown = JSON.parse(await readFile(join(options.pgModules, "pg/package.json"), "utf8"));
  if (Reflect.get(Object(pg), "version") !== "8.16.3") throw new Error("--pg-modules must hold pg 8.16.3");
  const scratchRoot = existsSync("/work/tmp") ? "/work/tmp" : tmpdir();
  const scratch = await mkdtemp(join(scratchRoot, "bun-wasm-relay-matrix-"));
  owner.add(() => rm(scratch, { recursive: true, force: true }));
  const labStarted = new Date().toISOString();
  const lab = await state.dependencies.startLab({ dir: join(scratch, "lab"), bun: realpathSync(process.execPath), matrixDir: here, secrets }, owner);
  state.finalCanary = watchCanary(owner, lab, labStarted);
  const [pagePort, relayPort, webtransportPort] = [await freeTcpPort(), await freeTcpPort(), await freeUdpPort()];
  const origin = `http://127.0.0.1:${pagePort}`;
  const configPath = join(scratch, "relay.json");
  await writeFile(configPath, JSON.stringify(relayConfig(lab, origin, relayPort, webtransportPort), null, 2), { mode: 0o600 });
  // Kept from spawn, so an early exit still leaves its output in server.log.
  state.server = startServer({ argv: options.server.map(arg => arg.replaceAll("{config}", configPath)), env: { ...process.env, WAFFLE_RELAY_TMPDIR: scratch },
    tcpPort: relayPort, udpPort: webtransportPort, secrets }, owner);
  await state.server.ready();
  const token = await mintRelayToken(lab.tokenSecret, { exp: Math.floor(Date.now() / 1000) + 3600, sub: "bun-wasm-relay-matrix" });
  secrets.add(token);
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
  const context: Context = { lab, browser, origin, secrets };
  let verdicts: Verdict[] = [];
  const runs: object[] = [];
  for (const carrier of options.carriers) {
    for (const workload of WORKLOADS) {
      const result = await runWorkload(context, carrier, workload);
      verdicts = verdicts.concat(result.verdicts);
      runs.push(result.record);
      process.stderr.write(`${carrier} ${workload}: ${result.verdicts.filter(verdict => verdict.pass).length}/${result.verdicts.length} rows pass\n`);
    }
    const settled = await settleCleanup(lab);
    const canaryAccepts = fixtureEvents(await lab.logs("canary", labStarted)).filter(event => event.event === "accept").length;
    verdicts = verdicts.concat(evaluateCleanup(carrier, { ...settled, canaryAccepts }));
  }
  const userAgent = await browser.version();
  return { verdicts, runs, environment: { guestSha256: asset.core.sha256, guestBytes: asset.core.bytes, browser: `chromium ${userAgent}`, pg: "8.16.3", pgLogLevel: lab.pgLogLevel, labRun: lab.id, labSubnet: lab.subnet, server: options.server, relayEndpoint: `http://127.0.0.1:${relayPort}/`, webtransportPort } };
}

/** `clean`: removes, by exact owner label, the lab resources of dead drivers on this host, and prints them. */
async function clean(): Promise<number> {
  const removed = await removeDeadOwners(dockerCli("docker", new RunSecrets()));
  process.stdout.write(removed.length ? removed.map(line => `removed ${line}\n`).join("") : "nothing to remove\n");
  return 0;
}

export async function main(argv: readonly string[], dependencies: Dependencies = { startLab }): Promise<number> {
  if (argv.length === 1 && argv[0] === "clean") return clean();
  const options = parseArguments(argv);
  await mkdir(options.output, { recursive: true });
  const state: Run = { options, owner: new Owner(), secrets: new RunSecrets(), dependencies };
  const started = Date.now();
  let result: Awaited<ReturnType<typeof matrix>> | undefined, failure: string | null = null;
  try {
    result = await matrix(state);
  } catch (error) {
    failure = error instanceof Error ? error.stack ?? error.message : String(error);
  }
  const cleanupProblems = await state.owner.close();
  const redact = (text: string) => state.secrets.redact(text);
  const shutdown = state.server?.shutdown() ?? null;
  const verdicts = (result?.verdicts ?? []).concat(result ? evaluateShutdown(shutdown).concat(evaluateFinalCanary(state.finalCanary?.() ?? null)) : []);
  const failed = verdicts.filter(verdict => !verdict.pass);
  const pass = !failure && !cleanupProblems.length && verdicts.length > 0 && !failed.length;
  const record = { pass, startedAt: new Date(started).toISOString(), seconds: Math.round((Date.now() - started) / 1000), carriers: options.carriers, failure, cleanupProblems, serverShutdown: shutdown,
    environment: result?.environment ?? null, verdicts, runs: result?.runs ?? [] };
  await writeFile(join(options.output, "result.json"), `${redact(JSON.stringify(record, null, 2))}\n`);
  await writeFile(join(options.output, "summary.md"), `${redact(summary(verdicts, options.carriers))}\n`);
  if (state.server) await writeFile(join(options.output, "server.log"), redact(state.server.log()));
  process.stderr.write(`${pass ? "PASS" : "FAIL"}: ${verdicts.length - failed.length}/${verdicts.length} rows pass in ${record.seconds} s; ${join(options.output, "result.json")}\n`);
  for (const verdict of failed) process.stderr.write(`  ${verdict.carrier} ${verdict.row}: ${redact(verdict.reason ?? "")}\n`);
  if (failure) process.stderr.write(`${redact(failure)}\n`);
  for (const problem of cleanupProblems) process.stderr.write(`cleanup: ${redact(problem)}\n`);
  return pass ? 0 : 1;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
