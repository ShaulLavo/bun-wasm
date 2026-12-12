// Networking over the bun_wasm host ABI (docs/host-abi.md): fetch, Bun.serve,
// node:http and node:net. Only loaded when the host provides the slots.
//
// Everything here is non-blocking. Operations that must wait register a
// "waiter" with a step() function; the Rust event loop calls pumpIo() (which
// runs every waiter's step once) whenever the host's poll() reports news, and
// keeps the process alive while ioPending() is non-zero.
(function (internal) {
  "use strict";
  const { Boolean } = internal.primordials;
  const native = internal.native;
  const caps = native.hostCaps;
  const { Request, Response, Headers } = internal.web;

  const AGAIN = -2;

  // --- I/O core -------------------------------------------------------------

  // Waiters: { step(): boolean (true = done), ref: boolean, fail(err), permanent?: boolean }.
  // Filesystem watches stay in their own set so pumpIo never sorts or scans them while idle.
  const waiters = new Set();
  const watchWaiters = new Set();

  function addWaiter(waiter) {
    if (waiter.ref === undefined) waiter.ref = true;
    (waiter.watch === true ? watchWaiters : waiters).add(waiter);
    // A host-owned event loop (engine-host) steps waiters only when woken.
    if (internal.markIoDirty) internal.markIoDirty();
    if (native.wake) native.wake(0);
    return waiter;
  }

  function removeWaiter(waiter) {
    if (waiter.watch === true) watchWaiters.delete(waiter);
    else waiters.delete(waiter);
  }

  function cancelIoWaiters() {
    for (const waiter of Array.from(watchWaiters)) {
      if (waiter.cancel) waiter.cancel();
    }
    for (const waiter of Array.from(waiters)) {
      if (waiter.cancel) waiter.cancel();
    }
  }

  internal.addIoWaiter = addWaiter;
  internal.removeIoWaiter = removeWaiter;
  internal.cancelIoWaiters = cancelIoWaiters;

  internal.ioPending = function ioPending() {
    let n = 0;
    for (const w of watchWaiters) if (w.ref) n++;
    for (const w of waiters) if (w.ref) n++;
    return n;
  };

  // Sleeps in procPoll when every referenced waiter names what it waits on (runtime_proc
  // descriptors and children); returns false when the caller should use the host poll instead.
  internal.ioWait = function ioWait(timeout) {
    for (const waiter of watchWaiters) if (waiter.ref) return false;
    const watched = [];
    for (const waiter of waiters) {
      if (!waiter.ref) continue;
      const subscriptions = waiter.subscriptions && waiter.subscriptions();
      if (!subscriptions || !subscriptions.length) return false;
      watched.push(subscriptions);
    }
    if (!watched.length) return false;
    return typeof native.procPoll(internal.concatBytes(watched), timeout) !== "number";
  };

  // Run each waiter once; returns whether anything made progress. Filesystem watches step
  // first: a socket step can run a request handler synchronously, so a change already
  // readable this turn reaches its listeners, and queues their deferred work, ahead of it.
  const pumpIo = internal.require("io_pump");
  internal.pumpIo = (force) => {
    if (internal.ioBeginPump && !internal.ioBeginPump(force)) return false;
    let progressed = false;
    try {
      progressed = pumpIo(waiters, watchWaiters);
      return progressed;
    } finally {
      if (internal.ioEndPump) internal.ioEndPump(progressed);
    }
  };

  function hostError(handle, fallback) {
    const text = native.hostError(handle);
    let info = { name: "Error", message: fallback || "network error" };
    if (typeof text === "string") {
      try {
        info = JSON.parse(text);
      } catch {
        info = { name: "Error", message: text };
      }
    }
    const Ctor = info.name === "TypeError" ? TypeError : Error;
    const err = new Ctor(info.message);
    if (info.code) err.code = info.code;
    if (info.syscall) err.syscall = info.syscall;
    if (info.errno !== undefined) err.errno = info.errno;
    if (info.hostname) err.hostname = info.hostname;
    if (info.name && info.name !== "TypeError" && info.name !== "Error") err.name = info.name;
    return err;
  }

  // --- fetch ----------------------------------------------------------------

  function requestBody(req, signal) {
    return internal.require("fetch_lifetime").requestBody(req, signal);
  }

  // Promise of the response head JSON for a fetch handle.
  function waitHead(handle, signal, close) {
    return internal.require("fetch_lifetime").waitHead({
      signal, close,
      read: () => native.hostFetchHead(handle),
      error: () => hostError(handle, "fetch failed"),
      add: addWaiter,
      remove: (waiter) => waiters.delete(waiter),
    });
  }

  // Readable stream over a host handle's bytes (fetch bodies, sockets).
  function handleStream(handle, onEnd, signal) {
    return internal.require("fetch_body").stream({
      handle, onEnd, signal, read: native.hostRead, error: hostError, addWaiter, again: AGAIN,
    });
  }

  // fetch(request, init) sends the request's own body unless init gives one, as Bun does: the
  // request's body ends used, where new Request(request, init) would leave it a copy.
  function requestToSend(input, init) {
    if (!(input instanceof Request)) return new Request(input, init);
    if (Object.keys(init).length === 0) return input;
    if ("body" in init) return new Request(input, init);
    const req = new Request(input, Object.assign({}, init, { body: null }));
    for (const key of ["_body", "_stream", "_blob", "_bodyType", "_servedType"]) req[key] = input[key];
    if (input._body !== null || input._blob) input._bodyUsed = true;
    return req;
  }

  // `target` is where to send it when that differs from the request's URL (a host:port
  // without a scheme goes over http).
  async function fetch(input, init = {}, target = undefined) {
    const req = requestToSend(input, init);
    // A null init.signal detaches from the request's signal, as in Bun.
    const signal = "signal" in init ? init.signal : req.signal;
    if (signal && signal.aborted) throw signal.reason;
    const headers = Array.from(req.headers);
    // Like Bun, identify as Bun unless the caller set a user agent.
    if (!req.headers.has("user-agent")) headers.push(["user-agent", `Bun/${native.platformInfo.version}`]);
    const meta = JSON.stringify({
      method: req.method,
      url: target || req.url,
      headers,
      redirect: init.redirect || req.redirect || "follow",
    });
    const lifetime = internal.require("fetch_lifetime");
    // A host with fetch_stream gets a stream body as it is produced; others take it whole.
    const upload = caps.fetch_stream ? lifetime.uploadStream(req) : null;
    // A streamed request starts on the next turn, as Bun's does: an abort in this turn sends
    // nothing, and until then the stream stays unlocked. A buffered one waits for its body.
    const bytes = upload ? await new Promise(resolve => internal.realTimers.setImmediate(() => resolve(null))) : await requestBody(req, signal);
    if (signal && signal.aborted) throw signal.reason;
    const reader = upload ? lifetime.lockUpload(req, upload) : null;
    const handle = reader ? native.hostFetchStream(meta) : native.hostFetch(meta, bytes);
    if (handle < 0) {
      if (reader) void reader.cancel(undefined).catch(() => {});
      throw hostError(0, "fetch failed");
    }
    let closed = false;
    let onAbort;
    const closeHandle = () => {
      if (!closed) native.hostClose(handle);
      closed = true;
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    };
    onAbort = closeHandle;
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    const headPromise = waitHead(handle, signal, closeHandle);
    let head;
    if (reader) {
      // The body stream's own failure rejects the fetch; the request is closed by then.
      const sending = lifetime.sendBody({
        handle, reader, signal, write: native.hostWrite, end: native.hostShutdown, close: closeHandle,
        add: addWaiter, remove: removeWaiter, again: AGAIN,
      });
      const failed = sending.then(() => new Promise(() => {}));
      headPromise.catch(() => {});
      failed.catch(() => {});
      head = await Promise.race([headPromise, failed]);
    } else head = await headPromise;
    if (signal && signal.aborted) throw signal.reason;
    // A final response with a null body status (204, 205, 304) or to a HEAD request has no body, whatever followed the head.
    const nullBody = req.method === "HEAD" || head.status === 204 || head.status === 205 || head.status === 304;
    const body = nullBody ? null : internal.require("body_streams").markNetwork(internal.require("compression_streams").decode(handleStream(handle, closeHandle, signal), head.bodyEncoding));
    if (nullBody) closeHandle();
    const res = new Response(body, {
      status: head.status >= 200 && head.status <= 599 ? head.status : 200,
      statusText: head.statusText || "",
      headers: head.headers,
    });
    // Bun keeps a scheme-less "host:port/path" as the response's URL.
    Response._setNetwork(res, target && !head.redirected ? req.url : head.url || req.url, Boolean(head.redirected));
    return res;
  }

  // --- HTTP/1.1 over byte streams ---------------------------------------------

  const STATUS_TEXT = {
    100: "Continue", 101: "Switching Protocols", 200: "OK", 201: "Created", 202: "Accepted", 204: "No Content",
    206: "Partial Content", 301: "Moved Permanently", 302: "Found", 303: "See Other", 304: "Not Modified",
    307: "Temporary Redirect", 308: "Permanent Redirect", 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden",
    404: "Not Found", 405: "Method Not Allowed", 409: "Conflict", 413: "Payload Too Large", 418: "I'm a Teapot",
    422: "Unprocessable Entity", 429: "Too Many Requests", 500: "Internal Server Error", 501: "Not Implemented",
    502: "Bad Gateway", 503: "Service Unavailable", 504: "Gateway Timeout",
  };
  internal.httpStatusText = STATUS_TEXT;

  const { validateHeaderName, validateHeaderValue, validateMethod, validatePath, validateStatus, outgoingHeaders } = internal.require("http_common");
  const encoder = new TextEncoder();
  const latin1 = (bytes) => native.latin1Decode(bytes);

  function indexOfCrlfCrlf(bytes, from) {
    for (let i = Math.max(0, from - 3); i + 3 < bytes.length; i++) {
      if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) return i;
    }
    return -1;
  }

  // Parse one request head from `bytes`; null if incomplete.
  function parseHead(bytes) {
    const end = indexOfCrlfCrlf(bytes, 0);
    if (end < 0) return null;
    const lines = latin1(bytes.subarray(0, end)).split("\r\n");
    const [method, target, version] = lines[0].split(" ");
    if (!method || !target || !/^HTTP\/1\.[01]$/.test(version || "")) throw new Error("bad request line");
    const headers = [];
    for (const line of lines.slice(1)) {
      const colon = line.indexOf(":");
      if (colon <= 0) continue;
      headers.push([line.slice(0, colon).trim(), line.slice(colon + 1).trim()]);
    }
    return { method, target, version, headers, headLength: end + 4 };
  }

  function header(headers, name) {
    const lower = name.toLowerCase();
    const hit = headers.find(([k]) => k.toLowerCase() === lower);
    return hit ? hit[1] : undefined;
  }

  // Decode a chunked body starting at `offset`; null if incomplete, else
  // { body, length } where length counts the consumed bytes.
  function parseChunked(bytes, offset) {
    const parts = [];
    let pos = offset;
    for (;;) {
      let lineEnd = -1;
      for (let i = pos; i + 1 < bytes.length; i++) {
        if (bytes[i] === 13 && bytes[i + 1] === 10) {
          lineEnd = i;
          break;
        }
      }
      if (lineEnd < 0) return null;
      const size = parseInt(latin1(bytes.subarray(pos, lineEnd)), 16);
      if (Number.isNaN(size)) throw new Error("bad chunk size");
      pos = lineEnd + 2;
      if (size === 0) {
        const trailerEnd = indexOfCrlfCrlf(bytes, pos - 2);
        if (trailerEnd < 0) return null;
        const trailers = latin1(bytes.subarray(pos, trailerEnd + 2)).split("\r\n").filter(Boolean).map(line => {
          const colon = line.indexOf(":");
          return [line.slice(0, colon), line.slice(colon + 1).trim()];
        });
        return { body: internal.concatBytes(parts), length: trailerEnd + 4 - offset, trailers };
      }
      if (pos + size + 2 > bytes.length) return null;
      parts.push(bytes.subarray(pos, pos + size));
      pos += size + 2;
    }
  }

  // Parse a complete request (head + body) from a buffer; null if more bytes
  // are needed.
  function parseRequest(bytes) {
    const head = parseHead(bytes);
    if (!head) return null;
    const transferEncoding = (header(head.headers, "transfer-encoding") || "").toLowerCase();
    if (transferEncoding.includes("chunked")) {
      const chunked = parseChunked(bytes, head.headLength);
      if (!chunked) return null;
      return Object.assign(head, { body: chunked.body, chunked: true, length: head.headLength + chunked.length, trailers: chunked.trailers });
    }
    const contentLength = Number(header(head.headers, "content-length") || 0);
    if (bytes.length < head.headLength + contentLength) return null;
    const body = bytes.slice(head.headLength, head.headLength + contentLength);
    return Object.assign(head, { body, length: head.headLength + contentLength });
  }

  function wantsKeepAlive(request) {
    const connection = (header(request.headers, "connection") || "").toLowerCase();
    if (connection.includes("close")) return false;
    if (request.version === "HTTP/1.0") return connection.includes("keep-alive");
    return true;
  }

  function serializeHead(status, statusText, headerPairs) {
    let text = `HTTP/1.1 ${status} ${statusText === undefined ? STATUS_TEXT[status] || "unknown" : statusText}\r\n`;
    for (const [k, v] of headerPairs) text += `${k}: ${v}\r\n`;
    return internal.require("buffer").Buffer.from(text + "\r\n", "latin1");
  }

  // --- connections ------------------------------------------------------------

  // A host connection handle with buffered, non-blocking reads and writes.
  class Connection {
    constructor(handle) {
      this.handle = handle;
      this.queue = [];
      this.closing = false;
      this.closed = false;
      this.readEnded = false;
      this.onData = null;
      this.onEnd = null;
      this.onError = null;
      this.reading = false;
      this.writer = null;
      this.ownership = internal.require("tls_transport").track(this);
    }
    get bufferedAmount() { return this.queue.reduce((size, item) => size + item.bytes.length, 0); }
    startReading() {
      if (this.reading || this.closed) return;
      this.reading = true;
      const epoch = this.ownership.state.epoch;
      const context = native.getAsyncContext();
      this.reader = addWaiter({
        step: () => this.ownership.valid(epoch) ? internal.runInContext(context, this.pumpRead, this, []) : true,
        fail: (err) => this.fail(err),
        ref: this.referenced !== false,
      });
    }
    finishRead(chunk) {
      this.reading = false;
      if (chunk === 0) {
        this.readEnded = true;
        this.onEnd?.();
        return true;
      }
      this.fail(hostError(this.handle, "connection error"));
      return true;
    }
    pumpRead() {
      if (this.closed) return true;
      const epoch = this.ownership.state.epoch;
      let progressed = false;
      let bytes = 0;
      for (let operations = 0; operations < 32 && bytes < 262144; operations++) {
        if (!this.ownership.valid(epoch)) return true;
        if (this.canRead && !this.canRead()) return progressed ? "progress" : false;
        const chunk = native.hostRead(this.handle, this.readCapacity?.());
        if (chunk === AGAIN) return progressed ? "progress" : false;
        if (typeof chunk === "number") return this.finishRead(chunk);
        progressed = true;
        bytes += chunk.length;
        if (this.onData) this.ownership.dispatch(() => this.onData?.(chunk));
        if (this.closed || !this.ownership.valid(epoch)) return true;
      }
      if (internal.markIoDirty) internal.markIoDirty();
      if (native.wake) native.wake(0);
      return progressed ? "progress" : false;
    }
    write(bytes, callback) {
      if (this.closed || this.closing) {
        if (callback) internal.nextTick(() => callback(this._writeError || Object.assign(new Error("Connection is closed"), { code: "ERR_STREAM_DESTROYED" })));
        return;
      }
      this.queue.push({ bytes, callback });
      this.flush();
    }
    flush() {
      while (this.queue.length > 0) {
        const item = this.queue[0];
        const chunk = item.bytes;
        const n = native.hostWrite(this.handle, chunk);
        if (n === AGAIN) {
          this.waitWritable();
          return false;
        }
        if (n < 0) {
          this.fail(hostError(this.handle, "write failed"));
          return false;
        }
        if (n < chunk.length) item.bytes = chunk.subarray(n);
        else {
          this.queue.shift();
          if (item.callback) internal.nextTick(item.callback);
        }
      }
      if (this._shutdown && !this.writeEnded) {
        this.writeEnded = true;
        const result = native.hostShutdown(this.handle);
        if (result < 0) { this.fail(hostError(this.handle, "shutdown failed")); return false; }
        if (this._shutdownCallback) internal.nextTick(this._shutdownCallback);
      }
      if (this.closing) this.destroy();
      return true;
    }
    waitWritable() {
      if (this.writer) return;
      this.writer = addWaiter({ ref: this.referenced !== false, step: () => this.pumpWrite() });
    }
    pumpWrite() {
      if (this.closed) return true;
      const done = this.flush();
      if (!done && !this.closed) return false;
      this.writer = null;
      if (!this.closed && this.onDrain) this.onDrain();
      return true;
    }
    ref(value) {
      this.referenced = value;
      if (this.reader) this.reader.ref = value;
      if (this.writer) this.writer.ref = value;
    }
    shutdown(callback) {
      this._shutdown = true;
      this._shutdownCallback = callback;
      this.flush();
    }
    // Close after queued bytes are written.
    end() {
      this.closing = true;
      if (this.queue.length === 0) this.destroy();
    }
    destroy(err) {
      if (this.closed) return;
      this.closed = true;
      this.ownership.close();
      this._writeError = err || Object.assign(new Error("Connection is closed"), { code: "ERR_STREAM_DESTROYED" });
      this.reading = false;
      if (this.reader) waiters.delete(this.reader);
      if (this.writer) waiters.delete(this.writer);
      this.reader = this.writer = null;
      for (const item of this.queue.splice(0)) {
        if (item.callback) internal.nextTick(() => item.callback(this._writeError));
      }
      const final = this._shutdownCallback;
      this._shutdownCallback = null;
      if (final && !this.writeEnded) internal.nextTick(() => final(this._writeError));
      native.hostClose(this.handle);
      if (this.onClose) this.onClose();
    }
    fail(err) {
      try { if (this.onError) this.onError(err); }
      finally { this.destroy(err); }
    }
    peer() {
      const text = native.hostPeerAddr(this.handle);
      if (typeof text !== "string") return { address: "127.0.0.1", port: 0, family: "IPv4" };
      return JSON.parse(text);
    }
  }

  function listenOrThrow(hostname, port) {
    const handle = native.hostListen(internal.require("net_hostname")(hostname), port);
    if (handle >= 0) return handle;
    const err = hostError(0, `Failed to listen at ${hostname}`);
    if (err.code === "ENOTFOUND") err.hostname = hostname;
    if (err.code === "EADDRINUSE") {
      err.message = `Failed to start server. Is port ${port} in use?`;
      err.syscall = "listen";
    }
    throw err;
  }

  // Accept connections on a listener until stopped.
  function acceptLoop(listener, onConnection) {
    return addWaiter({
      step() {
        let progressed = false;
        for (;;) {
          const handle = native.hostAccept(listener);
          if (handle === AGAIN) return progressed ? "progress" : false;
          if (handle < 0) return progressed ? "progress" : false;
          progressed = true;
          onConnection(new Connection(handle));
        }
      },
    });
  }

  // Serve HTTP/1.1 requests on a connection, one at a time (keep-alive and
  // pipelining are supported; responses go out in request order).
  const UPGRADED = Symbol("websocket upgrade");

  // With `streamBodies` (Bun.serve), a request whose body is still arriving starts its handler
  // at once with a body stream (serve_request_body.ts); the next request waits for the body.
  // `maxBody` is Bun.serve's maxRequestBodySize: a Content-Length over it is answered with 413
  // before any handler runs. A chunked body that grows past it while the handler reads it, or
  // while it waits for the handler, fails those reads; once the handler has started, the
  // connection answers 413 (unless a response head already went out) and closes. Bytes that
  // arrive after the response, which are only dropped, do not count, as in Bun.
  function serveHttp(conn, handleRequest, startRequest, streamBodies, maxBody = Infinity) {
    let pending = null;
    let buffer = new Uint8Array(0);
    let busy = false;
    let ended = false;
    let upload = null;
    // The current request's body went over maxBody; `started` once its handler is running.
    let tooLarge = false;
    let started = false;
    const uploads = () => internal.require("serve_request_body");
    function startUpload() {
      const head = parseHead(buffer);
      if (!head) return null;
      const chunked = (header(head.headers, "transfer-encoding") || "").toLowerCase().includes("chunked");
      const length = Number(header(head.headers, "content-length") || 0);
      if (!chunked && !(length > 0)) return null;
      const onDemand = () => { if (internal.markIoDirty) internal.markIoDirty(); if (native.wake) native.wake(0); };
      const body = new (uploads().RequestUpload)(chunked, length, onDemand, maxBody);
      return Object.assign(head, { body: internal.require("body_streams").markNetwork(body.stream), streamed: true, chunked, trailers: [], length: buffer.length, upload: body, initial: buffer.subarray(head.headLength) });
    }
    function declaredTooLarge() {
      if (maxBody === Infinity || !buffer.length) return false;
      const head = parseHead(buffer);
      return Boolean(head) && Number(header(head.headers, "content-length") || 0) > maxBody;
    }
    // A chunked body that arrived whole but over maxBody fails when the handler reads it, as
    // in Bun; a handler that never reads it answers as usual.
    function capBuffered(request) {
      if (!request || !request.chunked || request.body.length <= maxBody) return request;
      const read = () => {
        tooLarge = true;
        answerTooLarge();
      };
      return Object.assign(request, { body: uploads().tooLargeBody(read), streamed: true });
    }
    // Bun writes the 413 only while no response has started; otherwise it just closes.
    function answerTooLarge() {
      if (!tooLarge || !started || conn.closed) return;
      if (busy && !conn.responded) conn.write(encoder.encode("HTTP/1.1 413 Payload Too Large\r\nConnection: close\r\n\r\n"));
      conn.end();
    }
    function feedUpload(bytes) {
      let rest;
      try {
        rest = upload.push(bytes);
      } catch (error) {
        failUpload();
        if (error instanceof uploads().TooLarge) {
          tooLarge = true;
          answerTooLarge();
          return;
        }
        // A malformed chunked body: Bun answers 400 unless the response already went out.
        if (busy && !conn.responded) conn.write(encoder.encode("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n"));
        conn.end();
        return;
      }
      if (rest === null) return;
      upload = null;
      buffer = rest;
      if (!busy) next();
    }
    function failUpload() {
      if (!upload) return;
      upload.abort();
      upload = null;
    }
    function next() {
      if (busy || upload || conn.closed) return;
      tooLarge = false;
      let request;
      try {
        if (startRequest && !pending && buffer.length) {
          const head = parseHead(buffer);
          if (head && header(head.headers, "expect")?.toLowerCase() === "100-continue") pending = startRequest(head, conn, wantsKeepAlive(head));
        }
        if (declaredTooLarge()) {
          conn.write(encoder.encode("HTTP/1.1 413 Request Entity Too Large\r\nConnection: close\r\n\r\n"));
          conn.end();
          return;
        }
        request = capBuffered(buffer.length ? parseRequest(buffer) : null);
        if (!request && streamBodies && buffer.length) request = startUpload();
      } catch {
        conn.write(encoder.encode("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"));
        conn.end();
        return;
      }
      if (!request) {
        if (ended) conn.end();
        return;
      }
      buffer = buffer.slice(request.length);
      busy = true;
      conn.busy = true;
      conn.responded = false;
      started = false;
      if (request.upload) {
        upload = request.upload;
        feedUpload(request.initial);
      }
      const keepAlive = wantsKeepAlive(request) && !ended;
      const active = pending;
      pending = null;
      if (active) active.receive(request.body, request.trailers);
      // Activation failures are caught below; a throw from the final step stays an unhandled rejection.
      void Promise.resolve()
        .then(() => {
          if (conn.closed) return false;
          const response = active ? active.response : handleRequest(request, conn, keepAlive);
          started = true;
          answerTooLarge();
          return response;
        })
        .catch((err) => {
          internal.printError(err);
          conn.write(encoder.encode("HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"));
          return false;
        })
        .then((stillOpen) => {
          if (stillOpen === UPGRADED) {
            conn.upgraded.activate(buffer);
            buffer = new Uint8Array(0);
            return;
          }
          busy = false;
          conn.busy = false;
          // The response went out before the body ended: as in Bun, the body is aborted and
          // the rest of it is read and dropped, so the connection can serve the next request.
          upload?.abort();
          if (stillOpen === false || !keepAlive || conn.serverClosing) {
            conn.end();
            return;
          }
          next();
        });
    }
    conn.onData = (chunk) => {
      if (upload) return feedUpload(chunk);
      buffer = buffer.length ? internal.concatBytes([buffer, chunk]) : chunk;
      next();
    };
    function endActive() {
      if (busy && !conn.upgraded) conn.end();
    }
    conn.onEnd = () => {
      ended = true;
      failUpload();
      if (busy) internal.realTimers.setImmediate(endActive);
      else next();
    };
    conn.onError = failUpload;
    if (streamBodies) {
      // Stop reading while the handler leaves a streamed body unread.
      conn.canRead = () => !upload || upload.wantsMore();
      const onClose = conn.onClose;
      conn.onClose = () => {
        failUpload();
        onClose?.();
      };
    }
    conn.startReading();
  }

  // --- Bun.serve --------------------------------------------------------------

  function compileRoutes(routes) {
    if (!routes) return [];
    return Object.keys(routes).map((pattern) => {
      const names = [];
      const source = pattern
        .split("/")
        .map((part) => {
          if (part === "*") return ".*";
          if (part.startsWith(":")) {
            names.push(part.slice(1));
            return "([^/]+)";
          }
          return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        })
        .join("/");
      return { pattern, names, regex: new RegExp(`^${source}$`), handler: routes[pattern] };
    });
  }

  function matchRoute(compiled, pathname, method) {
    pathname = pathname.replace(/^\/+/, "/");
    for (const route of compiled) {
      const m = route.regex.exec(pathname);
      if (!m) continue;
      let handler = route.handler;
      if (handler && typeof handler === "object" && !(handler instanceof Response) && !internal.require("html_server").isBundle(handler)) {
        handler = handler[method] || (method === "HEAD" ? handler.GET : undefined);
        if (!handler) continue;
      }
      const params = {};
      for (let i = 0; i < route.names.length; i++) params[route.names[i]] = decodeURIComponent(m[i + 1]);
      return { handler, params };
    }
    return null;
  }

  // Bun.serve ignores a Response's statusText and writes its own reason phrase.
  function bunStatusHead(status, _statusText, headerPairs) {
    return serializeHead(status, internal.require("serve_status_text").reason(status), headerPairs);
  }

  function writeResponse(conn, res, method, keepAlive) {
    // From here the response head is on its way, so serveHttp sends no 413 or 400 of its own.
    conn.responded = true;
    if (!(res instanceof Response)) {
      throw new TypeError(`Expected a Response object, but received '${internal.describe(res)}'`);
    }
    return internal.require("http_response").writeResponse(conn, res, method, keepAlive, bunStatusHead, internal.printError);
  }

  function errorResponse(err) {
    internal.printError(err);
    return new Response("Internal Server Error", { status: 500, headers: { "content-type": "text/plain;charset=utf-8" } });
  }

  // Bun.serve's maxRequestBodySize: a number, truncated and at least 0, or 128 MiB.
  function bodyLimit(value) {
    if (typeof value !== "number") return 128 * 1024 * 1024;
    return Math.max(0, Math.trunc(value) || 0);
  }

  function serve(options = {}) {
    if (internal.hotServers) return internal.hotServers.serve(options, createServer);
    return createServer(options);
  }

  function createServer(options = {}) {
    if (typeof options.fetch !== "function" && !options.routes) {
      throw new TypeError("Bun.serve expects a `fetch` function or `routes`");
    }
    const development = options.development;
    let developmentHtml = null;
    let websocket = options.websocket;
    let baseWebsocketHandlers = websocket;
    let websocketHandlers = websocket;
    if (websocket && !["message", "open", "ping", "pong"].some((name) => typeof websocket[name] === "function")) throw new TypeError("websocket requires a message, open, ping or pong handler");
    if (options.tls) throw new Error("Bun.serve TLS is not supported by this networking host");
    const htmlServer = internal.require("html_server");
    const ws = internal.require("websocket");
    const hostname = internal.require("net_hostname")(options.hostname || "0.0.0.0", true);
    const requested = options.port !== undefined ? Number(options.port) : Number(globalThis.process.env.BUN_PORT || globalThis.process.env.PORT || 3000);
    const listener = listenOrThrow(hostname, requested);
    const port = native.hostLocalPort(listener);
    const maxBody = bodyLimit(options.maxRequestBodySize);
    let fetchHandler = options.fetch;
    let errorHandler = options.error;
    let routes = compileRoutes(options.routes);
    websocket = htmlServer.websocket(routes, development, websocket);
    let pending = 0;
    let stopped = false;
    const connections = new Set();
    const displayHost = hostname === "0.0.0.0" || hostname === "::" ? "localhost" : hostname;
    const peers = new WeakMap();
    const requests = new WeakMap();
    const sockets = new Set();

    function publish(topic, data, exclude = null) {
      let sent = 0;
      for (const socket of sockets) {
        if (socket === exclude || !socket.isSubscribed(topic)) continue;
        sent += socket.send(data);
      }
      return sent;
    }

    const server = {
      port,
      hostname: displayHost,
      development: htmlServer.developmentEnabled(development),
      id: "",
      get url() {
        return new URL(`http://${displayHost}:${port}/`);
      },
      get pendingRequests() {
        return pending;
      },
      get pendingWebSockets() {
        return sockets.size;
      },
      requestIP(req) {
        return peers.get(req) || null;
      },
      fetch(input, init) {
        return Promise.resolve(fetchHandler.call(server, input instanceof Request ? input : new Request(input, init), server));
      },
      reload(next = {}) {
        if (next.fetch) fetchHandler = next.fetch;
        if (next.error || internal.hotServers && Object.prototype.hasOwnProperty.call(next, "error")) errorHandler = next.error;
        if (next.routes) {
          htmlServer.dispose(server);
          routes = compileRoutes(next.routes);
          htmlServer.attach(server, routes, development);
        }
        if (next.websocket) baseWebsocketHandlers = next.websocket;
        if (internal.hotServers && Object.prototype.hasOwnProperty.call(next, "development")) updateDevelopment(next.development);
        websocketHandlers = developmentHtml ? developmentHtml.websocket(baseWebsocketHandlers) : baseWebsocketHandlers;
        websocket = htmlServer.websocket(routes, development, websocketHandlers);
        return server;
      },
      stop(closeActive = false) {
        developmentHtml?.dispose();
        internal.hotServers?.close(server);
        if (!stopped) {
          stopped = true;
          waiters.delete(accepting);
          accepting = null;
          native.hostClose(listener);
          htmlServer.dispose(server);
          // Idle keep-alive connections close now; busy ones after their
          // response (they no longer keep alive once stopped).
        }
        for (const c of Array.from(connections)) if (closeActive || (!c.busy && !c.upgraded)) c.destroy();
        return Promise.resolve();
      },
      ref() {
        if (accepting) accepting.ref = true;
      },
      unref() {
        if (accepting) accepting.ref = false;
      },
      upgrade(req, upgradeOptions = {}) {
        const state = requests.get(req);
        if (!websocket || !state || state.conn.closed || state.conn.upgraded || stopped) return false;
        const key = req.headers.get("sec-websocket-key");
        const connection = req.headers.get("connection") || "";
        if (req.method !== "GET" || req.headers.get("upgrade")?.toLowerCase() !== "websocket" || !connection.toLowerCase().split(/\s*,\s*/).includes("upgrade")) return false;
        if (req.headers.get("sec-websocket-version") !== "13" || !/^[a-zA-Z0-9+/]{22}==$/.test(key || "") || internal.require("buffer").Buffer.from(key, "base64").length !== 16) return false;
        const headers = new Headers(upgradeOptions.headers);
        headers.set("upgrade", "websocket");
        headers.set("connection", "Upgrade");
        headers.set("sec-websocket-accept", ws.acceptKey(key));
        headers.delete("content-length");
        headers.delete("transfer-encoding");
        // Compression is never negotiated: this parser handles uncompressed frames.
        headers.delete("sec-websocket-extensions");
        const upgraded = ws.serverSocket(state.conn, () => websocket, upgradeOptions, (socket) => sockets.delete(socket), publish);
        state.conn.upgraded = upgraded;
        sockets.add(upgraded.socket);
        state.conn.write(serializeHead(101, "Switching Protocols", Array.from(headers)));
        return true;
      },
      publish(topic, data) { return publish(String(topic), data); },
      subscriberCount(topic) { return Array.from(sockets).filter((socket) => socket.isSubscribed(topic)).length; },
      [Symbol.dispose]() {
        // Forced stop settles synchronously and never rejects.
        void server.stop(true);
      },
    };

    function updateDevelopment(enabled) {
      if (enabled !== true || process.env.NODE_ENV === "production") {
        developmentHtml?.dispose();
        developmentHtml = null;
        return;
      }
      if (developmentHtml) return;
      developmentHtml = internal.hotServers.runControl(() => internal.require("dev_html").attach({ server, revisions: internal.hotServers.revisions(server) }));
    }

    function developmentRequest(request, conn, keepAlive) {
      if (!developmentHtml || !request.target.startsWith("/_bun/wasm-dev/")) return null;
      return internal.hotServers.runControl(() => {
        const host = header(request.headers, "host") || `${displayHost}:${port}`;
        const req = new Request(`http://${host}${request.target}`, { method: request.method, headers: request.headers });
        requests.set(req, { conn });
        try {
          const response = developmentHtml.respond(req);
          if (response) return internal.require("serve_request_lifetime").run(conn, () => writeResponse(conn, response, request.method, keepAlive && !stopped));
          if (developmentHtml.upgrade(req, server)) return Promise.resolve(UPGRADED);
          return internal.require("serve_request_lifetime").run(conn, () => writeResponse(conn, new Response("Not Found", { status: 404 }), request.method, keepAlive && !stopped));
        } finally {
          requests.delete(req);
        }
      });
    }

    function handleRequest(request, conn, keepAlive) {
      const control = developmentRequest(request, conn, keepAlive);
      if (control) return control.then(result => result === UPGRADED ? result : result && !stopped);
      if (internal.hotServers) return internal.require("hot_request").run(internal.hotServers, server, conn,
        (snapshot, releaseOnAbort) => runRequest(request, conn, keepAlive, snapshot, releaseOnAbort));
      return runRequest(request, conn, keepAlive, null, null);
    }

    async function runRequest(request, conn, keepAlive, snapshot, releaseOnAbort) {
      const host = header(request.headers, "host") || `${displayHost}:${port}`;
      const url = `http://${host}${request.target.startsWith("/") ? request.target : "/" + request.target}`;
      // As in Bun, a request without bytes (no body, Content-Length: 0) has a null body;
      // a chunked body has a stream even with no chunks.
      const hasBody = request.method !== "GET" && request.method !== "HEAD" && (request.streamed || request.chunked || request.body.length > 0);
      const result = await internal.require("serve_request_lifetime").run(conn, (signal) => {
        releaseOnAbort?.(signal);
        const req = new Request(url, { method: request.method, headers: request.headers, body: hasBody ? request.body : undefined, signal });
        return respondToRequest(request, conn, keepAlive, req, url, snapshot);
      });
      return result === UPGRADED ? result : result && !stopped;
    }

    async function respondToRequest(request, conn, keepAlive, req, url, snapshot) {
      const selectError = () => snapshot ? snapshot.error : errorHandler;
      if (req.signal.aborted) return false;
      let cookies;
      Object.defineProperty(req, "cookies", {
        get() { return cookies || (cookies = new (internal.require("cookie").CookieMap)(req.headers.get("cookie"))); },
        configurable: true,
      });
      const peer = conn.peer();
      peers.set(req, { address: peer.address, port: peer.port, family: peer.family });
      requests.set(req, { conn });
      pending++;
      let res;
      try {
        if (htmlServer.upgrade(req, server)) return UPGRADED;
        const route = matchRoute(routes, new URL(url).pathname, request.method);
        if (route && internal.require("html_server").isBundle(route.handler)) res = await internal.require("html_server").respond(route.handler, new URL(url).pathname, request.method, server);
        else if (route && route.handler instanceof Response) res = route.handler.clone();
        else if (route) {
          req.params = route.params;
          res = await route.handler.call(server, req, server);
        } else {
          res = await internal.require("html_server").asset(routes, new URL(url).pathname, request.method, server);
          if (!res) {
            const selectedFetch = snapshot ? snapshot.fetch : fetchHandler;
            res = selectedFetch ? await selectedFetch.call(server, req, server) : new Response("Not Found", { status: 404 });
          }
        }
      } catch (err) {
        const selectedError = selectError();
        res = selectedError ? await selectedError.call(server, err) : errorResponse(err);
      } finally {
        pending--;
        requests.delete(req);
      }
      if (conn.upgraded) return UPGRADED;
      if (res === undefined && selectError() === undefined) res = new Response("", { status: 404 });
      if (cookies) {
        for (const value of cookies.toSetCookieHeaders()) res.headers.append("Set-Cookie", value);
      }
      const responseKeepAlive = keepAlive && !stopped;
      try {
        if (developmentHtml && snapshot?.development) res = await developmentHtml.decorate(req, res, snapshot.stamp);
        return await writeResponse(conn, res, request.method, responseKeepAlive);
      } catch (error) {
        const selectedError = selectError();
        let fallback = selectedError ? await selectedError.call(server, error) : errorResponse(error);
        if (developmentHtml && snapshot?.development) fallback = await developmentHtml.decorate(req, fallback, snapshot.stamp);
        return writeResponse(conn, fallback, request.method, responseKeepAlive);
      }
    }

    let accepting = acceptLoop(listener, (conn) => {
      connections.add(conn);
      const destroy = conn.destroy.bind(conn);
      conn.destroy = () => {
        connections.delete(conn);
        destroy();
      };
      serveHttp(conn, handleRequest, undefined, true, maxBody);
    });
    // A frame entered at Bun.serve() is where its connections start reading and its requests
    // run, as under Bun. Started outside any frame, it keeps each turn's own frame.
    const context = native.getAsyncContext();
    if (context !== undefined) accepting = internal.require("net_listener").inContext(context, accepting);
    htmlServer.attach(server, routes, development);
    return server;
  }

  function finishServerClose(server) {
    if (!server._closing || server._connections.size || server._closeQueued) return;
    server._closeQueued = true;
    internal.nextTick(() => {
      server._closeQueued = false;
      if (!server._closing || server._connections.size) return;
      server._closing = false;
      server.emit("close");
    });
  }

  function trackServerConnection(server, conn) {
    server._connections.add(conn);
    const onClose = conn.onClose;
    conn.onClose = () => {
      if (onClose) onClose();
      server._connections.delete(conn);
      finishServerClose(server);
    };
  }

  function closeNodeServer(server, callback, http) {
    const running = server.listening || server._closing;
    if (typeof callback === "function" && running) server.once("close", server._pipeName === undefined ? callback : () => callback(server._closeError));
    if (typeof callback === "function" && !running) internal.nextTick(() => callback(Object.assign(new Error("Server is not running."), { code: "ERR_SERVER_NOT_RUNNING" })));
    if (server.listening) {
      waiters.delete(server._accepting);
      waiters.delete(server._starting);
      server._accepting = null;
      server._starting = null;
      if (server._pipeName === undefined) native.hostClose(server._listener);
      else internal.require("net_path").close(server, hostError, typeof callback === "function");
      server.listening = false;
      server._closing = true;
    }
    if (http) {
      for (const conn of server._connections) conn.serverClosing = true;
      server.closeIdleConnections();
    }
    if (running) finishServerClose(server);
    else internal.nextTick(() => server.emit("close"));
    return server;
  }

  function disposeNodeServer(server, ignoreNotRunning) {
    if (ignoreNotRunning && !server.listening && !server._closing) return Promise.resolve();
    return new Promise((resolve, reject) => {
      server.close((error) => {
        if (error && !(ignoreNotRunning && error.code === "ERR_SERVER_NOT_RUNNING")) reject(error);
        else resolve();
      });
    });
  }

  // --- node:http ----------------------------------------------------------------

  function nodeHttp(protocol) {
    const EventEmitter = internal.require("events");
    const { Readable, Writable } = internal.builtin("node:stream");
    const { Buffer } = internal.require("buffer");

    class IncomingMessage extends Readable {
      _read() { this._onRead?.(); }
      constructor() {
        super();
        this.headers = {};
        this.rawHeaders = [];
        this.headersDistinct = Object.create(null);
        this.httpVersion = "1.1";
        this.httpVersionMajor = 1;
        this.httpVersionMinor = 1;
        this.method = null;
        this.url = "";
        this.statusCode = null;
        this.statusMessage = null;
        this.complete = false;
        this.socket = null;
        this.trailers = {};
        this.rawTrailers = [];
        this.trailersDistinct = Object.create(null);
      }
      destroy(error) {
        if (this._onDestroy) this._onDestroy();
        if (this.socket && !this.readableEnded) this.socket.destroy();
        return super.destroy(error);
      }
      setTimeout(ms, cb) {
        if (cb) this.once("timeout", cb);
        return this;
      }
    }

    function setHeaderPairs(msg, pairs) {
      for (const [k, v] of pairs) {
        msg.rawHeaders.push(k, v);
        const key = k.toLowerCase();
        const own = Object.prototype.hasOwnProperty.call(msg.headers, key);
        if (msg.headersDistinct) (msg.headersDistinct[key] = msg.headersDistinct[key] || []).push(v);
        if (key === "set-cookie") (msg.headers[key] = msg.headers[key] || []).push(v);
        else if (key === "cookie") msg.headers[key] = own ? `${msg.headers[key]}; ${v}` : v;
        else msg.headers[key] = own ? `${msg.headers[key]}, ${v}` : v;
      }
    }

    class ServerResponse extends EventEmitter {
      constructor(conn, req, keepAlive, done) {
        super();
        this._conn = conn;
        this._req = req;
        this._keepAlive = keepAlive;
        this.shouldKeepAlive = keepAlive;
        this._done = done;
        this._headers = new Map();
        this._header = null;
        this._trailers = [];
        this._headersFlushed = false;
        this._chunked = false;
        this._bodyless = req.method === "HEAD";
        this._completed = false;
        this.statusCode = 200;
        this.statusMessage = undefined;
        this.headersSent = false;
        this.finished = false;
        this.writableEnded = false;
        this.writableFinished = false;
        this.closed = false;
        this.destroyed = false;
        this._writableLength = 0;
        this._pendingWrites = 0;
        this._needDrain = false;
        this.writableHighWaterMark = 16384;
        this.sendDate = true;
        this.req = req;
      }
      get writableLength() { return this._writableLength; }
      setHeader(name, value) {
        if (this.headersSent) {
          const error = new Error("Cannot set headers after they are sent to the client");
          error.code = "ERR_HTTP_HEADERS_SENT";
          throw error;
        }
        const key = validateHeaderName(name).toLowerCase();
        validateHeaderValue(name, value);
        this._headers.set(key, [String(name), value]);
        return this;
      }
      getHeader(name) {
        const hit = this._headers.get(String(name).toLowerCase());
        return hit ? hit[1] : undefined;
      }
      getHeaders() {
        const out = Object.create(null);
        for (const [k, [, v]] of this._headers) out[k] = v;
        return out;
      }
      getHeaderNames() {
        return Object.keys(Object.fromEntries(this._headers));
      }
      getRawHeaderNames() {
        return Object.keys(Object.fromEntries(this._headers)).map(key => this._headers.get(key)[0]);
      }
      hasHeader(name) {
        return this._headers.has(String(name).toLowerCase());
      }
      removeHeader(name) {
        if (this.headersSent) {
          const error = new Error("Cannot remove headers after they are sent to the client");
          error.code = "ERR_HTTP_HEADERS_SENT";
          throw error;
        }
        const key = String(name).toLowerCase();
        this._headers.delete(key);
        if (key === "date") this.sendDate = false;
      }
      appendHeader(name, value) {
        if (this.headersSent) {
          const error = new Error("Cannot set headers after they are sent to the client");
          error.code = "ERR_HTTP_HEADERS_SENT";
          throw error;
        }
        const key = validateHeaderName(name).toLowerCase();
        validateHeaderValue(name, value);
        const hit = this._headers.get(key);
        if (!hit) return this.setHeader(name, value);
        const previous = Array.isArray(hit[1]) ? hit[1] : [hit[1]];
        const next = Array.isArray(value) ? value : [value];
        hit[1] = previous.concat(next);
        return this;
      }
      _implicitHeader() {
        if (this.headersSent) return;
        this._implicitHead = true;
        this.writeHead(this.statusCode);
        this._implicitHead = false;
      }
      writeHead(status, message, headers) {
        if (this.headersSent) {
          const error = new Error("Cannot set headers after they are sent to the client");
          error.code = "ERR_HTTP_HEADERS_SENT";
          throw error;
        }
        if (typeof message === "object" && message !== null) {
          headers = message;
          message = undefined;
        }
        this.statusCode = status;
        if (!this._implicitHead) this._wroteHead = true;
        if (message !== undefined) this.statusMessage = message;
        if (Array.isArray(headers) && this._headers.size === 0) {
          this._rawHeadPairs = [];
          this._framingHeaders = new Map();
          for (let i = 0; i < headers.length; i += 2) {
            const name = validateHeaderName(headers[i]);
            validateHeaderValue(name, headers[i + 1]);
            this._rawHeadPairs.push([name, String(headers[i + 1])]);
            this._framingHeaders.set(name.toLowerCase(), [name, headers[i + 1]]);
          }
        } else if (Array.isArray(headers)) {
          const names = new Set();
          for (let i = 0; i < headers.length; i += 2) {
            const name = String(headers[i]).toLowerCase();
            if (names.has(name)) this.appendHeader(headers[i], headers[i + 1]);
            else this.setHeader(headers[i], headers[i + 1]);
            names.add(name);
          }
        } else if (headers) {
          for (const k of Object.keys(headers)) this.setHeader(k, headers[k]);
        }
        this._flushHeaders(true, 0, false);
        return this;
      }
      write(chunk, encoding, callback) {
        if (typeof encoding === "function") callback = encoding;
        if (this.writableEnded) {
          const error = new Error("write after end");
          error.code = "ERR_STREAM_WRITE_AFTER_END";
          if (typeof callback === "function") internal.nextTick(() => callback(error));
          return false;
        }
        if (this.destroyed) return this._writeDestroyed(callback);
        this._flushHeaders(true);
        let bytes = new Uint8Array(0);
        if (!this._bodyless && chunk !== undefined && chunk !== null) {
          bytes = typeof chunk === "string" ? Buffer.from(chunk, typeof encoding === "string" ? encoding : "utf8") : internal.toUint8(chunk);
        }
        this._writeBody(bytes, callback);
        return this._trackWriteDemand();
      }
      end(chunk, encoding, callback) {
        if (typeof chunk === "function") {
          callback = chunk;
          chunk = undefined;
        }
        if (typeof encoding === "function") callback = encoding;
        if (this.writableEnded) return this;
        if (this.destroyed) return this._endDestroyed();
        const bytes = chunk === undefined || chunk === null ? new Uint8Array(0) : typeof chunk === "string" ? Buffer.from(chunk, typeof encoding === "string" ? encoding : "utf8") : internal.toUint8(chunk);
        if (!this.headersSent) {
          this._flushHeaders(false, this._bodyless ? 0 : bytes.length);
          if (bytes.length && !this._bodyless) this._writeBody(bytes);
        } else {
          this._flushHeaders(true);
          if (bytes.length && !this._bodyless) this._writeBody(bytes);
        }
        this.writableEnded = true;
        this.finished = true;
        this._finishBody(error => this._completeEnd(callback, error));
        return this;
      }
      flushHeaders() {
        this._flushHeaders(true);
      }
      setTimeout() {
        return this;
      }
      addTrailers(headers) {
        this._trailers = [];
        const pairs = Array.isArray(headers) ? headers : Object.entries(headers);
        for (const [name, value] of pairs) {
          validateHeaderName(name);
          validateHeaderValue(name, value);
          for (const item of Array.isArray(value) ? value : [value]) this._trailers.push([name, String(item)]);
        }
        return this;
      }
      writeContinue(callback) {
        this._conn.write(encoder.encode("HTTP/1.1 100 Continue\r\n\r\n"), callback);
      }
      _flushHeaders(streaming, finalLength = 0, send = true) {
        if (this._headersFlushed) return;
        if (this._headBytes) {
          if (send) { this._conn.write(this._headBytes); this._headersFlushed = true; }
          return;
        }
        const headers = this._framingHeaders || this._headers;
        this._keepAlive = this._keepAlive && Boolean(this.shouldKeepAlive);
        const connection = headers.get("connection")?.[1];
        if (String(connection || "").toLowerCase().includes("close")) this._keepAlive = false;
        const status = validateStatus(this.statusCode, this.statusMessage);
        this.statusCode = status.status;
        // A head written for the program (statusCode set, then end()) carries Bun's own reason
        // phrase, "HM" for a code it has none for; writeHead() carries Node's, or "unknown".
        const reason = !this._wroteHead && status.message === undefined ? internal.require("serve_status_text").reason(this.statusCode) : undefined;
        this.statusMessage = status.message ?? internal.builtin("node:http").STATUS_CODES[this.statusCode] ?? "unknown";
        this._statusLine = reason ?? this.statusMessage;
        this._bodyless = this.statusCode < 200 || this.statusCode === 204 || this.statusCode === 304 || this._req.method === "HEAD";
        let autoLength;
        let autoChunked = false;
        if (!this._bodyless && !headers.has("content-length") && !headers.has("transfer-encoding")) {
          if (!streaming && !headers.has("trailer")) autoLength = String(finalLength);
          else if (this._req.httpVersion === "1.1") autoChunked = true;
          else this._keepAlive = false;
        }
        this._chunked = headers.has("transfer-encoding") && String(headers.get("transfer-encoding")[1]).toLowerCase().includes("chunked");
        if (this._chunked && (this.statusCode === 204 || this.statusCode === 304)) this._keepAlive = false;
        const pairs = this._rawHeadPairs ? this._rawHeadPairs.slice() : outgoingHeaders(headers.values(), this._uniqueHeaders);
        if (this.sendDate && !headers.has("date")) pairs.push(["Date", new Date().toUTCString()]);
        if (!headers.has("connection")) pairs.push(["Connection", this._keepAlive ? "keep-alive" : "close"]);
        if (this._keepAlive && !headers.has("keep-alive")) pairs.push(["Keep-Alive", "timeout=5"]);
        if (autoLength !== undefined) pairs.push(["Content-Length", autoLength]);
        if (autoChunked) {
          this._chunked = true;
          pairs.push(["Transfer-Encoding", "chunked"]);
        }
        this.headersSent = true;
        this._headBytes = serializeHead(this.statusCode, this._statusLine, pairs);
        this._header = this._headBytes.toString("latin1");
        if (send) { this._conn.write(this._headBytes); this._headersFlushed = true; }
      }
      _writeBody(bytes, callback) {
        this._writableLength += bytes.length;
        this._pendingWrites++;
        const done = error => this._writeDone(bytes.length, callback, error);
        if (!bytes.length) { this._conn.write(bytes, done); return; }
        if (this._chunked) {
          this._conn.write(encoder.encode(`${bytes.length.toString(16)}\r\n`));
          this._conn.write(bytes);
          this._conn.write(encoder.encode("\r\n"), done);
        } else {
          this._conn.write(bytes, done);
        }
      }
      _trackWriteDemand() {
        if (this._conn.bufferedAmount >= this.writableHighWaterMark) this._needDrain = true;
        return !this._needDrain;
      }
      _writeDone(length, callback, error) {
        this._writableLength -= length;
        this._pendingWrites--;
        if (typeof callback === "function") callback(error);
        if (this._pendingWrites !== 0) return;
        const drain = this._needDrain && !error && !this.destroyed;
        this._needDrain = false;
        if (drain) this.emit("drain");
      }
      _finishBody(callback) {
        if (this._completed) return;
        this._completed = true;
        if (this._chunked && !this._bodyless) {
          let trailers = "0\r\n";
          for (const [name, value] of this._trailers) trailers += `${name}: ${value}\r\n`;
          this._conn.write(Buffer.from(`${trailers}\r\n`, "latin1"));
        }
        const connection = (this._framingHeaders || this._headers).get("connection")?.[1];
        const connectionText = Array.isArray(connection) ? connection.join(",") : String(connection || "");
        this._conn.write(new Uint8Array(0), error => this._completeBody(callback, connectionText, error));
      }
    }

    Object.assign(ServerResponse.prototype, internal.require("http_server_response"));

    class Server extends EventEmitter {
      constructor(options, handler) {
        super();
        if (protocol === "https:") throw Object.assign(new Error("TLS servers are not supported in bun-wasm"), { code: "ERR_TLS_NOT_SUPPORTED" });
        if (typeof options === "function") handler = options;
        this._options = typeof options === "object" && options !== null ? options : {};
        if (handler) this.on("request", handler);
        this.listening = false;
        this._listener = null;
        this._port = null;
        this._connections = new Set();
      }
      listen(...args) {
        const address = internal.require("net_address");
        const [opts, callback] = address._normalizeArgs(args);
        const tcp = address.isTcpListenOptions(opts);
        const targetPort = tcp ? internal.require("net_port").httpPort(opts.port) : undefined;
        this._pipeName = tcp ? undefined : opts.path;
        if (callback) this.once("listening", callback);
        try {
          this._listener = tcp ? listenOrThrow(opts.host || "0.0.0.0", targetPort) : internal.require("net_path").listen(opts.path, hostError);
        } catch (err) {
          internal.nextTick(() => this.emit("error", err));
          return this;
        }
        this._port = tcp ? native.hostLocalPort(this._listener) : undefined;
        this._host = opts.host || "::";
        this.listening = true;
        internal.require("net_listener").start(this, {
          addWaiter, hostError,
          accept: () => acceptLoop(this._listener, (conn) => this._onConnection(conn)),
        });
        return this;
      }
      _onConnection(conn) {
        const { Socket } = internal.builtin("node:net");
        const socket = new Socket();
        socket._conn = conn;
        socket._phase = "open";
        socket._updatePeer();
        conn.onClose = () => socket.destroy();
        socket.on("error", error => this.emit("clientError", error, socket));
        trackServerConnection(this, conn);
        this.emit("connection", socket);
        serveHttp(conn, (request, c, keepAlive) => this._request(request, c, keepAlive, socket), (head, c, keepAlive) => this._request(head, c, keepAlive, socket, true));
      }
      _request(request, conn, keepAlive, socket, deferBody = false) {
        const req = new IncomingMessage();
        req.method = request.method;
        req.url = request.target;
        req.httpVersion = request.version.slice(5);
        req.httpVersionMinor = Number(req.httpVersion.slice(2));
        req.socket = req.connection = socket;
        setHeaderPairs(req, request.headers);
        if (header(request.headers, "upgrade")) {
          if (!this.listenerCount("upgrade")) { conn.destroy(); return false; }
          conn.upgraded = { activate: head => {
            socket._attach(conn);
            req.complete = true;
            if (request.body.length) req.push(Buffer.from(request.body));
            this.emit("upgrade", req, socket, Buffer.from(head));
            if (!req.destroyed) req.push(null);
          } };
          return UPGRADED;
        }
        const response = new Promise(resolve => {
          const res = new ServerResponse(conn, req, keepAlive, resolve);
          res.socket = res.connection = socket;
          res._uniqueHeaders = this._options.uniqueHeaders;
          res._socketClosed = () => { if (!res.writableFinished) res._emitClose(); };
          socket.once("close", res._socketClosed);
          if (header(request.headers, "expect")?.toLowerCase() === "100-continue") {
            if (this.listenerCount("checkContinue")) this.emit("checkContinue", req, res);
            else {
              conn.write(encoder.encode("HTTP/1.1 100 Continue\r\n\r\n"));
              this.emit("request", req, res);
            }
          } else {
            this.emit("request", req, res);
          }
        });
        const receive = (body, trailers = []) => {
          setHeaderPairs({ headers: req.trailers, rawHeaders: req.rawTrailers, headersDistinct: req.trailersDistinct }, trailers);
          req.complete = true;
          if (body.length) req.push(Buffer.from(body));
          req.push(null);
        };
        if (deferBody) return { response, receive };
        receive(request.body, request.trailers);
        return response;
      }
      address() {
        if (!this.listening) return null;
        if (this._pipeName !== undefined) return this._pipeName;
        return { address: this._host === "0.0.0.0" ? "0.0.0.0" : this._host, family: this._host.includes(":") ? "IPv6" : "IPv4", port: this._port };
      }
      close(callback) {
        return closeNodeServer(this, callback, true);
      }
      [Symbol.asyncDispose]() {
        return disposeNodeServer(this, false);
      }
      closeAllConnections() {
        for (const c of Array.from(this._connections)) c.destroy();
      }
      closeIdleConnections() {
        for (const c of Array.from(this._connections)) if (!c.busy) c.destroy();
      }
      setTimeout() {
        return this;
      }
      ref() {
        this._referenced = true;
        if (this._accepting) this._accepting.ref = true;
        return this;
      }
      unref() {
        this._referenced = false;
        if (this._accepting) this._accepting.ref = false;
        return this;
      }
    }

    class ClientRequest extends Writable {
      constructor(options, callback) {
        super({ autoDestroy: false });
        this._options = options;
        this._abortController = new AbortController();
        this._requestTimeout = options.timeout ?? 0;
        this._timeoutTimer = null;
        this._fetchState = null;
        this._socketTimeout = () => this.emit("timeout");
        this._chunks = [];
        this._headers = Object.create(null);
        this._trailers = [];
        this.headersSent = false;
        this._sent = false;
        this._requestEnded = false;
        this.path = validatePath(options.path || "/");
        this.method = validateMethod(options.method || "GET").toUpperCase();
        for (const [name, value] of Object.entries(options.headers || {})) {
          this.setHeader(name, value);
        }
        const host = options.hostname || options.host || "localhost";
        validateHeaderValue("Host", host);
        this.host = host;
        if (!this.hasHeader("host") && options.setHost !== false && options.setDefaultHeaders !== false) {
          const defaultPort = protocol === "https:" || options.protocol === "https:" ? 443 : 80;
          const port = options.port || defaultPort;
          const hostname = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
          this.setHeader("Host", Number(port) === defaultPort ? hostname : `${hostname}:${port}`);
        }
        if (callback) this.once("response", callback);
        if (this.getHeader("expect")) internal.nextTick(() => this.flushHeaders());
      }
      setHeader(name, value) {
        if (this.headersSent) throw Object.assign(new Error("Cannot set headers after they are sent to the client"), { code: "ERR_HTTP_HEADERS_SENT" });
        validateHeaderName(name);
        validateHeaderValue(name, value);
        const key = this._headerKey(name);
        if (key && key !== name) this._headers = Object.assign(Object.create(null), Object.fromEntries(Object.entries(this._headers).map(([entry, stored]) => entry === key ? [name, value] : [entry, stored])));
        else this._headers[name] = value;
        return this;
      }
      _headerKey(name) {
        return Object.keys(this._headers).find(key => key.toLowerCase() === String(name).toLowerCase());
      }
      getHeader(name) { const key = this._headerKey(name); return key === undefined ? undefined : this._headers[key]; }
      hasHeader(name) { return this._headerKey(name) !== undefined; }
      getHeaderNames() { return Object.keys(this._headers).map(name => name.toLowerCase()); }
      getRawHeaderNames() { return Object.keys(this._headers); }
      getHeaders() { return Object.assign(Object.create(null), Object.fromEntries(Object.entries(this._headers).map(([key, value]) => [key.toLowerCase(), value]))); }
      removeHeader(name) {
        if (this.headersSent) throw Object.assign(new Error("Cannot remove headers after they are sent to the client"), { code: "ERR_HTTP_HEADERS_SENT" });
        const key = this._headerKey(name);
        if (key !== undefined) delete this._headers[key];
      }
      appendHeader(name, value) {
        const key = this._headerKey(name);
        const previous = key ? this._headers[key] : undefined;
        if (previous === undefined) return this.setHeader(name, value);
        const values = Array.isArray(previous) ? previous : [previous];
        return this.setHeader(key, values.concat(Array.isArray(value) ? value : [value]));
      }
      addTrailers(headers) {
        this._trailers = [];
        const pairs = Array.isArray(headers) ? headers : Object.entries(headers);
        for (const [name, value] of pairs) {
          validateHeaderName(name);
          validateHeaderValue(name, value);
          for (const item of Array.isArray(value) ? value : [value]) this._trailers.push([name, String(item)]);
        }
      }
      _write(chunk, encoding, callback) {
        const bytes = internal.toUint8(chunk);
        if (this._sent && this.socket) this._writeRequestChunk(bytes);
        else this._chunks.push(bytes);
        if (!this._sent && !this._ending && (this._options.protocol || protocol) === "http:") this.flushHeaders();
        callback();
      }
      end(chunk, encoding, callback) {
        this._ending = true;
        return super.end(chunk, encoding, callback);
      }
      _final(callback) {
        this._requestEnded = true;
        if (this._sent) this._endRequestBody();
        else this._send().catch(error => { if (!this.destroyed) this.destroy(error); });
        callback();
      }
      abort() { this.destroy(); }
      _destroy(error, callback) {
        this._aborted = true;
        this._clearTimeout();
        this._abortController.abort(error);
        this._cancelFetchResponse(error);
        if (this._httpState) this._cancelHttp();
        if (this.socket) this.socket.destroy();
        callback(error);
      }
      setTimeout(ms, callback) {
        if (!Number.isFinite(ms) || ms < 0) throw Object.assign(new RangeError("Invalid timeout"), { code: "ERR_OUT_OF_RANGE" });
        if (callback && ms > 0) this.once("timeout", callback);
        else if (callback) this.removeListener("timeout", callback);
        this._requestTimeout = ms;
        this._clearTimeout();
        if (this.socket) this.socket.setTimeout(ms);
        else this._touchTimeout();
        return this;
      }
      _clearTimeout() {
        if (this._timeoutTimer !== null) clearTimeout(this._timeoutTimer);
        this._timeoutTimer = null;
      }
      _touchTimeout() {
        this._clearTimeout();
        if (this.socket || !this._requestTimeout || this.destroyed) return;
        this._timeoutTimer = setTimeout(() => {
          this._timeoutTimer = null;
          this.emit("timeout");
        }, this._requestTimeout);
      }
      _cancelFetchResponse(error) {
        const state = this._fetchState;
        if (!state) return;
        this._fetchState = null;
        state.done = true;
        state.reader.cancel(error).catch(() => {});
      }
      setNoDelay() {}
      setSocketKeepAlive() {}
      flushHeaders() { if (!this._sent) this._send().catch(err => this.emit("error", err)); }
      _cancelHttp() {
        if (this._httpState.state !== "pending" && this._httpState.state !== "response") return;
        this._httpState.state = "aborted";
        this._httpState.cleanup();
      }
      _failHttp(err) {
        const exchange = this._httpState;
        if (!exchange || (exchange.state !== "pending" && exchange.state !== "response")) return;
        exchange.state = "failed";
        exchange.cleanup();
        this.socket.destroy();
        this.emit("error", err);
      }
      _receiveHttp(chunk) {
        const exchange = this._httpState;
        if (!exchange || (exchange.state !== "pending" && exchange.state !== "response")) return;
        if (exchange.state === "response") {
          this._consumeResponse(chunk);
          return;
        }
        const count = Math.min(chunk.length, exchange.limit + 4 - exchange.buffer.length);
        const buffer = internal.concatBytes([exchange.buffer, chunk.subarray(0, count)]);
        const end = indexOfCrlfCrlf(buffer, 0);
        if (end < 0 && buffer.length <= exchange.limit) { exchange.buffer = buffer; return; }
        if (end < 0 || end + 4 > exchange.limit) {
          this._failHttp(Object.assign(new Error("Parse Error: Header overflow"), { code: "HPE_HEADER_OVERFLOW" }));
          return;
        }
        const lines = latin1(buffer.subarray(0, end)).split("\r\n");
        const status = /^HTTP\/(1\.[01]) (\d{3})(?: (.*))?$/.exec(lines.shift());
        if (!status) { this._failHttp(new Error("Invalid HTTP response")); return; }
        const msg = new IncomingMessage();
        msg.httpVersion = status[1];
        msg.httpVersionMinor = Number(status[1].slice(2));
        msg.statusCode = Number(status[2]);
        msg.statusMessage = status[3] || "";
        msg.socket = this.socket;
        msg._onDestroy = () => {
          if (exchange.state !== "response") return;
          exchange.state = "aborted";
          exchange.cleanup();
        };
        msg._onRead = () => this._resumeHttpResponse();
        setHeaderPairs(msg, lines.map(line => {
          const colon = line.indexOf(":");
          return [line.slice(0, colon), line.slice(colon + 1).trim()];
        }));
        const head = Buffer.from(internal.concatBytes([buffer.subarray(end + 4), chunk.subarray(count)]));
        let framing;
        try { framing = internal.require("http_body").responseFraming(msg.rawHeaders, this.method, msg.statusCode); }
        catch (error) { this._failHttp(error); return; }
        if (msg.statusCode < 200 && msg.statusCode !== 101) {
          exchange.buffer = new Uint8Array(0);
          if (msg.statusCode === 100) this.emit("continue");
          this.emit("information", { statusCode: msg.statusCode, statusMessage: msg.statusMessage, headers: msg.headers, rawHeaders: msg.rawHeaders, httpVersion: msg.httpVersion });
          if (head.length) this._receiveHttp(head);
          return;
        }
        if (msg.statusCode === 101) {
          exchange.state = "complete";
          exchange.cleanup();
          this.agent?._pool.forget(this.socket);
          if (!this.emit("upgrade", msg, this.socket, head)) this.socket.destroy();
          return;
        }
        exchange.state = "response";
        exchange.message = msg;
        exchange.framing = framing;
        exchange.decoder = new (internal.require("http_body").BodyDecoder)(framing);
        this.emit("response", msg);
        this._consumeResponse(head);
      }
      _consumeResponse(chunk) {
        const exchange = this._httpState;
        if (!exchange || exchange.state !== "response") return;
        try {
          const decoded = exchange.decoder.push(chunk);
          if (decoded.remainder.length) this._retireResponse(decoded.remainder);
          this._deliverResponse(decoded.output);
        }
        catch (err) { this._failHttp(err); }
      }
      _retireResponse(remainder) {
        const msg = this._httpState.message;
        msg.complete = true;
        const persistent = internal.require("http_agent").responseKeepsAlive(msg.httpVersion, msg.headers.connection);
        const error = internal.require("http_body").unexpectedResponseError(remainder, persistent);
        this.socket.destroy();
        if (error) this.emit("error", error);
      }
      _deliverResponse(output) {
        const exchange = this._httpState;
        const pending = exchange.pendingOutput ? exchange.pendingOutput.concat(output) : output;
        exchange.pendingOutput = pending;
        const msg = exchange.message;
        while (pending.length) {
          const item = pending.shift();
          if (item.kind === "trailers") {
            const target = { headers: msg.trailers, rawHeaders: msg.rawTrailers, headersDistinct: msg.trailersDistinct };
            setHeaderPairs(target, item.pairs);
            continue;
          }
          if (item.kind === "end") { this._finishResponse(); continue; }
          if (msg.push(Buffer.from(item.bytes))) continue;
          exchange.paused = true;
          this.socket.pause();
          return;
        }
      }
      _resumeHttpResponse() {
        const exchange = this._httpState;
        if (!exchange || exchange.state !== "response") return;
        exchange.paused = false;
        try { this._deliverResponse([]); }
        catch (error) { this._failHttp(error); return; }
        if (exchange.state === "response" && !exchange.paused) this.socket.resume();
      }
      _finishResponse() {
        const exchange = this._httpState;
        if (!exchange || exchange.state !== "response") return;
        exchange.state = "complete";
        exchange.message.complete = true;
        this.agent?._pool.complete(this.socket);
        exchange.cleanup();
        const socket = this.socket;
        const agent = this.agent;
        const reusable = this._requestEnded && this._outKeepAlive && exchange.framing.kind !== "eof" && internal.require("http_agent").responseKeepsAlive(exchange.message.httpVersion, exchange.message.headers.connection);
        exchange.message.once("end", () => internal.nextTick(() => {
          if (agent) agent._pool.release(socket, reusable);
          else socket.destroy();
        }));
        exchange.message.push(null);
      }
      _sendHttp() {
        if (this._aborted || this._sent) return;
        this._sent = true;
        const options = this._options;
        const limit = options.maxHeaderSize || internal.builtin("node:http").maxHeaderSize;
        if (!Number.isInteger(limit) || limit < 0) throw new RangeError("Invalid maxHeaderSize");
        const secure = protocol === "https:" || options.protocol === "https:";
        if (secure && !options.createConnection) {
          const error = new Error("TLS sockets are not supported in bun-wasm HTTP upgrades");
          error.code = "ERR_TLS_NOT_SUPPORTED";
          this.destroy(error);
          return;
        }
        const net = internal.builtin("node:net");
        const defaultPort = secure ? 443 : 80;
        const host = options.hostname || options.host || "localhost";
        const targetPort = options.port || defaultPort;
        this.agent = options.agent === false || options.createConnection ? null : options.agent || globalAgent;
        const key = this.agent?.getName(Object.assign({}, options, { host, port: targetPort }));
        const reused = this.agent?._pool.take(key);
        const socket = reused || (options.createConnection ? options.createConnection(Object.assign({}, options, { host, port: targetPort })) : net.connect(options.socketPath === undefined ? { host, port: targetPort } : { path: options.socketPath }));
        this.reusedSocket = Boolean(reused);
        if (this.agent && !reused) this.agent._pool.track(key, socket);
        this.socket = this.connection = socket;
        this._clearTimeout();
        const receive = chunk => this._receiveHttp(chunk);
        const fail = err => this._failHttp(err);
        const eof = () => {
          if (this._httpState.state !== "response") { fail(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })); return; }
          try { this._deliverResponse(this._httpState.decoder.end()); }
          catch (error) { fail(error); }
        };
        const timeout = this._socketTimeout;
        this._httpState = { state: "pending", buffer: new Uint8Array(0), limit, cleanup: () => {
          socket.removeListener("data", receive);
          socket.removeListener("error", fail);
          socket.removeListener("end", eof);
          socket.removeListener("close", eof);
          this._clearTimeout();
          socket.removeListener("timeout", timeout);
          if (this._requestTimeout) socket.setTimeout(0);
          this._httpState.buffer = null;
        } };
        socket.on("error", fail);
        socket.on("end", eof);
        socket.on("close", eof);
        socket.on("data", receive);
        socket.once("timeout", timeout);
        if (this._requestTimeout) socket.setTimeout(this._requestTimeout);
        this.emit("socket", socket);
        if (this._httpState.state !== "pending") return;
        const headers = Object.assign(Object.create(null), this._headers);
        if (!this.hasHeader("connection")) headers.Connection = this.agent?.keepAlive ? "keep-alive" : "close";
        const connection = Object.keys(headers).find(key => key.toLowerCase() === "connection");
        this._outKeepAlive = !String(headers[connection]).toLowerCase().split(",").some(value => value.trim() === "close");
        const bodyMethod = !["GET", "HEAD", "DELETE", "OPTIONS", "TRACE", "CONNECT"].includes(this.method);
        if (bodyMethod && !this.hasHeader("content-length") && !this.hasHeader("transfer-encoding")) {
          if (!this._requestEnded || this._trailers.length) headers["Transfer-Encoding"] = "chunked";
          else headers["Content-Length"] = String(this._chunks.reduce((length, chunk) => length + chunk.length, 0));
        }
        this._outChunked = Object.keys(headers).some(key => key.toLowerCase() === "transfer-encoding" && String(headers[key]).toLowerCase().includes("chunked"));
        const lines = [`${this.method} ${this.path} HTTP/1.1`];
        for (const [key, value] of outgoingHeaders(Object.entries(headers), options.uniqueHeaders)) lines.push(`${key}: ${value}`);
        lines.push("", "");
        this.headersSent = true;
        socket.write(Buffer.from(lines.join("\r\n"), "latin1"));
        for (const chunk of this._chunks.splice(0)) this._writeRequestChunk(chunk);
        if (this._requestEnded) this._endRequestBody();
      }
      _writeRequestChunk(bytes) {
        if (!bytes.length) return;
        if (this._outChunked) this.socket.write(`${bytes.length.toString(16)}\r\n`);
        this.socket.write(bytes);
        if (this._outChunked) this.socket.write("\r\n");
      }
      _endRequestBody() {
        if (!this._outChunked || this._sentFinalChunk) return;
        this._sentFinalChunk = true;
        let tail = "0\r\n";
        for (const [name, value] of this._trailers) tail += `${name}: ${value}\r\n`;
        this.socket.write(Buffer.from(tail + "\r\n", "latin1"));
      }
      async _pumpFetchResponse(state) {
        if (state.done || state.reading || state.waiting) return;
        state.reading = true;
        try { await this._readFetchResponse(state); }
        catch (error) {
          if (state.done || this._aborted) return;
          state.done = true;
          this._fetchState = null;
          this._clearTimeout();
          this.destroy(error);
        } finally {
          state.reading = false;
        }
      }
      async _readFetchResponse(state) {
        for (;;) {
          const { done, value } = await state.reader.read();
          if (state.done || this._aborted || state.message.destroyed) return;
          this._touchTimeout();
          if (done) { this._finishFetchResponse(state); return; }
          if (!value?.byteLength) continue;
          if (state.message.push(Buffer.from(value))) continue;
          state.waiting = true;
          return;
        }
      }
      _finishFetchResponse(state) {
        if (state.done) return;
        state.done = true;
        if (this._fetchState === state) this._fetchState = null;
        this._clearTimeout();
        state.message.complete = true;
        state.message.push(null);
      }
      async _send() {
        if ((this._options.protocol || protocol) === "http:" || this.hasHeader("upgrade")) return this._sendHttp();
        if (this._sent) return;
        this._sent = true;
        this.headersSent = true;
        const o = this._options;
        const url = o.href || `${o.protocol || protocol}//${o.hostname || o.host || "localhost"}${o.port ? ":" + o.port : ""}${this.path}`;
        const body = this._chunks.length ? internal.concatBytes(this._chunks) : undefined;
        this._touchTimeout();
        const res = await fetch(url, { method: this.method, headers: this._headers, body: this.method === "GET" || this.method === "HEAD" ? undefined : body, redirect: "manual", signal: this._abortController.signal });
        if (this._aborted) return;
        const msg = new IncomingMessage();
        msg.statusCode = res.status;
        msg.statusMessage = res.statusText || STATUS_TEXT[res.status] || "";
        setHeaderPairs(msg, Array.from(res.headers));
        if (!res.body) {
          this.emit("response", msg);
          msg.complete = true;
          msg.push(null);
          this._clearTimeout();
          return;
        }
        const state = { reader: res.body.getReader(), message: msg, reading: false, waiting: false, done: false };
        this._fetchState = state;
        msg._onRead = () => {
          if (state.done) return;
          state.waiting = false;
          internal.nextTick(() => this._pumpFetchResponse(state));
        };
        msg._onDestroy = () => {
          this._clearTimeout();
          this._cancelFetchResponse();
        };
        this.emit("response", msg);
        if (this._aborted || state.done) return;
        this._touchTimeout();
        await this._pumpFetchResponse(state);
      }
    }

    function normalizeRequestArgs(input, options, callback) {
      if (typeof options === "function") {
        callback = options;
        options = {};
      }
      let base = {};
      if (typeof input === "string" || input instanceof URL) {
        const u = new URL(String(input));
        base = { protocol: u.protocol, hostname: u.hostname, port: u.port, path: u.pathname + u.search };
      } else if (input) {
        base = input;
      }
      return [Object.assign({}, base, options), callback];
    }

    function request(input, options, callback) {
      const [opts, cb] = normalizeRequestArgs(input, options, callback);
      return new ClientRequest(opts, cb);
    }

    function get(input, options, callback) {
      const req = request(input, options, callback);
      req.end();
      return req;
    }

    const STATUS_CODES = internal.builtinFactories["node:http"] ? undefined : undefined;
    void STATUS_CODES;
    class Agent extends EventEmitter {
      constructor(options) {
        super();
        this.options = options || {};
        this.keepAlive = Boolean(this.options.keepAlive);
        this._pool = new (internal.require("http_agent").SocketPool)(this.options);
        this.sockets = this._pool.sockets;
        this.freeSockets = this._pool.freeSockets;
      }
      get totalSocketCount() { return this._pool.size; }
      getName(options) { if (options.socketPath !== undefined) return `unix:${options.socketPath}`; return `${options.host || "localhost"}:${options.port || 80}:${options.localAddress || ""}${options.family ? ":" + options.family : ""}`; }
      destroy() { this._pool.destroy(); }
    }
    const globalAgent = new Agent({ keepAlive: true, timeout: 5000 });
    return {
      createServer: (options, handler) => new Server(options, handler),
      Server,
      IncomingMessage,
      ServerResponse,
      ClientRequest,
      request,
      get,
      Agent,
      globalAgent,
    };
  }

  // --- node:net -----------------------------------------------------------------

  function nodeNet() {
    return internal.require("node_net")({ Connection, addWaiter, waiters, hostError, listenOrThrow, acceptLoop, trackServerConnection, closeNodeServer, disposeNodeServer });
  }

  function bunTcp() { return internal.require("bun_tcp")({ Connection, listenOrThrow, acceptLoop, waiters }); }

  const WebSocket = internal.require("websocket").clientClass(Connection);
  return {
    fetch, serve, nodeHttp, nodeNet, bunTcp, caps, WebSocket,
    addWaiter, removeWaiter, cancelIoWaiters, hostError,
  };
})
