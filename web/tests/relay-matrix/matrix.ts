// Expected outcomes of the relay guest matrix. Pure: the driver collects guest rows and target
// evidence, and this module turns them into one verdict per row. A missing row, a missing field or
// missing target evidence fails; logging a result is never a pass.
import { createHash } from "node:crypto";
import { payloadDigest } from "./payload.ts";

export type Carrier = "websocket" | "webtransport";
export type Workload = "pg" | "net";
export type Row = Readonly<Record<string, unknown>>;

export interface GuestRun {
  readonly carrier: Carrier;
  readonly workload: Workload;
  /** Parsed JSON lines from the guest's stdout, in order. */
  readonly rows: readonly Row[];
  readonly exitCode: number | null;
  /** A page, deadline or driver failure around the guest, if any. */
  readonly error: string | null;
  /** The carrier the relay client reported for each opened stream. */
  readonly carriers: readonly string[];
}

export interface Evidence {
  /** Fixture JSON events logged while this run was active. */
  readonly fixture: readonly Row[];
  /** PostgreSQL log lines written while this run was active. */
  readonly pgLog: readonly string[];
  /** PostgreSQL's `log_min_messages`; a missing Terminate is only logged at debug1 or below. */
  readonly pgLogLevel: string | null;
  /** Connections the denied-destination canary accepted while this run was active. */
  readonly canaryAccepts: number;
}

export interface Cleanup {
  readonly fixtureOpen: number | null;
  readonly pgSessions: number | null;
  readonly canaryAccepts: number;
}

/** How the server under test stopped when the driver sent SIGTERM. */
export interface Shutdown {
  /** The server was still running when the matrix finished and stopped it. */
  readonly runningAtStop: boolean;
  readonly exitedWithinGrace: boolean;
  readonly code: number | null;
  readonly signal: string | null;
  readonly tcpReleased: boolean;
  readonly udpReleased: boolean;
}

export interface Verdict {
  readonly carrier: Carrier | "server";
  readonly row: string;
  readonly pass: boolean;
  readonly reason: string | null;
  readonly observed: Row | null;
}

const UNTRUSTED_ISSUER = ["UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "SELF_SIGNED_CERT_IN_CHAIN"];
const PG_UNCLEAN = /could not receive data from client|unexpected EOF on client connection|connection reset by peer|could not send data to client/i;
const MIB = 1 << 20;
export const SINK_TRIALS = 5;
/** Streams that must open on the forced carrier: PostgreSQL verified, no-Terminate control, missing CA and wrong password. */
const MIN_STREAMS: Record<Workload, number> = { pg: 4, net: 23 };
const DEBUG_LEVELS = ["debug1", "debug2", "debug3", "debug4", "debug5"];
const SHA256 = /^[0-9a-f]{64}$/;

type Check = (row: Row, evidence: Evidence) => string | undefined;

let pgDigest: string | undefined;
/** sha256 over "g:md5(g)\n" for g = 1..200000, as the guest hashes the 200k-row result. */
export function pg200kDigest(): string {
  if (pgDigest) return pgDigest;
  const hash = createHash("sha256");
  for (let g = 1; g <= 200_000; g++) hash.update(`${g}:${createHash("md5").update(String(g)).digest("hex")}\n`);
  pgDigest = hash.digest("hex");
  return pgDigest;
}

function field(row: Row, path: string): unknown {
  return path.split(".").reduce<unknown>((value, key) => value && typeof value === "object" ? Reflect.get(value, key) : undefined, row);
}

function errorCode(row: Row): unknown {
  return field(row, "error.code");
}

function expectCode(codes: readonly string[]): Check {
  return row => {
    if (row.connected === true || row.unexpectedStatus !== undefined) return "connected where a failure was expected";
    const code = errorCode(row);
    return typeof code === "string" && codes.includes(code) ? undefined : `expected ${codes.join(" or ")}, got ${String(code)}`;
  };
}

function denied(row: Row, evidence: Evidence): string | undefined {
  const failed = expectCode(["EACCES"])(row, evidence);
  if (failed) return failed;
  return evidence.canaryAccepts === 0 ? undefined : `denied destination accepted ${evidence.canaryAccepts} connection(s)`;
}

/** The index of the target's request event for this port, path and seed, or -1. */
function served(evidence: Evidence, port: number, path: string, seed: unknown, after = -1): number {
  return evidence.fixture.findIndex((event, index) => index > after && event.event === "http" && event.port === port && event.path === path && event.seed === seed);
}

function download(size: number, port: number): Check {
  return (row, evidence) => {
    if (row.status !== 200) return `status ${String(row.status)}`;
    if (row.length !== size) return `received ${String(row.length)} of ${size} bytes`;
    if (typeof row.seed !== "number" || row.sha256 !== payloadDigest(size, row.seed)) return "digest mismatch";
    return served(evidence, port, `/bytes/${size}`, row.seed) >= 0 ? undefined : `target never served this request (port ${port}, /bytes/${size}, seed ${row.seed})`;
  };
}

function redirect(row: Row, evidence: Evidence): string | undefined {
  if (row.first !== 302) return `first status ${String(row.first)}`;
  if (row.location !== `https://fixture.internal.test/bytes/1000?seed=${String(row.seed)}`) return `unexpected location ${String(row.location)}`;
  if (row.status !== 200 || row.length !== 1000 || typeof row.seed !== "number" || row.sha256 !== payloadDigest(1000, row.seed)) return "redirected download incomplete or corrupt";
  const first = served(evidence, 443, "/redirect", row.seed);
  const second = served(evidence, 443, "/bytes/1000", row.seed, first);
  if (first < 0 || second < 0) return "target did not log both requests";
  const ports = [evidence.fixture[first]?.remotePort, evidence.fixture[second]?.remotePort];
  if (!ports.every(port => typeof port === "number" && port > 0)) return "target did not log the source port of both requests";
  return ports[0] !== ports[1] ? undefined : "redirect reused the first connection";
}

function upload(row: Row, evidence: Evidence): string | undefined {
  const sent = field(row, "sent.sha256"), length = field(row, "sent.length");
  if (row.status !== 200 || length !== 3 * MIB) return `status ${String(row.status)}, sent ${String(length)}`;
  if (typeof sent !== "string" || !SHA256.test(sent)) return "the sent body has no sha256";
  if (field(row, "echoed.sha256") !== sent || field(row, "echoed.length") !== length) return "target digest differs from the sent body";
  return evidence.fixture.some(event => event.event === "upload" && event.sha256 === sent && event.length === length) ? undefined : "target never logged the upload";
}

function idle(row: Row, evidence: Evidence): string | undefined {
  if (row.connected !== true || row.timedOut !== true) return "the guest idle timeout did not fire on an open connection";
  if (row.bytes !== 0) return "silent destination sent bytes";
  if (typeof row.elapsedMs !== "number" || row.elapsedMs < 2900) return `timeout fired early (${String(row.elapsedMs)} ms)`;
  const accept = evidence.fixture.find(event => event.event === "silent-accept");
  if (!accept) return "target never accepted";
  const ended = evidence.fixture.some(event => (event.event === "silent-eof" || event.event === "silent-close") && event.remotePort === accept.remotePort);
  return ended ? undefined : "target saw neither FIN nor close after the guest destroyed its socket";
}

/** The cancelled leg needs its own 200 and its own target event, and the follow-up's event must come after it. */
function cancelThenDownload(row: Row, evidence: Evidence): string | undefined {
  const received = field(row, "cancel.received");
  if (typeof received !== "number" || received <= 1_000_000 || received >= 50_000_000) return `cancel received ${String(received)} bytes`;
  if (field(row, "cancel.error") !== null) return "cancel surfaced an error";
  if (field(row, "cancel.status") !== 200) return `cancelled request had status ${String(field(row, "cancel.status"))}`;
  const seed = field(row, "cancel.seed");
  const cancelled = typeof seed === "number" ? served(evidence, 443, "/bytes/50000000", seed) : -1;
  if (cancelled < 0) return `target never served the cancelled request (seed ${String(seed)})`;
  const after = field(row, "after");
  if (!after || typeof after !== "object") return "no download after the cancel";
  const failed = download(1_000_000, 443)(after as Row, evidence);
  if (failed) return failed;
  const followUp = served(evidence, 443, "/bytes/1000000", Reflect.get(after, "seed"), cancelled);
  return followUp >= 0 ? undefined : `target never served the follow-up download after the cancelled one (seed ${String(Reflect.get(after, "seed"))})`;
}

function concurrent(row: Row, evidence: Evidence): string | undefined {
  const downloads = row.downloads;
  if (!Array.isArray(downloads) || downloads.length !== 8) return "expected 8 downloads";
  if (new Set(downloads.map(item => Reflect.get(Object(item), "seed"))).size !== 8) return "downloads shared a seed";
  const failures = downloads.map(item => download(1_000_000, 443)(item as Row, evidence)).filter(Boolean);
  return failures.length ? `${failures.length} of 8 failed: ${failures[0]}` : undefined;
}

function sink(row: Row, evidence: Evidence): string | undefined {
  if (row.error !== null) return `guest error ${String(errorCode(row))}`;
  if (row.bytes !== 8 * MIB || typeof row.sha256 !== "string") return "guest did not send 8 MiB";
  if (row.peerEnded !== true) return "guest never saw the target's FIN";
  const eof = evidence.fixture.find(event => event.event === "sink-eof" && event.sha256 === row.sha256);
  if (!eof) return "no target EOF with this trial's digest";
  return eof.bytes === 8 * MIB ? undefined : `target EOF after ${String(eof.bytes)} bytes`;
}

function pgTls(row: Row): string | undefined {
  if (row.connected !== true || row.ssl !== true) return "no TLS session";
  if (row.version !== "TLSv1.3") return `TLS version ${String(row.version)}`;
  return typeof row.pid === "number" ? undefined : "missing backend pid";
}

function pgLevel(evidence: Evidence): string | undefined {
  return DEBUG_LEVELS.includes(evidence.pgLogLevel ?? "") ? undefined : `PostgreSQL logs at ${String(evidence.pgLogLevel)}, which does not record a missing Terminate`;
}

/** A clean end is a Terminate: at debug1, a TLS close without one logs "unexpected EOF on client connection". */
function pgEnd(row: Row, evidence: Evidence): string | undefined {
  if (row.ended !== true || typeof row.pid !== "number") return "client.end() did not resolve";
  const level = pgLevel(evidence);
  if (level) return level;
  const lines = evidence.pgLog.filter(line => line.includes(`[${row.pid}]`));
  if (!lines.some(line => line.includes("connection authorized") && line.includes("SSL enabled"))) return "server never logged the TLS session";
  if (!lines.some(line => line.includes("disconnection: session time"))) return "server never logged the disconnection";
  const unclean = lines.find(line => PG_UNCLEAN.test(line));
  return unclean ? `server logged an unclean end: ${unclean}` : undefined;
}

/** Proves the server-side evidence works: a TLS close without Terminate must be recorded. */
function noTerminateControl(row: Row, evidence: Evidence): string | undefined {
  if (row.closedWithoutTerminate !== true || typeof row.pid !== "number") return "the guest did not close TLS without Terminate";
  const level = pgLevel(evidence);
  if (level) return level;
  const lines = evidence.pgLog.filter(line => line.includes(`[${row.pid}]`));
  // Only this message shows PostgreSQL saw the close without Terminate; a reset proves nothing about it.
  return lines.some(line => line.includes("unexpected EOF on client connection")) ? undefined : "server did not record the missing Terminate";
}

function wrongPassword(row: Row, evidence: Evidence): string | undefined {
  const failed = expectCode(["28P01"])(row, evidence);
  if (failed) return failed;
  return evidence.pgLog.some(line => line.includes("password authentication failed")) ? undefined : "server never logged the failed authentication";
}

const PG_CHECKS: Record<string, Check> = {
  "pg-tls": pgTls,
  "pg-200k": row => row.rows === 200_000 && row.sha256 === pg200kDigest() ? undefined : `rows ${String(row.rows)}, digest ${row.sha256 === pg200kDigest() ? "matches" : "differs"}`,
  "pg-error-then-query": row => errorCode(row) === "22012" && row.answer === 42 ? undefined : `error ${String(errorCode(row))}, then ${String(row.answer)}`,
  "pg-end": pgEnd,
  "pg-no-terminate-control": noTerminateControl,
  "pg-missing-ca": expectCode(UNTRUSTED_ISSUER),
  "pg-wrong-password": wrongPassword,
  "pg-denied": denied,
};

const NET_CHECKS: Record<string, Check> = Object.assign({
  "http-1MB": download(1_000_000, 80),
  "https-5MB": download(5_000_000, 443),
  "https-redirect": redirect,
  "https-upload-3MiB": upload,
  "https-cert-mismatch": expectCode(["ERR_TLS_CERT_ALTNAME_INVALID"]),
  "https-refused": expectCode(["ECONNREFUSED"]),
  "https-dns-failure": expectCode(["ENOTFOUND"]),
  "https-denied": denied,
  "idle-timeout": idle,
  "cancel-then-download": cancelThenDownload,
  "https-64MiB": download(64 * MIB, 443),
  "https-8-concurrent": concurrent,
}, Object.fromEntries(Array.from({ length: SINK_TRIALS }, (_, index) => [`upload-8MiB-end-${index + 1}`, sink])));

export const CHECKS: Record<Workload, Record<string, Check>> = { pg: PG_CHECKS, net: NET_CHECKS };

function runVerdict(run: GuestRun): string | undefined {
  if (run.error) return run.error;
  if (run.exitCode !== 0) return `guest exited ${String(run.exitCode)}`;
  const names = run.rows.map(row => String(row.row));
  if (!names.includes("done")) return "guest never reported done";
  const expected = new Set(Object.keys(CHECKS[run.workload]).concat(["done"]));
  const extra = names.find(name => !expected.has(name));
  if (extra) return `unexpected guest row ${extra}`;
  const repeated = names.find((name, index) => names.indexOf(name) !== index);
  return repeated ? `guest row ${repeated} repeated` : undefined;
}

function carrierVerdict(run: GuestRun): string | undefined {
  const other = run.carriers.find(carrier => carrier !== run.carrier);
  if (other) return `a stream used ${other}`;
  const minimum = MIN_STREAMS[run.workload];
  return run.carriers.length >= minimum ? undefined : `${run.carriers.length} streams reported a carrier, expected at least ${minimum}`;
}

function verdict(carrier: Carrier | "server", row: string, reason: string | undefined, observed: Row | null): Verdict {
  return { carrier, row, pass: reason === undefined, reason: reason ?? null, observed };
}

/** One verdict per expected row, plus the run's exit and carrier. */
export function evaluate(run: GuestRun, evidence: Evidence): Verdict[] {
  const rows = new Map(run.rows.map(row => [String(row.row), row]));
  const summary = { exitCode: run.exitCode, error: run.error, streams: run.carriers.length, carriers: Array.from(new Set(run.carriers)) };
  const header = [
    verdict(run.carrier, `${run.workload}-run`, runVerdict(run), summary),
    verdict(run.carrier, `${run.workload}-carrier`, carrierVerdict(run), summary),
  ];
  return header.concat(Object.entries(CHECKS[run.workload]).map(([name, check]) => {
    const row = rows.get(name);
    if (!row) return verdict(run.carrier, name, "missing guest row", null);
    return verdict(run.carrier, name, check(row, evidence), row);
  }));
}

/** After both workloads on one carrier: nothing left open at the targets, and no denied accept. */
/** The server must stop on SIGTERM with exit 0 within its grace and release both listeners. */
export function evaluateShutdown(shutdown: Shutdown | null): Verdict[] {
  const reason = shutdownFailure(shutdown);
  return [verdict("server", "server-shutdown", reason, shutdown ? { ...shutdown } : null)];
}

function shutdownFailure(shutdown: Shutdown | null): string | undefined {
  if (!shutdown) return "no shutdown record";
  if (!shutdown.runningAtStop) return "server exited before the matrix stopped it";
  if (!shutdown.exitedWithinGrace) return "server did not exit within its SIGTERM grace and was killed";
  if (shutdown.code !== 0 || shutdown.signal !== null) return `server exited with ${shutdown.signal ? `signal ${shutdown.signal}` : `code ${String(shutdown.code)}`} after SIGTERM`;
  if (!shutdown.tcpReleased) return "relay TCP port still bound after shutdown";
  return shutdown.udpReleased ? undefined : "WebTransport UDP port still bound after shutdown";
}

/** Canary accepts since the lab started, counted after the relay stopped: a late dial to a denied destination still fails. */
export function evaluateFinalCanary(accepts: number | null): Verdict[] {
  return [verdict("server", "denied-canary-final", finalCanaryFailure(accepts), { accepts })];
}

function finalCanaryFailure(accepts: number | null): string | undefined {
  if (accepts === null) return "no final canary count";
  return accepts === 0 ? undefined : `canary accepted ${accepts} connection(s) by the time the relay stopped`;
}

export function evaluateCleanup(carrier: Carrier, cleanup: Cleanup): Verdict[] {
  const observed = { ...cleanup };
  return [
    verdict(carrier, "cleanup-fixture", cleanup.fixtureOpen === 0 ? undefined : `fixture has ${String(cleanup.fixtureOpen)} open connection(s)`, observed),
    verdict(carrier, "cleanup-pg", cleanup.pgSessions === 0 ? undefined : `PostgreSQL has ${String(cleanup.pgSessions)} client session(s)`, observed),
    verdict(carrier, "denied-canary", cleanup.canaryAccepts === 0 ? undefined : `canary accepted ${cleanup.canaryAccepts} connection(s)`, observed),
  ];
}
