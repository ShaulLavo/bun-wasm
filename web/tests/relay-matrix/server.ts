// Supervises the relay server under test: starts its command, waits for /readyz, keeps its output
// only as redacted text, and on stop sends SIGTERM and records how it exited and whether its TCP
// and WebTransport UDP listeners were released. A forced kill still cleans up, but its record fails
// qualification (see evaluateShutdown).
import { spawn } from "node:child_process";
import { createSocket } from "node:dgram";
import { createServer } from "node:net";
import type { RunSecrets } from "../../../tests/servers/tls.ts";
import type { Shutdown } from "./matrix.ts";

const LOG_LIMIT = 16 << 20;

export interface ServerOptions {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly tcpPort: number;
  readonly udpPort: number;
  readonly secrets: RunSecrets;
  readonly signal: AbortSignal;
  readonly graceMs?: number;
  readonly readyMs?: number;
}

export interface SupervisedServer {
  /** The server's combined output, redacted as it arrived. */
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

async function waitReady(port: number, readyMs: number, signal: AbortSignal): Promise<true> {
  const end = Date.now() + readyMs;
  while (Date.now() < end) {
    signal.throwIfAborted();
    const body = await fetch(`http://127.0.0.1:${port}/readyz`).then(response => response.ok ? response.json() : undefined, () => undefined);
    if (body && Reflect.get(body, "webtransport") !== false) return true;
    await Bun.sleep(250);
  }
  throw new Error(`server on 127.0.0.1:${port} not ready within ${readyMs} ms`);
}

export async function startServer(options: ServerOptions, owner: { add(close: () => Promise<void>): void }): Promise<SupervisedServer> {
  options.signal.throwIfAborted();
  const output = options.secrets.tail(LOG_LIMIT);
  const child = spawn(options.argv[0] ?? "", options.argv.slice(1), { stdio: ["ignore", "pipe", "pipe"], env: options.env });
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => output.write(chunk));
  }
  const exited = new Promise<{ code: number | null; signal: string | null }>(resolve => {
    child.once("error", () => resolve({ code: null, signal: "spawn-error" }));
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  let record: Shutdown | null = null;
  owner.add(async () => {
    const runningAtStop = child.exitCode === null && child.signalCode === null;
    if (runningAtStop) child.kill("SIGTERM");
    const exit = await Promise.race([exited, Bun.sleep(options.graceMs ?? 15_000).then(() => undefined)]);
    if (!exit) child.kill("SIGKILL");
    const final = exit ?? await exited;
    record = { runningAtStop, exitedWithinGrace: Boolean(exit), code: final.code, signal: final.signal,
      tcpReleased: await released(() => tcpPortFree(options.tcpPort)), udpReleased: await released(() => udpPortFree(options.udpPort)) };
  });
  const ready = await Promise.race([exited.then(() => false), waitReady(options.tcpPort, options.readyMs ?? 60_000, options.signal)]);
  if (!ready) throw new Error("server exited before it was ready; see server.log");
  return { log: () => output.read(), shutdown: () => record };
}
