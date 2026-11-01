# Guest TLS WebSocket adapter

## Classification

This file records a local adapter for the global WebSocket client. It is not a copy of an upstream Bun file.

## Upstream source

- Upstream project: Bun.
- Upstream path: `src/js/websocket.ts`.
- Upstream revision: the vendored WebSocket source is not present in this worktree. The adapter preserves the existing local RFC 6455 implementation at the task foundation.

## Local changes

`crates/bunwasm-runtime/src/js/websocket.ts` accepts `wss:` and `https:` inputs, applies secure port and host rules, validates per-client TLS options, and waits for the common guest TLS factory to report verified readiness before writing the HTTP Upgrade request. The existing parser, frame masking, close handling, buffering, and subprotocol checks remain in the same client.

`crates/bunwasm-runtime/src/js/websocket_types.d.ts` defines the narrow secure factory contract. The factory receives the host, port, normalized TLS options, and callbacks. Its `ready` callback receives a `WebSocketConnection` only after chain and identity verification. Its `cancel` method owns cancellation before that callback.

## Reasons

The global WebSocket client must use guest TLS for `wss:`. It must not use raw TCP, host fetch, page WebSocket APIs, or the relay WSS carrier as a fallback. The HTTP Upgrade must not send application bytes before certificate and identity checks complete. The adapter rejects ALPN selections other than HTTP/1.1 before sending the Upgrade request.

## Original adapters

- RFC 6455 framing, masking, close, and subprotocol behavior from the existing local `websocket.ts` implementation.
- The secure connection factory boundary is new local glue for the shared guest TLS client. It does not implement TLS or certificate verification.

## Verification scope

`scripts/tls-wss-source.test.ts` exercises the source through controlled secure-factory boundaries. It covers URL normalization, default ports, host and SNI identity, option validation, factory absence, verification failure, stale callbacks, ALPN rejection, Upgrade timing, accept hashes, fragmentation, subprotocols, and masking. Live WSS, browser, relay, certificate, and guest TLS qualification remain pending the common TLS connection and the live fixture gates.
