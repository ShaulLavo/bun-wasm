# Guest HTTPS client adapter

## Classification

This is a bun-wasm adapter, not a direct upstream patch. It is implemented in `crates/bunwasm-runtime/src/js/tls_http.ts` and `crates/bunwasm-runtime/src/js/tls_agent.ts`.

## Upstream and local source

The adapter follows the Node HTTPS contract represented by Bun paths `src/js/node/https.ts` and `src/js/node/http.ts` at Bun commit `9510e74152073d850a18758ca41114d8f214ffa6`. The local runtime keeps the existing HTTP/1.1 parser, request-body framing, response backpressure, abort handling, and Agent lifecycle in `net.js`.

## Local changes

The adapter normalizes secure requests to port 443, requires verified guest TLS by default, restricts ALPN to `http/1.1`, rejects Unix-socket fallback, and creates sockets only through the common `node:tls` connector. The Agent key includes the target name, trust and client-material identity, verification mode, identity callback, ALPN, and protocol range. Pool reuse requires an encrypted socket whose TLS handshake is complete.

The adapter does not call `hostFetch`, browser WebSocket, a relay, or a raw TCP fallback. Parent integration must route only Node HTTPS requests through this adapter and leave global `fetch` on its existing host capability path.

## Verification

`scripts/tls-https-source.test.ts` checks normalization, default verification, ALPN rejection, non-encrypted connector rejection, host-fetch exclusion, Agent policy partitioning, and secure-pool reuse. The native and browser fixtures are source-only until the parent wires the common TLS connector and runs the admitted guest qualification gates.
