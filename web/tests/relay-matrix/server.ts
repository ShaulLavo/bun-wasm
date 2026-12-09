// Supervises the relay server under test: starts its command, waits for /readyz, keeps each output
// pipe as its own redacted text, and on stop sends SIGTERM and records how it exited and whether its
// TCP and WebTransport UDP listeners were released. A forced kill still cleans up, but its record
// fails qualification (see evaluateShutdown).
import { spawn } from "node:child_process";
import { createSocket } from "node:dgram";
import { createServer } from "node:net";
import type { RunSecrets } from "../../../tests/servers/tls.ts";
import type { Shutdown } from "./matrix.ts";

const LOG_LIMIT = 8 << 20;
const DIAGNOSTIC_LIMIT = 4000;

export interface ServerOptions {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly tcpPort: number;
  readonly udpPort: number;
  readonly secrets: RunSecrets;
  readonly graceMs?: number;
  readonly readyMs?: number;
}

export interface SupervisedServer {
  /** Resolves once /readyz answers; rejects with the redacted output tail if the server exits first. */
  ready(): Promise<void>;
  /** The server's stdout and stderr, each redacted on its own pipe before they are joined. */
  log(): string;
  /** The shutdown record, once the owner stopped the server. */
  shutdown(): Shutdown | null;
}

function tcpPortFree(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

function udpPortFree(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = createSocket("udp4");
    socket.once("error", () => { socket.close(); resolve(false); });
    socket.bind(port, "127.0.0.1", () => socket.close(() => resolve(true)));
  });
}

async function released(probe: () => Promise<boolean>): Promise<boolean> {
  for (let attempt = 0; attempt < 10; attempt++) {
    if (await probe()) return true;
    await Bun.sleep(100);
  }
  return false;
}

/**
 * Polls /readyz until it answers, or returns false once `exit` aborts because the server exited. The
 * abort cancels a request still in flight and the delay before the next one, and an answer that
 * arrives after the exit does not count.
 */
async function waitReady(port: number, readyMs: number, exit: AbortSignal): Promise<boolean> {
  const end = Date.now() + readyMs;
  while (Date.now() < end && !exit.aborted) {
    const body = await fetch(`http://127.0.0.1:${port}/readyz`, { signal: exit })
      .then(response => response.ok ? response.json() : undefined, () => undefined)
      .catch(() => undefined);
    if (exit.aborted) return false;
    if (body && Reflect.get(body, "webtransport") !== false) return true;
    await pause(250, exit);
  }
  if (exit.aborted) return false;
  throw new Error(`server on 127.0.0.1:${port} not ready within ${readyMs} ms`);
}

/** Waits `ms`, or less if `signal` aborts first. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

export function startServer(options: ServerOptions, owner: { add(close: () => Promise<void>): void }): SupervisedServer {
  // A secret split across two writes of one pipe is only whole within that pipe, so each pipe has its own tail.
  const pipes = { stdout: options.secrets.tail(LOG_LIMIT), stderr: options.secrets.tail(LOG_LIMIT) };
  const child = spawn(options.argv[0] ?? "", options.argv.slice(1), { stdio: ["ignore", "pipe", "pipe"], env: options.env });
  for (const name of ["stdout", "stderr"] as const) {
    child[name].setEncoding("utf8");
    child[name].on("data", (chunk: string) => pipes[name].write(chunk));
  }
  const log = () => `## stdout\n${pipes.stdout.read()}\n## stderr\n${pipes.stderr.read()}\n`;
  const exited = new Promise<{ code: number | null; signal: string | null }>(resolve => {
    child.once("error", () => resolve({ code: null, signal: "spawn-error" }));
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
  let record: Shutdown | null = null;
  // A failed spawn has no PID and is never signalled; only a started, still-running child is.
  const running = () => typeof child.pid === "number" && child.pid > 0 && child.exitCode === null && child.signalCode === null;
  owner.add(async () => {
    const runningAtStop = running();
    if (runningAtStop) child.kill("SIGTERM");
    const exit = await Promise.race([exited, Bun.sleep(options.graceMs ?? 15_000).then(() => undefined)]);
    if (!exit && running()) child.kill("SIGKILL");
    const final = exit ?? await exited;
    record = { runningAtStop, exitedWithinGrace: Boolean(exit), code: final.code, signal: final.signal,
      tcpReleased: await released(() => tcpPortFree(options.tcpPort)), udpReleased: await released(() => udpPortFree(options.udpPort)) };
  });
  const early = exited.then(async exit => {
    await Promise.race([closed, Bun.sleep(1000)]);
    const how = exit.code === null ? `signal ${String(exit.signal)}` : `code ${exit.code}`;
    throw new Error(`server exited with ${how} before it was ready; output tail:\n${log().slice(-DIAGNOSTIC_LIMIT)}`);
  });
  early.catch(() => {});
  // The poll stops with the server: it would otherwise run for the whole readiness window, calling
  // whatever global fetch a later test in this process has installed. The exit aborts a request in
  // flight, and from then on only `early` can settle readiness, with the exit and its output.
  const exit = new AbortController();
  void exited.then(() => exit.abort());
  const polled = waitReady(options.tcpPort, options.readyMs ?? 60_000, exit.signal).then(up => up ? undefined : early);
  const ready = Promise.race([early, polled]).then(() => undefined);
  ready.catch(() => {});
  return { ready: () => ready, log, shutdown: () => record };
}
