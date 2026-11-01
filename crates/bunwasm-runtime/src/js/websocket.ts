// RFC 6455 over the host's existing TCP byte streams. Both ends use the same
// parser; only clients mask outgoing frames and only servers require masks.
(function (internal: BunWasm.WebSocketInternal) {
  "use strict";
  const { Buffer } = internal.require("buffer");
  const encoder = new TextEncoder();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const MAX_PAYLOAD = 16 * 1024 * 1024;
  const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

  function present<T>(value: T | null | undefined): T {
    if (value === null || value === undefined) throw new TypeError("Missing WebSocket state");
    return value;
  }

  function acceptKey(key: string) {
    return internal.builtin("node:crypto").createHash("sha1").update(key + GUID).digest("base64");
  }

  function payload(data: BunWasm.WebSocketData) {
    if (typeof data === "string") return encoder.encode(data);
    return internal.toUint8(data);
  }

  function validCode(code: number) {
    return (code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) || (code >= 3000 && code <= 4999);
  }

  function closePayload(code: number, reason: unknown = "") {
    if (!validCode(code)) throw new RangeError("Invalid WebSocket close code");
    const text = encoder.encode(String(reason));
    if (text.length > 123) throw new RangeError("WebSocket close reason exceeds 123 bytes");
    const out = new Uint8Array(2 + text.length);
    out[0] = code >> 8;
    out[1] = code & 255;
    out.set(text, 2);
    return out;
  }

  function frame(opcode: number, bytes: Uint8Array, masked: boolean) {
    const size = bytes.length;
    const extra = size < 126 ? 0 : size < 65536 ? 2 : 8;
    const offset = 2 + extra + (masked ? 4 : 0);
    const out = new Uint8Array(offset + size);
    out[0] = 0x80 | opcode;
    out[1] = (masked ? 0x80 : 0) | (extra === 0 ? size : extra === 2 ? 126 : 127);
    if (extra === 2) new DataView(out.buffer).setUint16(2, size);
    if (extra === 8) new DataView(out.buffer).setUint32(6, size);
    out.set(bytes, offset);
    if (!masked) return out;
    const mask = crypto.getRandomValues(new Uint8Array(4));
    out.set(mask, offset - 4);
    for (let i = 0; i < size; i++) out[offset + i] ^= mask[i % 4];
    return out;
  }

  function readFrame(buffer: Uint8Array, masked: boolean, maxPayload: number) {
    if (buffer.length < 2) return null;
    const first = buffer[0];
    const opcode = first & 15;
    const fin = Boolean(first & 128);
    const hasMask = Boolean(buffer[1] & 128);
    let size = buffer[1] & 127;
    let offset = 2;
    if ((first & 112) || hasMask !== masked || ![0, 1, 2, 8, 9, 10].includes(opcode)) throw new Error("Invalid WebSocket frame");
    if (opcode >= 8 && (!fin || size > 125)) throw new Error("Invalid WebSocket control frame");
    if (size === 126) {
      if (buffer.length < 4) return null;
      size = buffer[2] * 256 + buffer[3];
      if (size < 126) throw new Error("Nonminimal WebSocket frame length");
      offset = 4;
    } else if (size === 127) {
      if (buffer.length < 10) return null;
      const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
      if (view.getUint32(2) !== 0) throw Object.assign(new Error("WebSocket message too large"), { code: 1009 });
      size = view.getUint32(6);
      if (size < 65536) throw new Error("Nonminimal WebSocket frame length");
      offset = 10;
    }
    if (size > maxPayload) throw Object.assign(new Error("WebSocket message too large"), { code: 1009 });
    const start = offset + (hasMask ? 4 : 0);
    if (buffer.length < start + size) return null;
    const bytes = buffer.slice(start, start + size);
    if (hasMask) for (let i = 0; i < size; i++) bytes[i] ^= buffer[offset + i % 4];
    return { fin, opcode, bytes, length: start + size };
  }

  class Peer {
    declare conn: BunWasm.WebSocketConnection;
    declare client: boolean;
    declare hooks: BunWasm.WebSocketHooks;
    declare maxPayload: number;
    declare state: BunWasm.WebSocketReadyState;
    declare buffer: Uint8Array;
    declare fragments: Uint8Array[];
    declare fragmentSize: number;
    declare fragmentOpcode: number;
    declare closeTimer: ReturnType<typeof setTimeout> | null;
    declare closeInfo: BunWasm.WebSocketCloseInfo | null;
    declare finished: boolean;
    constructor(conn: BunWasm.WebSocketConnection, client: boolean, hooks: BunWasm.WebSocketHooks, maxPayload = MAX_PAYLOAD) {
      this.conn = conn;
      this.client = client;
      this.hooks = hooks;
      this.maxPayload = maxPayload;
      this.state = 1;
      this.buffer = new Uint8Array(0);
      this.fragments = [];
      this.fragmentSize = 0;
      this.fragmentOpcode = 0;
      this.closeTimer = null;
      this.closeInfo = null;
      this.finished = false;
    }
    attach(initial = new Uint8Array(0)) {
      this.conn.onData = (bytes) => this.feed(bytes);
      this.conn.onEnd = () => this.conn.destroy();
      this.conn.onError = (err) => this.hooks.error?.(err);
      this.conn.onClose = () => this.finish();
      this.feed(initial);
    }
    feed(bytes: Uint8Array) {
      this.buffer = this.buffer.length ? internal.concatBytes([this.buffer, bytes]) : bytes;
      try {
        this.drainFrames();
      } catch (err) {
        // Keep the raw code and JavaScript coercions, including BigInt failures.
        this.closeInfo = { code: (err as { code?: number }).code || 1002, reason: "", clean: false };
        this.sendFrame(8, closePayload(this.closeInfo.code));
        this.conn.end();
      }
    }
    drainFrames() {
      while (!this.conn.closed) {
        const parsed = readFrame(this.buffer, !this.client, this.maxPayload);
        if (!parsed) return;
        this.buffer = this.buffer.subarray(parsed.length);
        this.receive(parsed);
      }
    }
    receive({ fin, opcode, bytes }: BunWasm.WebSocketFrame) {
      if (opcode === 8) return this.receiveClose(bytes);
      if (opcode === 9) {
        this.sendFrame(10, bytes);
        this.hooks.ping?.(Buffer.from(bytes));
        return;
      }
      if (opcode === 10) return this.hooks.pong?.(Buffer.from(bytes));
      if (this.state !== 1) return;
      if (opcode === 0 && !this.fragmentOpcode) throw new Error("Unexpected WebSocket continuation");
      if (opcode !== 0 && this.fragmentOpcode) throw new Error("Expected WebSocket continuation");
      if (opcode !== 0) this.fragmentOpcode = opcode;
      this.fragmentSize += bytes.length;
      if (this.fragmentSize > this.maxPayload) throw Object.assign(new Error("WebSocket message too large"), { code: 1009 });
      this.fragments.push(bytes);
      if (!fin) return;
      const message = internal.concatBytes(this.fragments);
      const type = this.fragmentOpcode;
      this.fragments = [];
      this.fragmentSize = 0;
      this.fragmentOpcode = 0;
      let value: string | Uint8Array = Buffer.from(message);
      if (type === 1) {
        try { value = decoder.decode(message); }
        catch { throw Object.assign(new Error("Invalid WebSocket UTF-8"), { code: 1007 }); }
      }
      this.hooks.message?.(value);
    }
    receiveClose(bytes: Uint8Array) {
      if (bytes.length === 1) throw new Error("Invalid WebSocket close frame");
      const code = bytes.length ? bytes[0] * 256 + bytes[1] : 1005;
      if (bytes.length && !validCode(code)) throw new Error("Invalid WebSocket close code");
      let reason;
      try { reason = decoder.decode(bytes.subarray(2)); }
      catch { throw Object.assign(new Error("Invalid WebSocket close reason"), { code: 1007 }); }
      this.closeInfo = { code, reason, clean: true };
      if (this.state === 1) this.sendFrame(8, bytes);
      this.state = 2;
      this.conn.end();
    }
    sendFrame(opcode: number, bytes: Uint8Array) {
      if (this.conn.closed) return 0;
      this.conn.write(frame(opcode, bytes, this.client));
      return this.bufferedAmount > 0 ? -1 : bytes.length;
    }
    send(data: BunWasm.WebSocketData, opcode = typeof data === "string" ? 1 : 2) {
      if (this.state !== 1) return 0;
      return this.sendFrame(opcode, payload(data));
    }
    close(code = 1000, reason = "") {
      const bytes = closePayload(code, reason);
      if (this.state !== 1) return;
      this.state = 2;
      this.closeTimer = setTimeout(() => this.conn.destroy(), 10000);
      this.sendFrame(8, bytes);
    }
    terminate() {
      this.conn.destroy();
    }
    finish() {
      if (this.finished) return;
      this.finished = true;
      this.state = 3;
      clearTimeout(this.closeTimer ?? undefined);
      this.buffer = new Uint8Array(0);
      this.fragments = [];
      const info = this.closeInfo || { code: 1006, reason: "", clean: false };
      this.hooks.close?.(info);
    }
    get bufferedAmount() {
      return this.conn.bufferedAmount;
    }
  }

  function serverSocket(conn: BunWasm.WebSocketServerConnection, handlers: () => BunWasm.WebSocketHandlers, options: { data?: unknown }, remove: (socket: BunWasm.WebSocketServerSocket) => void, publish: BunWasm.WebSocketPublish) {
    const topics = new Set<string>();
    const callHandler = (invocation: BunWasm.WebSocketInvocation) => {
      const current = handlers();
      switch (invocation[0]) {
        case "open": return current.open?.(socket);
        case "message": return current.message?.(socket, invocation[1]);
        case "ping": return current.ping?.(socket, invocation[1]);
        case "pong": return current.pong?.(socket, invocation[1]);
        case "error": return current.error?.(socket, invocation[1]);
        case "close": return current.close?.(socket, invocation[1], invocation[2]);
        case "drain": return current.drain?.(socket);
      }
      const unhandled: never = invocation;
      return unhandled;
    };
    const invoke = (...invocation: BunWasm.WebSocketInvocation) => {
      try {
        const result = callHandler(invocation);
        if (result && typeof result.then === "function") result.catch((err) => invokeError(err));
      } catch (err) { invokeError(err); }
    };
    const invokeError = (err: unknown) => {
      // The second lookup can disappear or throw. Do not cache or silently skip it.
      if (handlers().error) (handlers().error as NonNullable<BunWasm.WebSocketHandlers["error"]>)(socket, err);
      else internal.printError(err);
    };
    const peer = new Peer(conn, false, {
      message: (data) => invoke("message", data),
      ping: (data) => invoke("ping", data),
      pong: (data) => invoke("pong", data),
      error: invokeError,
      close: ({ code, reason }) => { topics.clear(); remove(socket); invoke("close", code, reason); },
    }, handlers().maxPayloadLength ?? MAX_PAYLOAD);
    conn.onDrain = () => invoke("drain");
    const control = (opcode: number, data: BunWasm.WebSocketData = "") => {
      const bytes = payload(data);
      if (bytes.length > 125) throw new RangeError("WebSocket control payload exceeds 125 bytes");
      return peer.sendFrame(opcode, bytes);
    };
    const socket: BunWasm.WebSocketServerSocket = {
      data: options.data,
      binaryType: "nodebuffer",
      remoteAddress: conn.peer().address,
      get readyState() { return peer.state; },
      get subscriptions() { return Array.from(topics); },
      get bufferedAmount() { return peer.bufferedAmount; },
      send(data) { return peer.send(data); },
      sendText(data) { return peer.send(String(data), 1); },
      sendBinary(data) { return peer.send(data, 2); },
      ping(data) { return control(9, data); },
      pong(data) { return control(10, data); },
      close(code, reason) { peer.close(code, reason); },
      terminate() { peer.terminate(); },
      subscribe(topic) { topics.add(String(topic)); return true; },
      unsubscribe(topic) { return topics.delete(String(topic)); },
      isSubscribed(topic) { return topics.has(String(topic)); },
      publish(topic, data) { return publish(String(topic), data, handlers().publishToSelf ? null : socket); },
      publishText(topic, data) { return socket.publish(topic, String(data)); },
      publishBinary(topic, data) { return socket.publish(topic, payload(data)); },
      cork(callback) { callback(); },
      getBufferedAmount() { return peer.bufferedAmount; },
    };
    const message = peer.hooks.message;
    peer.hooks.message = (data) => {
      if (typeof data === "string" || socket.binaryType === "nodebuffer") return message(data);
      const bytes = new Uint8Array(data);
      message(socket.binaryType === "arraybuffer" ? bytes.buffer : bytes);
    };
    conn.onClose = () => peer.finish();
    return {
      socket,
      activate(bytes: Uint8Array) { peer.attach(); invoke("open"); if (!conn.closed) peer.feed(bytes); },
    };
  }

  function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
  }

  function isTlsMaterial(value: unknown): value is BunWasm.WebSocketTlsMaterial {
    if (typeof value === "string" || value instanceof Uint8Array) return true;
    return Array.isArray(value) && value.every((item) => typeof item === "string" || item instanceof Uint8Array);
  }

  function isIpLiteral(host: string) {
    if (host.includes(":")) return true;
    const octets = host.split(".");
    if (octets.length !== 4) return false;
    return octets.every((octet) => /^\d{1,3}$/.test(octet) && Number(octet) <= 255);
  }

  function isDnsName(value: string) {
    if (value === "") return true;
    if (value.length > 253 || value.includes("\0")) return false;
    const labels = (value.endsWith(".") ? value.slice(0, -1) : value).split(".");
    if (!labels.length || labels.some((label) => !label || label.length > 63 || !/^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/.test(label))) return false;
    return true;
  }

  function normalizeTlsOptions(value: unknown, host: string): BunWasm.WebSocketTlsOptions {
    const input = value === undefined ? {} : value;
    if (!isRecord(input)) throw new TypeError("Invalid WebSocket TLS options");
    const tls: BunWasm.WebSocketTlsOptions = {};
    const materialKeys: ("ca" | "cert" | "key")[] = ["ca", "cert", "key"];
    for (const key of materialKeys) {
      const material = input[key];
      if (material === undefined) continue;
      if (!isTlsMaterial(material)) throw new TypeError(`Invalid WebSocket TLS ${key}`);
      tls[key] = material;
    }
    const rejectUnauthorized = input.rejectUnauthorized;
    if (rejectUnauthorized !== undefined && typeof rejectUnauthorized !== "boolean") throw new TypeError("Invalid WebSocket TLS rejectUnauthorized");
    tls.rejectUnauthorized = rejectUnauthorized === undefined ? true : rejectUnauthorized;
    const servername = input.servername;
    if (servername !== undefined && (typeof servername !== "string" || servername.includes("\0"))) throw new TypeError("Invalid WebSocket TLS servername");
    const identity = servername === undefined ? host : servername;
    tls.servername = identity === "" || isIpLiteral(identity) ? "" : identity;
    if (!isDnsName(tls.servername)) throw new TypeError("Invalid WebSocket TLS servername");
    const alpn = input.ALPNProtocols;
    if (alpn !== undefined && (!Array.isArray(alpn) || alpn.some((protocol) => typeof protocol !== "string" || protocol !== "http/1.1"))) throw new Error("WebSocket TLS only supports HTTP/1.1 ALPN");
    tls.ALPNProtocols = alpn === undefined ? ["http/1.1"] : alpn;
    return tls;
  }

  function clientClass(Connection: new(handle: number) => BunWasm.WebSocketConnection, secureFactory?: BunWasm.WebSocketSecureConnectionFactory) {
    function event(target: EventTarget, type: string, props: MessageEventInit | ErrorEventInit | CloseEventInit = {}) {
      const Ctor = type === "message" || type === "ping" || type === "pong" ? MessageEvent : type === "error" ? ErrorEvent : type === "close" ? CloseEvent : Event;
      const ev = new Ctor(type, props);
      target.dispatchEvent(ev);
    }
    return class WebSocket extends EventTarget {
      static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
      CONNECTING = 0; OPEN = 1; CLOSING = 2; CLOSED = 3;
      onopen: ((event: Event) => unknown) | null = null; onmessage: ((event: MessageEvent) => unknown) | null = null; onerror: ((event: Event) => unknown) | null = null; onclose: ((event: CloseEvent) => unknown) | null = null;
      binaryType: BunWasm.WebSocketBinaryType = "blob";
      extensions = "";
      protocol = "";
      declare url: string;
      declare _state: BunWasm.WebSocketReadyState;
      declare _peer: Peer | null;
      declare _protocols: string[];
      declare _discardedBytes: number;
      declare _sendQueue: BunWasm.WebSocketSendItem[];
      declare _sending: boolean;
      declare _pendingBytes: number;
      declare _conn: BunWasm.WebSocketConnection | undefined;
      declare _secureAttempt: BunWasm.WebSocketSecureConnectionAttempt | null;
      declare _secureReady: boolean;
      declare _key: string | undefined;
      declare _head: Uint8Array | null;
      constructor(input: unknown, protocols: string | string[] | BunWasm.WebSocketClientOptions = []) {
        super();
        const url = new URL(String(input));
        if (url.protocol === "http:") url.protocol = "ws:";
        if (url.protocol === "https:") url.protocol = "wss:";
        const secure = url.protocol === "wss:";
        if ((!secure && url.protocol !== "ws:") || url.hash || url.username || url.password) throw new SyntaxError("WebSocket requires a ws:// or wss:// URL without credentials or a fragment");
        let options: BunWasm.WebSocketClientOptions = {};
        if (protocols && typeof protocols === "object" && !Array.isArray(protocols)) {
          options = protocols;
          protocols = options.protocols || [];
        }
        if (options.proxy || (!secure && options.tls)) throw new Error("WebSocket proxy and TLS options are not supported by this networking host");
        const host = url.hostname.replace(/^\[|\]$/g, "");
        const tls = secure ? normalizeTlsOptions(options.tls, host) : undefined;
        protocols = typeof protocols === "string" ? [protocols] : Array.from(protocols);
        if (new Set(protocols).size !== protocols.length || protocols.some((p) => typeof p !== "string" || !/^[!#$%&'*+\-.^_`|~\da-zA-Z]+$/.test(p))) throw new SyntaxError("Invalid WebSocket subprotocol");
        this.url = url.href;
        this._state = 0;
        this._peer = null;
        this._protocols = protocols;
        this._discardedBytes = 0;
        this._sendQueue = [];
        this._sending = false;
        this._pendingBytes = 0;
        this._secureAttempt = null;
        this._secureReady = !secure;
        const secureFactoryInstance = secureFactory;
        if (secure && !secureFactoryInstance) {
          setTimeout(() => this._fail(new Error("WebSocket secure connection support is unavailable")), 0);
          return;
        }
        const headers = new Headers(options.headers);
        const port = Number(url.port || (secure ? 443 : 80));
        if (secure) {
          if (!secureFactoryInstance) throw new Error("WebSocket secure connection support is unavailable");
          this._key = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64");
          this._head = new Uint8Array(0);
          const attempt = secureFactoryInstance({
            host,
            port,
            tls: tls || {},
            callbacks: {
              ready: (connection, negotiatedProtocol) => this._secureConnectionReady(connection, negotiatedProtocol, headers, url),
              error: (error) => this._fail(error),
            },
          });
          if (this._state === 0 && !this._secureReady) this._secureAttempt = attempt;
          return;
        }
        const handle = internal.native.hostConnect(host, port);
        if (handle < 0) {
          setTimeout(() => this._fail(new Error("WebSocket connection failed")), 0);
          return;
        }
        this._key = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64");
        this._head = new Uint8Array(0);
        this._attachConnection(new Connection(handle));
        this._sendUpgrade(headers, url);
      }
      _attachConnection(connection: BunWasm.WebSocketConnection) {
        this._conn = connection;
        connection.onData = (bytes) => this._handshake(bytes);
        connection.onEnd = () => present(this._conn).destroy();
        connection.onClose = () => this._fail(new Error("WebSocket handshake failed"));
        connection.onError = (err) => this._fail(err);
      }
      _secureConnectionReady(connection: BunWasm.WebSocketConnection, negotiatedProtocol: string | false, headers: Headers, url: URL) {
        if (this._state !== 0 || this._secureReady) {
          connection.destroy();
          return;
        }
        if (negotiatedProtocol !== false && negotiatedProtocol !== "http/1.1") {
          connection.destroy();
          this._fail(new Error(`WebSocket TLS negotiated unsupported protocol ${negotiatedProtocol}`));
          return;
        }
        this._secureReady = true;
        this._secureAttempt = null;
        this._attachConnection(connection);
        this._sendUpgrade(headers, url);
      }
      _sendUpgrade(headers: Headers, url: URL) {
        headers.set("host", url.host);
        headers.set("connection", "Upgrade");
        headers.set("upgrade", "websocket");
        headers.set("sec-websocket-key", present(this._key));
        headers.set("sec-websocket-version", "13");
        headers.delete("sec-websocket-extensions");
        if (this._protocols.length) headers.set("sec-websocket-protocol", this._protocols.join(", "));
        const lines = [`GET ${url.pathname || "/"}${url.search} HTTP/1.1`].concat(Array.from(headers, ([name, value]) => `${name}: ${value}`));
        present(this._conn).write(encoder.encode(lines.concat(["", ""]).join("\r\n")));
        present(this._conn).startReading();
      }
      _fail(err: unknown, code = 1006) {
        if (this._state === 3) return;
        this._state = 3;
        const attempt = this._secureAttempt;
        this._secureAttempt = null;
        attempt?.cancel();
        this._conn?.destroy();
        const message = (err as { message?: unknown }).message;
        // Defer coercion until the constructor reads message. String() would accept Symbols.
        event(this, "error", { error: err, get message() { return message === undefined ? "" : `${message}`; } });
        event(this, "close", { code, reason: "", wasClean: false });
      }
      _handshake(bytes: Uint8Array) {
        this._head = internal.concatBytes([present(this._head), bytes]);
        const text = Buffer.from(this._head).toString("latin1");
        const end = text.indexOf("\r\n\r\n");
        if (end < 0 && this._head.length < 16384) return;
        const lines = text.slice(0, end).split("\r\n");
        const headers = new Headers();
        for (const line of lines.slice(1)) {
          const colon = line.indexOf(":");
          if (colon > 0) headers.append(line.slice(0, colon), line.slice(colon + 1).trim());
        }
        const protocol = headers.get("sec-websocket-protocol");
        const validProtocol = protocol === null ? this._protocols.length === 0 : this._protocols.includes(protocol);
        if (end < 0 || end > 16384 || !/^HTTP\/1\.1 101(?: |$)/.test(lines[0]) || headers.get("upgrade")?.toLowerCase() !== "websocket" || !headers.get("connection")?.toLowerCase().split(/\s*,\s*/).includes("upgrade") || headers.get("sec-websocket-accept") !== acceptKey(present(this._key)) || headers.has("sec-websocket-extensions") || !validProtocol) return this._fail(new Error("Invalid WebSocket handshake"), 1002);
        this.protocol = protocol || "";
        const initial = this._head.slice(end + 4);
        this._head = null;
        this._peer = new Peer(present(this._conn), true, {
          message: (data) => event(this, "message", { data: this._binary(data), origin: new URL(this.url).origin }),
          error: (err) => event(this, "error", { error: err, message: err.message }),
          ping: (data) => event(this, "ping", { data: this._binary(data) }),
          pong: (data) => event(this, "pong", { data: this._binary(data) }),
          close: ({ code, reason, clean }) => {
            this._state = 2;
            setTimeout(() => { this._state = 3; event(this, "close", { code, reason, wasClean: clean }); }, 0);
          },
        });
        this._state = 1;
        this._peer.attach();
        event(this, "open");
        this._peer.feed(initial);
      }
      _binary(data: BunWasm.WebSocketMessage) {
        if (typeof data === "string" || this.binaryType === "nodebuffer") return data;
        const bytes = new Uint8Array(data);
        if (this.binaryType === "arraybuffer") return bytes.buffer;
        if (this.binaryType === "uint8array") return bytes;
        return new Blob([bytes]);
      }
      get readyState() { return this._state; }
      get bufferedAmount() { return (this._peer?.bufferedAmount || 0) + this._discardedBytes + this._pendingBytes; }
      send(data: BunWasm.WebSocketData | Blob) { this._enqueue(data, typeof data === "string" ? 1 : 2); }
      ping(data: BunWasm.WebSocketData | Blob = "") { this._enqueue(data, 9); }
      pong(data: BunWasm.WebSocketData | Blob = "") { this._enqueue(data, 10); }
      _enqueue(data: BunWasm.WebSocketData | Blob, opcode: number) {
        if (this.readyState === 0) throw new DOMException("WebSocket is connecting", "InvalidStateError");
        const bytes = data instanceof Blob ? data : payload(data);
        const size = bytes instanceof Blob ? bytes.size : bytes.length;
        if (opcode >= 8 && size > 125) throw new RangeError("WebSocket control payload exceeds 125 bytes");
        if (this.readyState >= 2) { this._discardedBytes += size; return; }
        if (!this._sending && !(bytes instanceof Blob)) { present(this._peer).sendFrame(opcode, bytes); return; }
        this._pendingBytes += size;
        this._sendQueue.push({ bytes: bytes instanceof Blob ? bytes : bytes.slice(), size, opcode });
        if (!this._sending) void this._flushSends();
      }
      _sendQueued(item: BunWasm.WebSocketSendItem, bytes: Uint8Array) {
        this._pendingBytes -= item.size;
        if (this.readyState === 1) present(this._peer).sendFrame(item.opcode, bytes);
      }
      async _flushSends() {
        this._sending = true;
        try {
          while (this._sendQueue.length) {
            const item = present(this._sendQueue.shift());
            const bytes = item.bytes instanceof Blob ? new Uint8Array(await item.bytes.arrayBuffer()) : item.bytes;
            this._sendQueued(item, bytes);
          }
        } catch (err) { this._fail(err); }
        finally { this._sending = false; }
      }
      _abort() {
        if (this._state >= 2) return;
        this._state = 2;
        const attempt = this._secureAttempt;
        this._secureAttempt = null;
        attempt?.cancel();
        if (this._peer) { setTimeout(() => present(this._peer).terminate(), 0); return; }
        if (this._conn) { this._conn.onClose = null; this._conn.destroy(); }
        setTimeout(() => this._fail(new Error("WebSocket closed before connecting")), 0);
      }
      close(code = 1000, reason = "") {
        if (!validCode(code)) throw new DOMException(`Invalid WebSocket close code. Received ${code}`, "InvalidAccessError");
        const size = encoder.encode(String(reason)).length;
        if (size > 123) throw new SyntaxError(`WebSocket close reason exceeds 123 UTF-8 bytes. Received ${size} bytes`);
        if (!this._peer) { this._abort(); return; }
        if (this._state >= 2) return;
        this._state = 2;
        this._peer.close(code, reason);
      }
      terminate() { this._abort(); }
    };
  }

  return { acceptKey, serverSocket, clientClass };
})
