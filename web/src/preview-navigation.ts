interface NavigationOptions {
  scope: string;
  clients: { get(id: string): Promise<{ readonly url: string } | undefined> };
  fetch(request: Request, clientId: string, signal?: AbortSignal): Promise<Response>;
  /** Retry transient 502 preview-SW responses up to this many ms while the loading client stays open. */
  transientRetryMs?: number;
  /** Backoff steps (ms) between transient retries. */
  retryDelaysMs?: readonly number[];
  /** How long a loading document waits for its guest document to replace it before it recovers. */
  stallMs?: number;
  /** How long a delivered navigation stays known, so a request from its loading document is a retry. */
  deliveredTtlMs?: number;
}

type Reply = { kind: "waiting"; request: Request; clientId: string } | { kind: "pending" } | { kind: "ready"; response: Response } | { kind: "failed"; error: unknown } | { kind: "delivered" };
interface Navigation { url: string; loadingURL: string; clientId: string; document: number; attempt: number; reply: Reply; controller: AbortController; abortWait?: () => void }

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
    const input = JSON.stringify({ url: navigation.url, status: `${navigation.loadingURL}/status`, cancel: `${navigation.loadingURL}/cancel/${++navigation.document}`, stallMs: options.stallMs ?? 10_000, retry: navigation.attempt === 0 }).replaceAll("<", "\\u003c");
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
    const { request, clientId } = navigation.reply;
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
    if (!navigation || navigation.reply.kind === "delivered") return new Response("Preview request is no longer available.", { status: 410, headers });
    if (url.href === navigation.loadingURL && request.mode === "navigate") return waiting(navigation, resultingClientId);
    if (request.referrer !== navigation.loadingURL || clientId !== navigation.clientId) return new Response(null, { status: 403, headers });
    if (url.href === `${navigation.loadingURL}/status` && request.method === "GET") {
      start(id, navigation);
      return Response.json({ ready: navigation.reply.kind === "ready" || navigation.reply.kind === "failed" }, { headers });
    }
    if (url.href.startsWith(`${navigation.loadingURL}/cancel/`) && request.method === "POST") {
      if (url.href === `${navigation.loadingURL}/cancel/${navigation.document}`) cancel(id, navigation);
      return new Response(null, { status: 204, headers });
    }
    return new Response(null, { status: 404, headers });
  }

  function begin(request: Request, clientId: string, url: string, attempt = 0): Response {
    const id = crypto.randomUUID();
    const navigation: Navigation = { url, loadingURL: new URL(id, loading).href, clientId: "", document: 0, attempt, reply: { kind: "waiting", request, clientId }, controller: new AbortController() };
    pending.set(id, navigation);
    return redirect(navigation.loadingURL);
  }

  async function deliver(id: string, navigation: Navigation): Promise<Response> {
    const live = await hasLoadingClient(navigation);
    if (pending.get(id) !== navigation) return new Response(null, { status: 403, headers });
    if (!live) { cancel(id, navigation); return new Response(null, { status: 403, headers }); }
    if (navigation.reply.kind === "pending" || navigation.reply.kind === "waiting") return redirect(navigation.loadingURL);
    if (navigation.reply.kind === "delivered") return new Response(null, { status: 403, headers });
    if (navigation.reply.kind === "failed") {
      pending.delete(id);
      throw navigation.reply.error;
    }
    // The navigation can still fail before the guest document commits; WebKit then keeps the
    // loading document. Keep the entry for a while, so the loading document's next request for
    // the same URL is recognized as a retry.
    const { response } = navigation.reply;
    navigation.reply = { kind: "delivered" };
    setTimeout(() => { if (pending.get(id) === navigation) pending.delete(id); }, options.deliveredTtlMs ?? 30_000);
    return response;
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
      if (navigation.reply.kind !== "delivered") return deliver(id, navigation);
      pending.delete(id);
      return begin(request, clientId, url.href, navigation.attempt + 1);
    },
  };
}

/** Serialized into the temporary same-origin loading document. */
function waitForPreview(input: { url: string; status: string; cancel: string; stallMs: number; retry: boolean }): void {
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
    if (!navigating) void fetch(input.cancel, { method: "POST", keepalive: true }).catch(() => {});
  }, { once: true });
  async function poll(): Promise<void> {
    if (stopped) return;
    controller = new AbortController();
    try {
      const response = await fetch(input.status, { cache: "no-store", signal: controller.signal });
      if (stopped) return;
      if (!response.ok) throw new Error("The preview request is no longer available.");
      const state: unknown = await response.json();
      if (stopped) return;
      if (state && typeof state === "object" && "ready" in state && state.ready === true) {
        navigating = true;
        controller.abort();
        location.replace(target.href);
        // A navigation that fails before the guest document commits leaves this document in place
        // (WebKit). Request the preview once more, then say so instead of waiting forever.
        setTimeout(() => {
          if (stopped) return;
          if (input.retry) location.replace(target.href);
          else failed();
        }, input.stallMs);
        return;
      }
      setTimeout(() => { void poll(); }, 250);
    } catch {
      if (stopped || controller.signal.aborted) return;
      failed();
    }
  }
  void poll();
}
