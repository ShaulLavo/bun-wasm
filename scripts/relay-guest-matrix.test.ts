import { describe, expect, test } from "bun:test";
import { CHECKS, SINK_TRIALS, evaluate, evaluateCleanup, evaluateShutdown, pg200kDigest, type Evidence, type GuestRun, type Row } from "../web/tests/relay-matrix/matrix.ts";
import { payload, payloadDigest } from "../web/tests/relay-matrix/payload.ts";
import { parseArguments } from "../web/tests/relay-matrix/run.ts";

const MIB = 1 << 20;
const pid = 4242;
const controlPid = 4244;
const UP = "c".repeat(64);
const download = (size: number, seed: number) => ({ status: 200, seed, length: size, sha256: payloadDigest(size, seed) });
const sinkDigest = (trial: number) => `${"ab".repeat(31)}${trial.toString(16).padStart(2, "0")}`;

function pgRows(): Row[] {
  return [
    { row: "pg-tls", connected: true, ssl: true, version: "TLSv1.3", cipher: "TLS_AES_256_GCM_SHA384", bits: 256, pid },
    { row: "pg-200k", rows: 200_000, sha256: pg200kDigest() },
    { row: "pg-error-then-query", error: { code: "22012" }, answer: 42 },
    { row: "pg-end", ended: true, pid },
    { row: "pg-no-terminate-control", pid: controlPid, closedWithoutTerminate: true },
    { row: "pg-missing-ca", connected: false, error: { code: "UNABLE_TO_GET_ISSUER_CERT_LOCALLY" } },
    { row: "pg-wrong-password", connected: false, error: { code: "28P01" } },
    { row: "pg-denied", connected: false, error: { code: "EACCES" } },
    { row: "done" },
  ];
}

const concurrentSeeds = Array.from({ length: 8 }, (_, index) => 10 + index);

function netRows(): Row[] {
  const sinks: Row[] = Array.from({ length: SINK_TRIALS }, (_, index) => ({ row: `upload-8MiB-end-${index + 1}`, bytes: 8 * MIB, sha256: sinkDigest(index + 1), peerEnded: true, error: null }));
  const rows: Row[] = [
    { row: "http-1MB", ...download(1_000_000, 1) },
    { row: "https-5MB", ...download(5_000_000, 2) },
    { row: "https-redirect", first: 302, location: "https://fixture.internal.test/bytes/1000?seed=3", ...download(1000, 3) },
    { row: "https-upload-3MiB", status: 200, sent: { length: 3 * MIB, sha256: UP }, echoed: { length: 3 * MIB, sha256: UP } },
    { row: "https-cert-mismatch", error: { code: "ERR_TLS_CERT_ALTNAME_INVALID" } },
    { row: "https-refused", error: { code: "ECONNREFUSED" } },
    { row: "https-dns-failure", error: { code: "ENOTFOUND" } },
    { row: "https-denied", error: { code: "EACCES" } },
    { row: "idle-timeout", connected: true, timedOut: true, bytes: 0, elapsedMs: 3010 },
    { row: "cancel-then-download", cancel: { seed: 40, status: 200, received: 1_200_000, error: null }, after: download(1_000_000, 4) },
    { row: "https-64MiB", ...download(64 * MIB, 5) },
    { row: "https-8-concurrent", downloads: concurrentSeeds.map(seed => download(1_000_000, seed)) },
  ];
  return rows.concat(sinks, [{ row: "done" }]);
}

const http = (port: number, path: string, seed: number | null, remotePort = 50_000): Row => ({ event: "http", port, path, seed, remotePort });

function evidence(): Evidence {
  const sinks: Row[] = Array.from({ length: SINK_TRIALS }, (_, index) => ({ event: "sink-eof", bytes: 8 * MIB, sha256: sinkDigest(index + 1) }));
  const fixture: Row[] = [
    http(80, "/bytes/1000000", 1), http(443, "/bytes/5000000", 2), http(443, "/redirect", 3, 50_001), http(443, "/bytes/1000", 3, 50_002),
    { event: "upload", length: 3 * MIB, sha256: UP }, http(443, "/bytes/50000000", 40), http(443, "/bytes/1000000", 4), http(443, `/bytes/${64 * MIB}`, 5),
    { event: "silent-accept", remotePort: 50_003 }, { event: "silent-eof", remotePort: 50_003 },
  ];
  return {
    fixture: fixture.concat(concurrentSeeds.map(seed => http(443, "/bytes/1000000", seed)), sinks),
    pgLog: [
      `2026-12-03 00:00:00.000 UTC [${pid}] LOG:  connection authorized: user=waffle database=waffle application_name=relay-bw-websocket SSL enabled (protocol=TLSv1.3)`,
      `2026-12-03 00:00:01.000 UTC [${pid}] LOG:  disconnection: session time: 0:00:01.000 user=waffle database=waffle`,
      `2026-12-03 00:00:01.050 UTC [${controlPid}] DEBUG:  unexpected EOF on client connection`,
      `2026-12-03 00:00:01.060 UTC [${controlPid}] LOG:  disconnection: session time: 0:00:00.100 user=waffle database=waffle`,
      "2026-12-03 00:00:01.100 UTC [4243] FATAL:  password authentication failed for user \"waffle\"",
    ],
    pgLogLevel: "debug1",
    canaryAccepts: 0,
  };
}

function run(workload: "pg" | "net", rows: Row[], overrides: Partial<GuestRun> = {}): GuestRun {
  return { carrier: "webtransport", workload, rows, exitCode: 0, error: null, carriers: Array.from({ length: workload === "pg" ? 4 : 23 }, () => "webtransport"), ...overrides };
}

const failures = (verdicts: ReturnType<typeof evaluate>) => verdicts.filter(verdict => !verdict.pass).map(verdict => `${verdict.row}: ${verdict.reason}`);
const replace = (rows: Row[], name: string, row: Row) => rows.map(item => item.row === name ? { row: name, ...row } : item);
const withFixture = (change: (events: readonly Row[]) => Row[]): Evidence => ({ ...evidence(), fixture: change(evidence().fixture) });

describe("relay guest matrix verdicts", () => {
  test("complete evidence passes every row on both workloads", () => {
    expect(failures(evaluate(run("pg", pgRows()), evidence()))).toEqual([]);
    expect(failures(evaluate(run("net", netRows()), evidence()))).toEqual([]);
    expect(evaluate(run("net", netRows()), evidence())).toHaveLength(Object.keys(CHECKS.net).length + 2);
  });

  test("a missing guest row fails that row and the run", () => {
    const verdicts = failures(evaluate(run("net", netRows().filter(row => row.row !== "https-64MiB")), evidence()));
    expect(verdicts).toEqual(["https-64MiB: missing guest row"]);
    expect(failures(evaluate(run("pg", pgRows().filter(row => row.row !== "done")), evidence()))).toEqual(["pg-run: guest never reported done"]);
  });

  test("a hang, a crash or a stray row fails the run", () => {
    expect(failures(evaluate(run("pg", [], { exitCode: null, error: "guest exceeded its 240000 ms deadline" }), evidence()))[0]).toBe("pg-run: guest exceeded its 240000 ms deadline");
    expect(failures(evaluate(run("pg", pgRows(), { exitCode: 1 }), evidence()))).toEqual(["pg-run: guest exited 1"]);
    expect(failures(evaluate(run("pg", pgRows().concat([{ row: "pg-session-error" }])), evidence()))).toEqual(["pg-run: unexpected guest row pg-session-error"]);
  });

  test("the carrier must be the forced one on every stream", () => {
    expect(failures(evaluate(run("pg", pgRows(), { carriers: ["webtransport", "websocket", "webtransport", "webtransport"] }), evidence()))).toEqual(["pg-carrier: a stream used websocket"]);
    expect(failures(evaluate(run("pg", pgRows(), { carriers: [] }), evidence()))).toEqual(["pg-carrier: 0 streams reported a carrier, expected at least 4"]);
  });

  test("the cancelled leg of cancel-then-download needs its own successful response and its own target event, before the follow-up's", () => {
    const cancel = (change: Row) => replace(netRows(), "cancel-then-download", { cancel: { seed: 40, status: 200, received: 1_200_000, error: null, ...change }, after: download(1_000_000, 4) });
    const onlyFollowUp = withFixture(events => events.filter(event => event.path !== "/bytes/50000000"));
    expect(failures(evaluate(run("net", netRows()), onlyFollowUp))).toEqual(["cancel-then-download: target never served the cancelled request (seed 40)"]);
    expect(failures(evaluate(run("net", cancel({ status: undefined })), evidence()))).toEqual(["cancel-then-download: cancelled request had status undefined"]);
    expect(failures(evaluate(run("net", cancel({ seed: undefined })), evidence()))).toEqual(["cancel-then-download: target never served the cancelled request (seed undefined)"]);
    const followUpFirst = withFixture(events => events.filter(event => event.path !== "/bytes/50000000").concat([http(443, "/bytes/50000000", 40)]));
    expect(failures(evaluate(run("net", netRows()), followUpFirst))).toEqual(["cancel-then-download: target never served the follow-up download after the cancelled one (seed 4)"]);
  });

  test("a corrupt, short or reordered download fails", () => {
    const reordered = payload(1_000_000, 1).slice();
    reordered.copyWithin(0, 4096, 8192);
    const digest = new Bun.CryptoHasher("sha256").update(reordered).digest("hex");
    const rows = replace(netRows(), "http-1MB", { ...download(1_000_000, 1), sha256: digest });
    expect(failures(evaluate(run("net", rows), evidence()))).toEqual(["http-1MB: digest mismatch"]);
    expect(failures(evaluate(run("net", replace(netRows(), "https-5MB", { ...download(5_000_000, 2), length: 4_999_999 })), evidence()))).toEqual(["https-5MB: received 4999999 of 5000000 bytes"]);
  });

  test("a download needs its own target request event with its seed", () => {
    const wrongSeed = withFixture(events => events.map(event => event.path === "/bytes/5000000" ? { ...event, seed: 99 } : event));
    expect(failures(evaluate(run("net", netRows()), wrongSeed))).toEqual(["https-5MB: target never served this request (port 443, /bytes/5000000, seed 2)"]);
    let dropped = false;
    const sevenOfEight = withFixture(events => events.filter(event => {
      if (dropped || event.seed !== 13) return true;
      dropped = true;
      return false;
    }));
    expect(failures(evaluate(run("net", netRows()), sevenOfEight))).toEqual(["https-8-concurrent: 1 of 8 failed: target never served this request (port 443, /bytes/1000000, seed 13)"]);
  });

  test("the redirect needs both target requests with numeric, distinct source ports", () => {
    const reused = withFixture(events => events.map(event => event.path === "/bytes/1000" ? { ...event, remotePort: 50_001 } : event));
    expect(failures(evaluate(run("net", netRows()), reused))).toEqual(["https-redirect: redirect reused the first connection"]);
    const missingPort = withFixture(events => events.map(event => event.path === "/bytes/1000" ? { event: event.event, port: event.port, path: event.path, seed: event.seed } : event));
    expect(failures(evaluate(run("net", netRows()), missingPort))).toEqual(["https-redirect: target did not log the source port of both requests"]);
    const missingRedirect = withFixture(events => events.filter(event => event.path !== "/redirect"));
    expect(failures(evaluate(run("net", netRows()), missingRedirect))).toEqual(["https-redirect: target did not log both requests"]);
  });

  test("the upload needs every digest field and a matching target event", () => {
    const absent = replace(netRows(), "https-upload-3MiB", { status: 200, sent: { length: 3 * MIB }, echoed: { length: 3 * MIB } });
    const noEvent = withFixture(events => events.map(event => event.event === "upload" ? { event: "upload", length: 3 * MIB } : event));
    expect(failures(evaluate(run("net", absent), noEvent))).toEqual(["https-upload-3MiB: the sent body has no sha256"]);
    expect(failures(evaluate(run("net", netRows()), noEvent))).toEqual(["https-upload-3MiB: target never logged the upload"]);
    const unechoed = replace(netRows(), "https-upload-3MiB", { status: 200, sent: { length: 3 * MIB, sha256: UP }, echoed: { length: 3 * MIB } });
    expect(failures(evaluate(run("net", unechoed), evidence()))).toEqual(["https-upload-3MiB: target digest differs from the sent body"]);
  });

  test("an 8 MiB upload passes only on a target EOF with its own digest and length", () => {
    const shortEof = withFixture(events => events.map(event => event.sha256 === sinkDigest(2) ? { ...event, bytes: 8 * MIB - 1 } : event));
    expect(failures(evaluate(run("net", netRows()), shortEof))).toEqual([`upload-8MiB-end-2: target EOF after ${8 * MIB - 1} bytes`]);
    const missing = withFixture(events => events.filter(event => event.sha256 !== sinkDigest(3)));
    expect(failures(evaluate(run("net", netRows()), missing))).toEqual(["upload-8MiB-end-3: no target EOF with this trial's digest"]);
  });

  test("an error row needs the exact expected code", () => {
    expect(failures(evaluate(run("net", replace(netRows(), "https-refused", { error: { code: "ECONNRESET" } })), evidence()))).toEqual(["https-refused: expected ECONNREFUSED, got ECONNRESET"]);
    expect(failures(evaluate(run("net", replace(netRows(), "https-dns-failure", { unexpectedStatus: 200 })), evidence()))).toEqual(["https-dns-failure: connected where a failure was expected"]);
    expect(failures(evaluate(run("pg", replace(pgRows(), "pg-missing-ca", { connected: false, error: { code: "ECONNRESET" } })), evidence()))[0]).toContain("pg-missing-ca: expected UNABLE_TO_GET_ISSUER_CERT_LOCALLY");
  });

  test("a denial fails when the canary accepted anything", () => {
    const accepted = { ...evidence(), canaryAccepts: 1 };
    expect(failures(evaluate(run("pg", pgRows()), accepted))).toEqual(["pg-denied: denied destination accepted 1 connection(s)"]);
  });

  test("client.end() needs a Terminate: a clean disconnection logged at a level that would show a missing one", () => {
    const eof = { ...evidence(), pgLog: evidence().pgLog.concat([`2026-12-03 00:00:01.000 UTC [${pid}] DEBUG:  unexpected EOF on client connection`]) };
    expect(failures(evaluate(run("pg", pgRows()), eof))[0]).toStartWith("pg-end: server logged an unclean end");
    const reset = { ...evidence(), pgLog: evidence().pgLog.concat([`2026-12-03 00:00:01.000 UTC [${pid}] LOG:  could not receive data from client: Connection reset by peer`]) };
    expect(failures(evaluate(run("pg", pgRows()), reset))[0]).toStartWith("pg-end: server logged an unclean end");
    const silent = { ...evidence(), pgLog: evidence().pgLog.filter(line => !line.includes(`[${pid}] LOG:  disconnection`)) };
    expect(failures(evaluate(run("pg", pgRows()), silent))).toEqual(["pg-end: server never logged the disconnection"]);
    const quiet = { ...evidence(), pgLogLevel: "warning" };
    expect(failures(evaluate(run("pg", pgRows()), quiet))).toEqual([
      "pg-end: PostgreSQL logs at warning, which does not record a missing Terminate",
      "pg-no-terminate-control: PostgreSQL logs at warning, which does not record a missing Terminate",
    ]);
  });

  test("the missing-Terminate control passes only when the server recorded the EOF", () => {
    const unseen = { ...evidence(), pgLog: evidence().pgLog.filter(line => !line.includes("unexpected EOF")) };
    expect(failures(evaluate(run("pg", pgRows()), unseen))).toEqual(["pg-no-terminate-control: server did not record the missing Terminate"]);
    const reset = { ...unseen, pgLog: unseen.pgLog.concat([`2026-12-03 00:00:01.050 UTC [${controlPid}] LOG:  could not receive data from client: Connection reset by peer`]) };
    expect(failures(evaluate(run("pg", pgRows()), reset))).toEqual(["pg-no-terminate-control: server did not record the missing Terminate"]);
    expect(failures(evaluate(run("pg", replace(pgRows(), "pg-no-terminate-control", { pid: controlPid, closedWithoutTerminate: false })), evidence()))).toEqual(["pg-no-terminate-control: the guest did not close TLS without Terminate"]);
  });

  test("the idle row needs the target to see the guest's teardown", () => {
    const lingering = withFixture(events => events.filter(event => event.event !== "silent-eof"));
    expect(failures(evaluate(run("net", netRows()), lingering))).toEqual(["idle-timeout: target saw neither FIN nor close after the guest destroyed its socket"]);
  });

  test("cleanup fails on an open target connection, a live session, a canary accept or a missing probe", () => {
    expect(evaluateCleanup("websocket", { fixtureOpen: 0, pgSessions: 0, canaryAccepts: 0 }).every(verdict => verdict.pass)).toBe(true);
    const failed = evaluateCleanup("websocket", { fixtureOpen: 1, pgSessions: null, canaryAccepts: 2 }).filter(verdict => !verdict.pass).map(verdict => verdict.row);
    expect(failed).toEqual(["cleanup-fixture", "cleanup-pg", "denied-canary"]);
  });

  test("the server must stop on SIGTERM with exit 0 within grace and release both ports", () => {
    const clean = { runningAtStop: true, exitedWithinGrace: true, code: 0, signal: null, tcpReleased: true, udpReleased: true };
    const reasons = (shutdown: Parameters<typeof evaluateShutdown>[0]) => evaluateShutdown(shutdown).filter(verdict => !verdict.pass).map(verdict => verdict.reason);
    expect(reasons(clean)).toEqual([]);
    expect(reasons({ ...clean, code: 23 })).toEqual(["server exited with code 23 after SIGTERM"]);
    expect(reasons({ ...clean, exitedWithinGrace: false, code: null, signal: "SIGKILL" })).toEqual(["server did not exit within its SIGTERM grace and was killed"]);
    expect(reasons({ ...clean, runningAtStop: false })).toEqual(["server exited before the matrix stopped it"]);
    expect(reasons({ ...clean, udpReleased: false })).toEqual(["WebTransport UDP port still bound after shutdown"]);
    expect(reasons({ ...clean, tcpReleased: false })).toEqual(["relay TCP port still bound after shutdown"]);
    expect(reasons(null)).toEqual(["no shutdown record"]);
  });
});

describe("relay guest matrix arguments", () => {
  const inputs = ["--wasm", "/w/bun.wasm", "--pg-modules", "/w/pg/node_modules", "--output", "/w/out"];
  test("takes the server command after -- and requires its config placeholder", () => {
    const options = parseArguments(inputs.concat(["--", "waffle-relay", "serve", "--config", "{config}"]));
    expect(options.server).toEqual(["waffle-relay", "serve", "--config", "{config}"]);
    expect(options.carriers).toEqual(["websocket", "webtransport"]);
    expect(() => parseArguments(inputs.concat(["--", "waffle-relay"]))).toThrow("{config}");
    expect(() => parseArguments(inputs)).toThrow("{config}");
  });
  test("rejects relative paths and unknown carriers", () => {
    expect(() => parseArguments(["--wasm", "bun.wasm"].concat(inputs.slice(2), ["--", "{config}"]))).toThrow("absolute");
    expect(() => parseArguments(inputs.concat(["--carriers", "wisp", "--", "{config}"]))).toThrow("--carriers");
  });
});
