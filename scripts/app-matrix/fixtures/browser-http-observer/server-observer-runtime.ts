import { IncomingMessage, Server, ServerResponse } from "node:http";
import { markRegistered, record } from "./server-observer-state";

type Observation = { probe: string; events: number };
type PatchedGlobal = typeof globalThis & { __bunWasmBrowserServingHttpObserver?: boolean };
const observed = new WeakMap<ServerResponse, Observation>();
let requestEventCount = 0;

function constructorName(value: unknown): string {
  if (value === null) return "null";
  const type = typeof value;
  if (type !== "object" && type !== "function") return type;
  try {
    const constructor: unknown = Reflect.get(Object(value), "constructor");
    const name: unknown = Reflect.get(Object(constructor), "name");
    return typeof name === "string" ? name.slice(0, 80) : type;
  } catch {
    return "unavailable";
  }
}

function probeFromRequest(request: unknown): string | null {
  try {
    const headers: unknown = Reflect.get(Object(request), "headers");
    const probe: unknown = Reflect.get(Object(headers), "x-bun-writer-probe");
    return typeof probe === "string" && probe.length <= 80 ? probe : null;
  } catch {
    return null;
  }
}

function observeRequestEvent(request: unknown, response: unknown): void {
  const probe = probeFromRequest(request);
  if (!probe) return;
  if (requestEventCount++ >= 64) return;
  record(probe, "request-event", {
    requestConstructor: constructorName(request),
    responseConstructor: constructorName(response),
    requestIsIncomingMessage: request instanceof IncomingMessage,
    responseIsServerResponse: response instanceof ServerResponse,
  });
}

function observeResponse(response: ServerResponse, stage: string, details: Record<string, unknown> = {}): void {
  const state = observed.get(response);
  if (!state || state.events++ >= 32) return;
  record(state.probe, stage, {
    status: response.statusCode,
    headersSent: response.headersSent,
    finished: response.writableFinished,
    destroyed: response.destroyed,
    ...details,
  });
}

function receive(request: unknown, response: unknown): void {
  if (!(request instanceof IncomingMessage) || !(response instanceof ServerResponse)) return;
  const probe = request.headers["x-bun-writer-probe"];
  if (typeof probe !== "string" || probe.length > 80) return;
  observed.set(response, { probe, events: 0 });
  observeResponse(response, "request", { method: request.method, url: request.url });
  response.once("finish", () => observeResponse(response, "finish"));
  response.once("close", () => observeResponse(response, "response-close"));
  request.socket.once("close", hadError => observeResponse(response, "socket-close", { hadError }));
}

function payloadSize(value: unknown): Record<string, number> {
  if (typeof value === "string") return { characters: value.length };
  if (ArrayBuffer.isView(value)) return { bytes: value.byteLength };
  return {};
}

function invokeWriter(method: Function, response: ServerResponse, args: unknown[], name: string): unknown {
  observeResponse(response, `${name}:call`, name === "write" || name === "end" ? payloadSize(args[0]) : {});
  try {
    const result = Reflect.apply(method, response, args);
    observeResponse(response, `${name}:return`, {
      returnedReceiver: result === response,
      returnedBoolean: typeof result === "boolean" ? result : undefined,
    });
    return result;
  } catch (error) {
    observeResponse(response, `${name}:throw`, { error: String(error) });
    throw error;
  }
}

function writer<Method extends (this: ServerResponse, ...args: never[]) => unknown>(method: Method, name: string): Method {
  return new Proxy(method, {
    apply(target, receiver, args) {
      if (!(receiver instanceof ServerResponse) || !observed.has(receiver)) return Reflect.apply(target, receiver, args);
      return invokeWriter(target, receiver, args, name) as ReturnType<Method>;
    },
  });
}

function installHttpObserver(): void {
  const global = globalThis as PatchedGlobal;
  if (global.__bunWasmBrowserServingHttpObserver) return;
  global.__bunWasmBrowserServingHttpObserver = true;
  Server.prototype.emit = new Proxy(Server.prototype.emit, {
    apply(target, receiver, args) {
      if (args[0] === "request") {
        observeRequestEvent(args[1], args[2]);
        receive(args[1], args[2]);
      }
      return Reflect.apply(target, receiver, args);
    },
  });
  ServerResponse.prototype.writeHead = writer(ServerResponse.prototype.writeHead, "writeHead");
  ServerResponse.prototype.flushHeaders = writer(ServerResponse.prototype.flushHeaders, "flushHeaders");
  ServerResponse.prototype.write = writer(ServerResponse.prototype.write, "write");
  ServerResponse.prototype.end = writer(ServerResponse.prototype.end, "end");
}

export function register(): void {
  markRegistered();
  installHttpObserver();
}

