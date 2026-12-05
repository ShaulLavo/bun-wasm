interface NavigationOptions {
  scope: string;
  clients: { get(id: string): Promise<{ readonly url: string } | undefined> };
  fetch(request: Request, clientId: string, signal?: AbortSignal): Promise<Response>;
  /** Retry transient 502 preview-SW responses up to this many ms while the loading client stays open. */
  transientRetryMs?: number;
  /** Backoff steps (ms) between transient retries. */
  retryDelaysMs?: readonly number[];
  /** How long a loading document may outlive its navigation before it offers to try again. */
  stallMs?: number;
}

/**
 * `delivered`: the saved response went to the loading document's navigation. `committed`: a byte of
 * its body left the worker, as a download when `download` is set. `redirected`: it was a redirect,
 * whose follow-up is a new navigation. `lost`: its body failed or was cancelled before any byte
 * left the worker.
 */
type Reply = { kind: "waiting" } | { kind: "pending" } | { kind: "ready"; response: Response } | { kind: "failed"; error: unknown } | { kind: "delivered"; download: boolean } | { kind: "committed"; download: boolean } | { kind: "redirected" } | { kind: "lost" };
/** `seen`: the loading document has read a final state, so nothing needs the entry any more. */
interface Navigation { url: string; loadingURL: string; clientId: string; document: number; request: Request; requester: string; reply: Reply; seen: boolean; controller: AbortController; abortWait?: () => void }
type LoadingState = "waiting" | "ready" | "delivered" | "committed" | "downloaded" | "lost";

/** Navigations with a loading document, counting every state. Beyond it, the oldest one whose
 * loading document has read its final state is dropped, or the new navigation is answered plainly. */
const maxNavigations = 64;
const redirects = new Set([301, 302, 303, 307, 308]);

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
    // A delivered response belongs to the guest document's navigation now.
    if (navigation.reply.kind === "delivered" || navigation.reply.kind === "committed" || navigation.reply.kind === "redirected") return;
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
    const input = JSON.stringify({ url: navigation.url, status: `${navigation.loadingURL}/status`, cancel: `${navigation.loadingURL}/cancel/${++navigation.document}`, stallMs: options.stallMs ?? 30_000 }).replaceAll("<", "\\u003c");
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
      const state = loadingState(navigation.reply);
      if (state === "committed" || state === "downloaded" || state === "lost") navigation.seen = true;
      return Response.json({ state }, { headers });
    }
    if (url.href.startsWith(`${navigation.loadingURL}/cancel/`) && request.method === "POST") {
      if (url.href === `${navigation.loadingURL}/cancel/${navigation.document}`) cancel(id, navigation);
      return new Response(null, { status: 204, headers });
    }
    return new Response(null, { status: 404, headers });
  }

  /** Makes room by dropping the oldest navigation whose loading document already read its final
   * state. False when every entry is still needed. */
  function room(): boolean {
    if (pending.size < maxNavigations) return true;
    for (const [id, navigation] of pending) {
      if (!navigation.seen) continue;
      pending.delete(id);
      return true;
    }
    return false;
  }

  function begin(request: Request, clientId: string, url: string): Response | undefined {
    // Without room, the navigation goes to the guest directly, as before loading documents.
    if (!room()) return;
    const id = crypto.randomUUID();
    const navigation: Navigation = { url, loadingURL: new URL(id, loading).href, clientId: "", document: 0, request, requester: clientId, reply: { kind: "waiting" }, seen: false, controller: new AbortController() };
    pending.set(id, navigation);
    return redirect(navigation.loadingURL);
  }

  /** WebKit keeps the loading document when its navigation fails before the first byte. The
   * loading document then shows the failure; it never requests the guest again on its own. */
  function settle(id: string, navigation: Navigation, reached: boolean): void {
    if (pending.get(id) !== navigation || navigation.reply.kind !== "delivered") return;
    navigation.reply = reached ? { kind: "committed", download: navigation.reply.download } : { kind: "lost" };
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
    // Only one consumer owns the saved response.
    if (reply.kind !== "ready") return new Response(null, { status: 403, headers });
    // The browser follows a redirect without reading its body; the follow-up is a new navigation.
    if (redirects.has(reply.response.status)) {
      navigation.reply = { kind: "redirected" };
      return reply.response;
    }
    // A download leaves the loading document in place, so it must not read as a stalled navigation.
    const download = /^\s*attachment/i.test(reply.response.headers.get("content-disposition") ?? "");
    navigation.reply = { kind: "delivered", download };
    return watchFirstByte(reply.response, reached => settle(id, navigation, reached));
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
      // A redirect's follow-up is a new navigation. The redirected entry stays settled, so its
      // loading document stops quietly until the follow-up replaces it.
      if (navigation.reply.kind !== "redirected") return deliver(id, navigation);
      return begin(request, clientId, url.href);
    },
  };
}

function loadingState(reply: Reply): LoadingState {
  if (reply.kind === "waiting" || reply.kind === "pending") return "waiting";
  if (reply.kind === "failed") return "ready";
  if (reply.kind === "redirected") return "committed";
  if (reply.kind === "committed" && reply.download) return "downloaded";
  return reply.kind;
}

/** Passes a delivered body through and reports once whether any byte of it reached the page. */
function watchFirstByte(response: Response, settled: (reached: boolean) => void): Response {
  const source = response.body;
  if (!source) {
    settled(true);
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
        if (!started) settled(false);
        started = true;
        controller.error(error);
        return;
      }
      // An empty body is an empty document; an empty chunk is not yet a byte.
      if (!started && (chunk.done || chunk.value.byteLength > 0)) {
        started = true;
        settled(true);
      }
      if (chunk.done) controller.close();
      else controller.enqueue(chunk.value);
    },
    cancel(reason) {
      if (!started) settled(false);
      started = true;
      return reader.cancel(reason);
    },
  }, { highWaterMark: 0 });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

/** Serialized into the temporary same-origin loading document. */
function waitForPreview(input: { url: string; status: string; cancel: string; stallMs: number }): void {
  let navigating = false;
  let stopped = false;
  let settled = false;
  let unanswered = 0;
  let controller = new AbortController();
  // The fragment can change while this document waits, so read it when it is needed.
  function target(): string {
    const url = new URL(input.url);
    url.hash = location.hash;
    return url.href;
  }
  // Reloading this document cannot help once its request is gone. The link sends no referrer, so
  // the worker starts a new preview request for it.
  function failed(): void {
    if (stopped || settled) return;
    settled = true;
    const message = document.querySelector('[role="status"]');
    if (!message) return;
    const link = document.createElement("a");
    link.href = target();
    link.rel = "noreferrer";
    link.textContent = "Try again";
    message.replaceChildren("The preview request failed. ", link);
  }
  addEventListener("pagehide", () => {
    stopped = true;
    controller.abort();
    void fetch(input.cancel, { method: "POST", keepalive: true }).catch(() => {});
  }, { once: true });
  function navigate(): void {
    navigating = true;
    location.replace(target());
    // The guest document replaces this one when its navigation commits. If this document is still
    // here long after, the navigation never reached the page, whatever the worker saw. The link
    // only offers a new request; a navigation still under way still replaces this document.
    setTimeout(failed, input.stallMs);
  }
  async function state(): Promise<unknown> {
    controller = new AbortController();
    const response = await fetch(input.status, { cache: "no-store", signal: controller.signal });
    if (!response.ok) return "gone";
    const value: unknown = await response.json();
    return value && typeof value === "object" && "state" in value ? value.state : undefined;
  }
  async function poll(): Promise<void> {
    if (stopped || settled) return;
    let current: unknown;
    try {
      current = await state();
    } catch {
      // A status request the browser dropped is not the worker's answer. WebKit drops every one
      // while this document's navigation is provisional, however long its first byte takes, so
      // only a wait that never navigated gives up.
      if (!navigating && ++unanswered >= 4) failed();
      else next();
      return;
    }
    unanswered = 0;
    if (stopped || settled) return;
    // A download leaves this document in place for good; that is its success.
    if (current === "downloaded") {
      settled = true;
      return;
    }
    // The stall bound keeps watching a committed navigation.
    if (current === "committed") return;
    if (current === "lost" || current === "gone") {
      failed();
      return;
    }
    if (current === "ready" && !navigating) navigate();
    next();
  }
  // Once navigating, the answer is only needed if the navigation fails, so ask less often.
  function next(): void {
    setTimeout(() => { void poll(); }, navigating ? 1000 : 250);
  }
  void poll();
}
