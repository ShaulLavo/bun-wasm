interface NavigationOptions {
  scope: string;
  clients: { get(id: string): Promise<{ readonly url: string } | undefined> };
  fetch(request: Request, clientId: string, signal?: AbortSignal): Promise<Response>;
  /** Retry transient 502 preview-SW responses up to this many ms while the loading client stays open. */
  transientRetryMs?: number;
  /** Backoff steps (ms) between transient retries. */
  retryDelaysMs?: readonly number[];
}

/**
 * `delivered`: the saved response went to the loading document's navigation. `committed`: its first
 * byte reached the page. `lost`: its body ended before any byte reached the page, a second time.
 */
type Reply = { kind: "waiting" } | { kind: "pending" } | { kind: "ready"; response: Response } | { kind: "failed"; error: unknown } | { kind: "delivered" } | { kind: "committed" } | { kind: "lost" };
interface Navigation { url: string; loadingURL: string; clientId: string; document: number; request: Request; requester: string; deliveries: number; reply: Reply; controller: AbortController; abortWait?: () => void }
type LoadingState = "waiting" | "ready" | "delivered" | "committed" | "lost";

/** Loading documents whose navigation never told the worker it ended are dropped, oldest first. */
const maxNavigations = 64;
/** A final hop that loses its body before the first byte is requested once more. */
const maxDeliveries = 2;

/** A loading document keeps a slow guest request outside WebKit's fetch-head watchdog. */
export function previewNavigations(options: NavigationOptions) {
  const scope = new URL(options.scope);
  const loading = new URL(".loading/", scope);
  const pending = new Map<string, Navigation>();
  const guest = new RegExp(`^${scope.pathname.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:r/(?:ws|mem|pg)-[a-zA-Z0-9._-]+/)?\\d{1,5}(?:/|$)`);
  const headers = {
    "cache-control": "no-store",
    "cross-origin-embedder-policy": "require-corp",
    "cross-origin-resource-policy": "cross-origin",
    "referrer-policy": "same-origin",
  };
  const redirect = (url: string) => new Response(null, { status: 307, headers: { ...headers, location: url } });

  function token(url: string): string | undefined {
    if (!url) return;
    const parsed = new URL(url);
    if (parsed.origin !== loading.origin || !parsed.pathname.startsWith(loading.pathname)) return;
    return parsed.pathname.slice(loading.pathname.length).split("/")[0];
  }

  function cancel(id: string, navigation: Navigation): void {
    pending.delete(id);
    // A delivered body belongs to the guest document's navigation now.
    if (navigation.reply.kind === "delivered" || navigation.reply.kind === "committed") return;
    navigation.controller.abort();
    navigation.abortWait?.();
    navigation.abortWait = undefined;
    if (navigation.reply.kind === "ready") cancelBody(navigation.reply.response);
  }

  async function hasLoadingClient(navigation: Navigation): Promise<boolean> {
    while (true) {
      const id = navigation.clientId;
      const client = await options.clients.get(id);
      if (id !== navigation.clientId) continue;
      if (!client) return false;
      const url = new URL(client.url);
      url.hash = "";
      return url.href === navigation.loadingURL;
    }
  }

  function waiting(navigation: Navigation, clientId: string): Response {
    if (!clientId) return new Response("Cannot bind the preview loading document.", { status: 400, headers });
    navigation.clientId = clientId;
    const input = JSON.stringify({ url: navigation.url, status: `${navigation.loadingURL}/status`, cancel: `${navigation.loadingURL}/cancel/${++navigation.document}` }).replaceAll("<", "\\u003c");
    const script = `(${waitForPreview.toString()})(${input});`;
    return new Response(`<!doctype html><meta charset="utf-8"><title>Loading preview</title><body><p role="status" data-preview-loading="Waiting for the development server…">Waiting for the development server…</p><script>${script}</script></body>`, {
      headers: { ...headers, "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'self'" },
    });
  }

  function isTransient(response: Response): boolean {
    return response.status === 502 && response.headers.get("x-bun-preview-transient") === "1";
  }

  function waitDelay(navigation: Navigation, ms: number): Promise<void> {
    return new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        if (navigation.abortWait === done) navigation.abortWait = undefined;
        resolve();
      };
      const timer = setTimeout(done, ms);
      navigation.abortWait = done;
    });
  }

  function start(id: string, navigation: Navigation): void {
    if (navigation.reply.kind !== "waiting") return;
    const { request, requester: clientId } = navigation;
    navigation.reply = { kind: "pending" };
    const budget = options.transientRetryMs ?? 0;
    const delays = options.retryDelaysMs ?? [50, 100, 150, 200, 250];
    const deadline = budget > 0 ? Date.now() + budget : 0;
    void (async () => {
      let attempt = 0;
      while (true) {
        const response = await options.fetch(request, clientId, navigation.controller.signal);
        let live: boolean;
        try { live = await hasLoadingClient(navigation); }
        catch (error) { cancelBody(response); throw error; }
        if (pending.get(id) !== navigation) { cancelBody(response); return; }
        if (!live) { cancel(id, navigation); cancelBody(response); return; }
        const remaining = deadline - Date.now();
        if (budget > 0 && remaining > 0 && isTransient(response)) {
          const delay = Math.min(remaining, delays[Math.min(attempt, delays.length - 1)] ?? 250);
          attempt++;
          await waitDelay(navigation, delay);
          if (pending.get(id) !== navigation) { cancelBody(response); return; }
          let stillLive: boolean;
          try { stillLive = await hasLoadingClient(navigation); }
          catch (error) { cancelBody(response); throw error; }
          if (pending.get(id) !== navigation) { cancelBody(response); return; }
          if (!stillLive) { cancel(id, navigation); cancelBody(response); return; }
          if (Date.now() >= deadline) {
            navigation.reply = { kind: "ready", response };
            return;
          }
          cancelBody(response);
          continue;
        }
        navigation.reply = { kind: "ready", response };
        return;
      }
    })().catch(error => {
      if (pending.get(id) === navigation) navigation.reply = { kind: "failed", error };
    });
  }

  function cancelBody(response: Response): void { void response.body?.cancel().catch(() => {}); }

  function loadingRequest(request: Request, url: URL, clientId: string, resultingClientId: string): Response | undefined {
    const id = token(url.href);
    if (!id) return;
    const navigation = pending.get(id);
    if (!navigation) return new Response("Preview request is no longer available.", { status: 410, headers });
    if (url.href === navigation.loadingURL && request.mode === "navigate") return waiting(navigation, resultingClientId);
    if (request.referrer !== navigation.loadingURL || clientId !== navigation.clientId) return new Response(null, { status: 403, headers });
    if (url.href === `${navigation.loadingURL}/status` && request.method === "GET") {
      start(id, navigation);
      return Response.json({ state: loadingState(navigation.reply) }, { headers });
    }
    if (url.href.startsWith(`${navigation.loadingURL}/cancel/`) && request.method === "POST") {
      if (url.href === `${navigation.loadingURL}/cancel/${navigation.document}`) cancel(id, navigation);
      return new Response(null, { status: 204, headers });
    }
    return new Response(null, { status: 404, headers });
  }

  function begin(request: Request, clientId: string, url: string): Response {
    const oldest = pending.entries().next();
    if (pending.size >= maxNavigations && !oldest.done) cancel(...oldest.value);
    const id = crypto.randomUUID();
    const navigation: Navigation = { url, loadingURL: new URL(id, loading).href, clientId: "", document: 0, request, requester: clientId, deliveries: 0, reply: { kind: "waiting" }, controller: new AbortController() };
    pending.set(id, navigation);
    return redirect(navigation.loadingURL);
  }

  function committed(id: string, navigation: Navigation): void {
    if (pending.get(id) === navigation && navigation.reply.kind === "delivered") navigation.reply = { kind: "committed" };
  }

  /** WebKit keeps the loading document when a navigation fails before its first byte; it then sees
   * `waiting` and navigates again once the guest answers anew. */
  function lost(id: string, navigation: Navigation): void {
    if (pending.get(id) !== navigation || navigation.reply.kind !== "delivered") return;
    navigation.reply = navigation.deliveries < maxDeliveries ? { kind: "waiting" } : { kind: "lost" };
  }

  async function deliver(id: string, navigation: Navigation): Promise<Response> {
    const live = await hasLoadingClient(navigation);
    if (pending.get(id) !== navigation) return new Response(null, { status: 403, headers });
    if (!live) { cancel(id, navigation); return new Response(null, { status: 403, headers }); }
    const { reply } = navigation;
    if (reply.kind === "pending" || reply.kind === "waiting") return redirect(navigation.loadingURL);
    if (reply.kind === "failed") {
      pending.delete(id);
      throw reply.error;
    }
    // Only one consumer owns the saved body.
    if (reply.kind !== "ready") return new Response(null, { status: 403, headers });
    navigation.reply = { kind: "delivered" };
    navigation.deliveries++;
    return watchFirstByte(reply.response, () => committed(id, navigation), () => lost(id, navigation));
  }

  return {
    fetch(request: Request, clientId: string, resultingClientId = ""): Response | Promise<Response> | undefined {
      const url = new URL(request.url);
      url.hash = "";
      if (url.origin !== scope.origin) return;
      if (url.pathname.startsWith(loading.pathname)) return loadingRequest(request, url, clientId, resultingClientId);
      if (request.mode !== "navigate" || request.method !== "GET" || !guest.test(url.pathname)) return;
      const id = token(request.referrer);
      const navigation = id ? pending.get(id) : undefined;
      if (!id || !navigation || navigation.url !== url.href) return begin(request, clientId, url.href);
      if (navigation.reply.kind !== "committed" && navigation.reply.kind !== "lost") return deliver(id, navigation);
      // A finished loading document's own link starts a new preview request.
      cancel(id, navigation);
      return begin(request, clientId, url.href);
    },
  };
}

function loadingState(reply: Reply): LoadingState {
  if (reply.kind === "waiting" || reply.kind === "pending") return "waiting";
  if (reply.kind === "failed") return "ready";
  return reply.kind;
}

/** Passes a delivered body through and reports whether its first byte reached the page. */
function watchFirstByte(response: Response, committed: () => void, lost: () => void): Response {
  const source = response.body;
  if (!source) {
    committed();
    return response;
  }
  const reader = source.getReader();
  let started = false;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await reader.read();
      } catch (error) {
        if (!started) lost();
        controller.error(error);
        return;
      }
      if (!started) committed();
      started = true;
      if (chunk.done) controller.close();
      else controller.enqueue(chunk.value);
    },
    cancel(reason) {
      if (!started) lost();
      return reader.cancel(reason);
    },
  }, { highWaterMark: 0 });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

/** Serialized into the temporary same-origin loading document. */
function waitForPreview(input: { url: string; status: string; cancel: string }): void {
  let navigating = false;
  let stopped = false;
  let controller = new AbortController();
  const target = new URL(input.url);
  target.hash = location.hash;
  // Reloading this document cannot help once its request is gone, so offer the preview itself.
  function failed(): void {
    const message = document.querySelector('[role="status"]');
    if (!message) return;
    const link = document.createElement("a");
    link.href = target.href;
    link.textContent = "Try again";
    message.replaceChildren("The preview request failed. ", link);
  }
  addEventListener("pagehide", () => {
    stopped = true;
    controller.abort();
    void fetch(input.cancel, { method: "POST", keepalive: true }).catch(() => {});
  }, { once: true });
  async function state(): Promise<unknown> {
    controller = new AbortController();
    const response = await fetch(input.status, { cache: "no-store", signal: controller.signal });
    if (!response.ok) throw new Error("The preview request is no longer available.");
    const value: unknown = await response.json();
    return value && typeof value === "object" && "state" in value ? value.state : undefined;
  }
  async function poll(): Promise<void> {
    if (stopped) return;
    let current: unknown;
    try {
      current = await state();
    } catch {
      if (!stopped) failed();
      return;
    }
    if (stopped || current === "committed") return;
    if (current === "lost") {
      failed();
      return;
    }
    if (current === "waiting") navigating = false;
    // Keep watching after navigating: WebKit keeps this document when nothing of the guest's
    // response reached it, and the worker then asks the guest again.
    if (current === "ready" && !navigating) {
      navigating = true;
      location.replace(target.href);
    }
    setTimeout(() => { void poll(); }, 250);
  }
  void poll();
}
