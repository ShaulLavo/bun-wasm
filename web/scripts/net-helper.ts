// Bun worker that plays the page's role for scripts/run.ts: it receives the guest's NetRequests,
// does real fetches with Bun's fetch, and serves each guest listener on an isolated real local port (the
// browser uses a service worker for that). The wasm runs on the main thread, blocked, so this has
// to be another thread.
import { NetHelper, type NetConnect } from "../src/net/helper";
import { NetNamespace } from "waffle/browser/net/helper";
import { createCliPreview } from "./cli-preview";
import type { NetRequest } from "../src/net/protocol";

declare const self: Worker;

type RelayInit = { endpoint: string; token: string; origin: string };
type Init = { type: "init"; ring: SharedArrayBuffer; relay?: RelayInit } | { type: "dispose" };

let helper: NetHelper | null = null;
let initialization: Promise<void> | undefined;
let namespace: NetNamespace | undefined;
let stopped = false;
let relay: { connect: NetConnect; close(): Promise<void> } | undefined;
const servers = new Map<number, ReturnType<typeof Bun.serve>>();
process.once("exit", () => { void dispose(); });

self.onmessage = (event: MessageEvent<Init | NetRequest>) => {
  const msg = event.data;
  if (msg.type === "init") {
    if (initialization) throw new Error("Network helper is already initialized");
    initialization = initialize(msg.ring, msg.relay).catch(reportWorkerError);
    return;
  }
  if (msg.type === "dispose") {
    void dispose().then(() => self.postMessage({ type: "disposed" })).catch(reportWorkerError);
    return;
  }
  if (helper) helper.handle(msg);
  else void initialization?.then(() => helper?.handle(msg)).catch(reportWorkerError);
};

function reportWorkerError(error: unknown): void {
  queueMicrotask(() => { throw error; });
}

async function initialize(ring: SharedArrayBuffer, relayInit?: RelayInit): Promise<void> {
  namespace = await NetNamespace.create(() => {
    if (stopped) throw new Error("Network helper is stopped");
  });
  if (stopped) return namespace.dispose();
  if (relayInit) {
    const [{ createRelayConnect }, { createNodeWebSocket }] = await Promise.all([
      import("waffle-relay"), import("waffle-relay/node"),
    ]);
    const client = createRelayConnect({
      endpoint: relayInit.endpoint,
      getToken: () => relayInit.token,
      carriers: ["websocket"],
      webSocket: createNodeWebSocket(relayInit.origin),
    });
    relay = client;
  }
  helper = new NetHelper(ring, namespace, { listening: serve, stopped: unserve }, relay?.connect);
}

async function dispose(): Promise<void> {
  if (stopped) return;
  stopped = true;
  try {
    helper?.dispose();
  } finally {
    try {
      namespace?.dispose();
    } finally {
      await relay?.close();
      relay = undefined;
    }
  }
}

function serve(port: number): void {
  if (!helper) return;
  try {
    const server = createCliPreview(port, helper);
    servers.set(port, server);
    if (process.stderr.isTTY) process.stderr.write(`[preview] ${server.url}\n`);
  } catch (err) {
    process.stderr.write(`[preview] port ${port}: ${String(err)}\n`);
  }
}

function unserve(port: number): void {
  servers.get(port)?.stop(true);
  servers.delete(port);
}
