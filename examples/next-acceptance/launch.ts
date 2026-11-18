import { IncomingMessage, Server, ServerResponse } from "node:http";

type Observation = { probe: string; events: number };
const observed = new WeakMap<ServerResponse, Observation>();
let requestEventCount = 0;

function constructorName(value: unknown) {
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

function probeDetail(request: unknown) {
  try {
    const headers: unknown = Reflect.get(Object(request), "headers");
    const probe: unknown = Reflect.get(Object(headers), "x-bun-writer-probe");
    if (typeof probe === "string" && probe.length <= 80) return { probe };
    return { probeType: typeof probe };
  } catch {
    return { probeType: "unavailable" };
  }
}

function observeRequestEvent(request: unknown, response: unknown) {
  if (requestEventCount++ >= 64) return;
  const requestIsIncomingMessage = request instanceof IncomingMessage;
  const responseIsServerResponse = response instanceof ServerResponse;
  try {
    process.stderr.write("[guest-http] " + JSON.stringify({
      stage: "request-event", at: Date.now(), requestConstructor: constructorName(request), responseConstructor: constructorName(response),
      requestIsIncomingMessage, responseIsServerResponse, ...probeDetail(request),
    }) + "\n");
  } catch {}
}

function record(response: ServerResponse, stage: string, detail: object = {}) {
  const state = observed.get(response);
  if (!state || state.events++ >= 32) return;
  try { process.stderr.write("[guest-http] " + JSON.stringify({ probe: state.probe, stage, at: Date.now(), status: response.statusCode,
    headersSent: response.headersSent, finished: response.writableFinished, destroyed: response.destroyed, ...detail }) + "\n"); } catch {}
}

function receive(request: unknown, response: unknown) {
  if (!(request instanceof IncomingMessage) || !(response instanceof ServerResponse)) return;
  const probe = request.headers["x-bun-writer-probe"];
  if (typeof probe !== "string" || probe.length > 80) return;
  observed.set(response, { probe, events: 0 });
  record(response, "request", { method: request.method, url: request.url });
  response.once("finish", () => record(response, "finish"));
  response.once("close", () => record(response, "response-close"));
  request.socket.once("close", hadError => record(response, "socket-close", { hadError }));
}

Server.prototype.emit = new Proxy(Server.prototype.emit, {
  apply(target, receiver, args) {
    if (args[0] === "request") observeRequestEvent(args[1], args[2]);
    if (args[0] === "request") receive(args[1], args[2]);
    return Reflect.apply(target, receiver, args);
  },
});

function payloadSize(value: unknown) {
  if (typeof value === "string") return { characters: value.length };
  if (ArrayBuffer.isView(value)) return { bytes: value.byteLength };
  return {};
}

function writer<Method extends (this: ServerResponse, ...args: never[]) => unknown>(method: Method, name: string): Method {
  return new Proxy(method, {
    apply(target, receiver, args) {
      if (!(receiver instanceof ServerResponse) || !observed.has(receiver)) return Reflect.apply(target, receiver, args);
      return invoke(target, receiver, args, name);
    },
  });
}

function invoke(method: Function, response: ServerResponse, args: unknown[], name: string) {
  record(response, name + ":call", name === "write" || name === "end" ? payloadSize(args[0]) : {});
  try {
    const result = Reflect.apply(method, response, args);
    record(response, name + ":return", { returnedReceiver: result === response, returnedBoolean: typeof result === "boolean" ? result : undefined });
    return result;
  } catch (error) {
    record(response, name + ":throw", { error: String(error) });
    throw error;
  }
}

ServerResponse.prototype.writeHead = writer(ServerResponse.prototype.writeHead, "writeHead");
ServerResponse.prototype.flushHeaders = writer(ServerResponse.prototype.flushHeaders, "flushHeaders");
ServerResponse.prototype.write = writer(ServerResponse.prototype.write, "write");
ServerResponse.prototype.end = writer(ServerResponse.prototype.end, "end");
process.stderr.write("[guest-http] " + JSON.stringify({ stage: "installed", at: Date.now() }) + "\n");

import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

process.env.NEXT_TELEMETRY_DISABLED = "1";
process.argv[1] = resolve("node_modules/next/dist/bin/next");
await import(pathToFileURL(process.argv[1]).href);
