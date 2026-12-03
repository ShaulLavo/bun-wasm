// Target fixture for the relay guest matrix. Runs in the lab's fixture container under Bun with
// this directory mounted at /matrix and the lab certificates at /certs. Every observation the
// driver asserts on is one JSON line on stdout.
//
//   80, 443   HTTP and HTTPS: /bytes/N?seed=S, /redirect?seed=S, /upload (replies length and sha256)
//   8443      HTTPS with a certificate for another name
//   9         sink: logs byte count and sha256 at the client's FIN, then FINs back
//   13        silent: accepts and never sends; logs accept, the client's FIN (then FINs back) and close
//   16        control: replies {"open": N} with the open target connections, then closes
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { createServer, type Socket } from "node:net";
import { payload } from "./payload.ts";

const open = new Set<Socket>();
const log = (row: Record<string, unknown>) => process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), ...row })}\n`);

function track(socket: Socket): void {
  open.add(socket);
  socket.once("close", () => open.delete(socket));
  socket.on("error", () => socket.destroy());
}

function handler(port: number) {
  return (request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? "/", "http://fixture");
    const seed = Number(url.searchParams.get("seed") ?? 0) >>> 0;
    log({ event: "http", port, method: request.method, path: url.pathname, seed: url.searchParams.has("seed") ? seed : null, remotePort: request.socket.remotePort ?? null });
    if (url.pathname.startsWith("/bytes/")) {
      const body = payload(Number(url.pathname.slice(7)), seed);
      response.writeHead(200, { "content-type": "application/octet-stream", "content-length": body.byteLength });
      response.end(body);
      return;
    }
    if (url.pathname === "/redirect") {
      response.writeHead(302, { location: `https://fixture.internal.test/bytes/1000?seed=${seed}`, "content-length": 0 });
      response.end();
      return;
    }
    if (url.pathname === "/upload") return upload(request, response);
    response.writeHead(404, { "content-length": 0 });
    response.end();
  };
}

function upload(request: IncomingMessage, response: ServerResponse): void {
  const hash = createHash("sha256");
  let length = 0;
  request.on("data", (chunk: Buffer) => { length += chunk.byteLength; hash.update(chunk); });
  request.on("end", () => {
    const sha256 = hash.digest("hex");
    log({ event: "upload", length, sha256 });
    const body = JSON.stringify({ length, sha256 });
    response.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
    response.end(body);
  });
}

function listenHttp(server: HttpServer, port: number): void {
  server.on("connection", track);
  server.listen(port, "0.0.0.0");
}

function certificate(name: string) {
  return { cert: readFileSync(`/certs/${name}.crt`), key: readFileSync(`/certs/${name}.key`) };
}

function tcp(port: number, accept: (socket: Socket) => void): void {
  createServer({ allowHalfOpen: true }, socket => { track(socket); accept(socket); }).listen(port, "0.0.0.0");
}

listenHttp(createHttpServer(handler(80)), 80);
listenHttp(createHttpsServer(certificate("fixture"), handler(443)), 443);
listenHttp(createHttpsServer(certificate("wrong"), handler(8443)), 8443);
tcp(9, socket => {
  const hash = createHash("sha256");
  let bytes = 0;
  socket.on("data", (chunk: Buffer) => { bytes += chunk.byteLength; hash.update(chunk); });
  socket.on("end", () => { log({ event: "sink-eof", bytes, sha256: hash.digest("hex") }); socket.end(); });
  socket.on("close", () => log({ event: "sink-close", bytes }));
});
tcp(13, socket => {
  const remotePort = socket.remotePort;
  log({ event: "silent-accept", remotePort });
  socket.on("end", () => { log({ event: "silent-eof", remotePort }); socket.end(); });
  socket.on("close", () => log({ event: "silent-close", remotePort }));
});
createServer(socket => {
  socket.on("error", () => socket.destroy());
  socket.end(`${JSON.stringify({ open: open.size })}\n`);
}).listen(16, "0.0.0.0");
log({ event: "listening" });
