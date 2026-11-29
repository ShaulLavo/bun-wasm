// Bun's network policy adapter. Generic I/O and ring handling belong to the runtime;
// only Bun's installer download cache is selected here.
import { NetHelper as RuntimeNetHelper, type NetNamespace, type NetHelperHooks } from "waffle/browser/net/helper";
import type { NetConnect } from "waffle/browser/net/outbound";
import { createInstallFetch, installFetch, markPackageFetchHeaders } from "./install-cache.js";
import type { PackageRequest, PackageRequestKind, PackageRewriteResult, PackageUrlRewriter } from "./package-fetch.js";

export type { ConnectionSink, NetFetch, NetHelperHooks, PreviewConnection, PreviewSink } from "waffle/browser/net/helper";
export type {
  PackageRequest as BunPackageRequest,
  PackageRequestKind as BunPackageRequestKind,
  PackageRewriteResult as BunPackageRewriteResult,
  PackageUrlRewriter as BunPackageUrlRewriter,
};

export class NetHelper extends RuntimeNetHelper {
  constructor(sab: SharedArrayBuffer, namespace: NetNamespace, hooks: NetHelperHooks = {}) {
    super(sab, installFetch, hooks, namespace);
  }
}

export type { RuntimeNetworkHelper } from "waffle";
import type { RuntimeNetwork, RuntimeNetworkHelper } from "waffle";
import type { NetFetch } from "waffle/browser/net/helper";
import type { NetRequest } from "waffle/browser/net/protocol";

export interface BunRelayOptions {
  readonly endpoint: string | URL;
  readonly getToken: () => string | Promise<string>;
  readonly carriers?: readonly ("webtransport" | "websocket")[];
  readonly windowBytes?: number;
  readonly connectTimeoutMs?: number;
  readonly onCarrier?: (carrier: "webtransport" | "websocket") => void;
}

export interface BunNetworkOptions {
  readonly fetch?: NetFetch;
  /**
   * Rewrites outbound `bun install` metadata and tarball URLs before the browser fetches them,
   * while keeping `bun-wasm`'s tarball cache and redirect checks intact. Return an absolute or
   * same-origin relative URL to route through a host proxy, or `null` / `undefined` to fetch
   * the original URL directly.
   */
  readonly rewritePackageUrl?: PackageUrlRewriter;
  readonly relay?: BunRelayOptions;
  readonly connect?: NetConnect;
  readonly pathScope?: Parameters<RuntimeNetwork["createHelper"]>[0]["pathScope"];
  /** A Bun process got its network helper, before it runs any guest code. */
  started?(helper: RuntimeNetworkHelper, process: BunProcessStart): void;
  listening?(port: number, helper: RuntimeNetworkHelper): void;
  stopped?(port: number, helper: RuntimeNetworkHelper): void;
}

/** What a Bun process was started with, so a host can tell which command a server belongs to. */
export interface BunProcessStart {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly pid: number;
  /** The job the process runs in, which a host can signal as a whole. */
  readonly job: number;
}

function tagPackageFetch(request: NetRequest, packagePolicyToken: string): NetRequest {
  if (request.type !== "fetch") return request;
  if (!("credentialPolicy" in request) || request.credentialPolicy !== "package") return request;
  return { ...request, headers: markPackageFetchHeaders(request.headers.slice(), packagePolicyToken) };
}

const BUNX_LEASE_PREFIX = "\0bunx-lease-";
const BUNX_LEASE_CHANNEL = "bun-wasm:bunx-leases";
const BUNX_BROADCAST_PROBE_MS = 100;
const UNIX_EADDRINUSE = 3;
const UNIX_EBADF = 8;
const UNIX_ECANCELED = 11;
const UNIX_ENOTSUP = 58;

interface BunxLeaseEntry {
  readonly release: () => void;
  readonly done: Promise<void>;
}

interface BunxLeaseState {
  disposed: boolean;
  readonly active: Map<number, BunxLeaseEntry>;
}

const packagePolicyTokens = new WeakMap<RuntimeNetworkHelper, string>();
const bunxLeaseStates = new WeakMap<RuntimeNetworkHelper, BunxLeaseState>();
const localBunxLeases = new Set<string>();
const pendingLeaseProbes = new Map<string, () => void>();
let leaseChannel: BroadcastChannel | null = null;

function replySync(reply: SharedArrayBuffer, status: number, value = 0): void {
  const cells = new Int32Array(reply);
  Atomics.store(cells, 1, status);
  Atomics.store(cells, 2, value);
  Atomics.store(cells, 0, 1);
  Atomics.notify(cells, 0);
}

function ensureLeaseChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel !== "function") return null;
  if (leaseChannel) return leaseChannel;
  const channel = new BroadcastChannel(BUNX_LEASE_CHANNEL);
  channel.onmessage = (event: MessageEvent<unknown>) => {
    const data = event.data;
    if (!data || typeof data !== "object" || !("type" in data) || !("name" in data) || !("nonce" in data)) return;
    if (typeof data.name !== "string" || typeof data.nonce !== "string") return;
    if (data.type === "ping" && localBunxLeases.has(data.name)) {
      channel.postMessage({ type: "alive", name: data.name, nonce: data.nonce });
      return;
    }
    if (data.type === "alive") pendingLeaseProbes.get(data.nonce)?.();
  };
  leaseChannel = channel;
  return channel;
}

function maybeCloseLeaseChannel(): void {
  if (!leaseChannel || localBunxLeases.size > 0 || pendingLeaseProbes.size > 0) return;
  leaseChannel.close();
  leaseChannel = null;
}

function probeLeaseViaBroadcast(lockName: string): Promise<boolean> {
  if (localBunxLeases.has(lockName)) return Promise.resolve(true);
  const channel = ensureLeaseChannel();
  if (!channel) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const nonce = crypto.randomUUID();
    const finish = (alive: boolean) => {
      if (!pendingLeaseProbes.delete(nonce)) return;
      clearTimeout(timer);
      maybeCloseLeaseChannel();
      resolve(alive);
    };
    const timer = setTimeout(() => finish(false), BUNX_BROADCAST_PROBE_MS);
    pendingLeaseProbes.set(nonce, () => finish(true));
    channel.postMessage({ type: "ping", name: lockName, nonce });
  });
}

function releaseBunxLeases(state: BunxLeaseState): void {
  state.disposed = true;
  for (const entry of state.active.values()) entry.release();
  state.active.clear();
}

function completeDeadProbe(state: BunxLeaseState, id: number, reply: SharedArrayBuffer): void {
  if (state.disposed) {
    replySync(reply, -1, UNIX_EBADF);
    return;
  }
  state.active.set(id, { release: () => {}, done: Promise.resolve() });
  replySync(reply, 0, 0);
}

function handleBunxLeaseProbe(state: BunxLeaseState, id: number, lockName: string, reply: SharedArrayBuffer): void {
  if (localBunxLeases.has(lockName)) {
    replySync(reply, -1, UNIX_EADDRINUSE);
    return;
  }
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  const finishBroadcastProbe = () => {
    void probeLeaseViaBroadcast(lockName).then((alive) => {
      if (alive) {
        replySync(reply, -1, UNIX_EADDRINUSE);
        return;
      }
      completeDeadProbe(state, id, reply);
    }, () => replySync(reply, -1, UNIX_ECANCELED));
  };
  if (!locks) {
    if (typeof BroadcastChannel !== "function") {
      replySync(reply, -1, UNIX_ENOTSUP);
      return;
    }
    finishBroadcastProbe();
    return;
  }
  void locks.request(lockName, { ifAvailable: true }, (lock) => {
    if (!lock) {
      replySync(reply, -1, UNIX_EADDRINUSE);
      return;
    }
    finishBroadcastProbe();
  }).catch(() => replySync(reply, -1, UNIX_ECANCELED));
}

function handleBunxLeaseAcquire(state: BunxLeaseState, id: number, lockName: string, reply: SharedArrayBuffer): void {
  if (localBunxLeases.has(lockName)) {
    replySync(reply, -1, UNIX_EADDRINUSE);
    return;
  }
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (!locks) {
    if (typeof BroadcastChannel !== "function") {
      replySync(reply, -1, UNIX_ENOTSUP);
      return;
    }
    localBunxLeases.add(lockName);
    ensureLeaseChannel();
    state.active.set(id, {
      release: () => {
        localBunxLeases.delete(lockName);
        maybeCloseLeaseChannel();
      },
      done: Promise.resolve(),
    });
    replySync(reply, 0, 0);
    return;
  }
  let releaseLock!: () => void;
  const held = new Promise<void>(resolve => { releaseLock = resolve; });
  let markDone!: () => void;
  const done = new Promise<void>(resolve => { markDone = resolve; });
  let replied = false;
  void locks.request(lockName, { ifAvailable: true }, (lock) => {
    if (!lock) {
      replied = true;
      replySync(reply, -1, UNIX_EADDRINUSE);
      return;
    }
    if (state.disposed) {
      replied = true;
      replySync(reply, -1, UNIX_EBADF);
      return;
    }
    localBunxLeases.add(lockName);
    ensureLeaseChannel();
    state.active.set(id, {
      release: () => {
        localBunxLeases.delete(lockName);
        maybeCloseLeaseChannel();
        releaseLock();
      },
      done,
    });
    replied = true;
    replySync(reply, 0, 0);
    return held;
  }).catch(() => {
    if (!replied) replySync(reply, -1, UNIX_ECANCELED);
  }).finally(markDone);
}

function handleBunxLeaseListen(
  state: BunxLeaseState,
  id: number,
  path: string,
  probeOnly: boolean,
  reply: SharedArrayBuffer,
): void {
  if (state.disposed || state.active.has(id)) {
    replySync(reply, -1, UNIX_EBADF);
    return;
  }
  const lockName = `bun-wasm:${path.slice(1)}`;
  if (probeOnly) {
    handleBunxLeaseProbe(state, id, lockName, reply);
    return;
  }
  handleBunxLeaseAcquire(state, id, lockName, reply);
}

function handleBunxLeaseClose(state: BunxLeaseState, id: number, reply: SharedArrayBuffer): boolean {
  const entry = state.active.get(id);
  if (!entry) return false;
  state.active.delete(id);
  entry.release();
  void entry.done.finally(() => replySync(reply, 0, 0));
  return true;
}

export function createBunNetworkHelper(
  network: RuntimeNetwork,
  ring: SharedArrayBuffer,
  options: BunNetworkOptions = {},
): RuntimeNetworkHelper {
  const packagePolicyToken = options.rewritePackageUrl || !options.fetch ? crypto.randomUUID() : undefined;
  const fetch = packagePolicyToken !== undefined
    ? createInstallFetch({ fetch: options.fetch, rewritePackageUrl: options.rewritePackageUrl, packagePolicyToken })
    : options.fetch!;
  const listening = options.listening;
  const stopped = options.stopped;
  const helper = network.createHelper({ ring, fetch, connect: options.connect, pathScope: options.pathScope, hooks: {
    listening: port => listening?.(port, helper),
    stopped: port => stopped?.(port, helper),
  } });
  bunxLeaseStates.set(helper, { disposed: false, active: new Map() });
  if (packagePolicyToken !== undefined) packagePolicyTokens.set(helper, packagePolicyToken);
  return helper;
}

/** Releases cross-tab bunx leases held for `helper`, then disposes Waffle's network helper. */
export function disposeBunNetworkHelper(helper: RuntimeNetworkHelper): void {
  const state = bunxLeaseStates.get(helper);
  if (state) releaseBunxLeases(state);
  helper.dispose();
}

function isNetRequest(value: unknown): value is NetRequest {
  if (!value || typeof value !== "object" || !("type" in value) || !("id" in value)) return false;
  if (!Number.isSafeInteger(value.id) || typeof value.id !== "number" || value.id < 1) return false;
  switch (value.type) {
    case "unix-listen": return validPath(value) && "unlinkOnClose" in value && typeof value.unlinkOnClose === "boolean" && validReply(value);
    case "unix-connect": return validPath(value) && validReply(value);
    case "unix-close": return validReply(value);
    case "tcp-listen":
      return "host" in value && typeof value.host === "string" && validPort(value) && validReply(value);
    case "tcp-connect": return validPort(value) && validReply(value);
    case "tcp-write": return validReply(value) && "data" in value && value.data instanceof Uint8Array;
    case "listen": return "host" in value && typeof value.host === "string" && validPort(value);
    case "write": return "data" in value && value.data instanceof Uint8Array;
    case "tcp-accept": return "listener" in value && Number.isSafeInteger(value.listener);
    case "ack":
    case "tcp-read": return "bytes" in value && typeof value.bytes === "number" && Number.isSafeInteger(value.bytes) && value.bytes >= 0;
    case "close":
    case "shutdown": return true;
    case "fetch": return validFetch(value);
    case "lookup": return validLookup(value);
    default: return false;
  }
}
const validPath = (value: object): boolean => "path" in value && typeof value.path === "string";
const validPort = (value: object): boolean => "port" in value && typeof value.port === "number" && Number.isInteger(value.port) && value.port >= 0 && value.port <= 65535;
const validReply = (value: object): boolean => "reply" in value && value.reply instanceof SharedArrayBuffer && value.reply.byteLength === 12;
function validLookup(value: object): boolean {
  if (!("hostname" in value) || typeof value.hostname !== "string" || !("options" in value)) return false;
  const options = value.options;
  if (!options || typeof options !== "object") return false;
  const family = "family" in options ? options.family : undefined;
  const hints = "hints" in options ? options.hints : undefined;
  return (family === undefined || family === 0 || family === 4 || family === 6)
    && (hints === undefined || typeof hints === "number" && Number.isSafeInteger(hints));
}
function validFetch(value: object): boolean {
  if (!("method" in value) || typeof value.method !== "string" || !("url" in value) || typeof value.url !== "string") return false;
  if (!("body" in value) || value.body !== null && !(value.body instanceof Uint8Array)) return false;
  if (!("redirect" in value) || typeof value.redirect !== "string" || !["error", "follow", "manual"].includes(value.redirect)) return false;
  if ("credentialPolicy" in value && value.credentialPolicy !== undefined && value.credentialPolicy !== "package") return false;
  return "headers" in value && Array.isArray(value.headers) && value.headers.every(header => Array.isArray(header) && header.length === 2 && header.every(part => typeof part === "string"));
}

export function dispatchBunNetwork(helper: RuntimeNetworkHelper, message: unknown): void {
  if (!message || typeof message !== "object" || !("type" in message) || message.type !== "net") return;
  if (!("req" in message) || !isNetRequest(message.req)) throw new TypeError("Invalid Bun network request");
  const req = message.req;
  const leases = bunxLeaseStates.get(helper);
  if (leases && req.type === "unix-listen" && req.path.startsWith(BUNX_LEASE_PREFIX)) {
    handleBunxLeaseListen(leases, req.id, req.path, req.unlinkOnClose, req.reply);
    return;
  }
  if (leases && req.type === "unix-close" && handleBunxLeaseClose(leases, req.id, req.reply)) return;
  const token = packagePolicyTokens.get(helper);
  helper.handle(token === undefined ? req : tagPackageFetch(req, token));
}
