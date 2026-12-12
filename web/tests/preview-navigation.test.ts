import { expect, test } from "bun:test";
import { previewNavigations } from "../src/preview-navigation";

const scope = "https://example.test/app/__preview/";
const url = scope + "5173/page?query=one";
function request(target: string, referrer = "", method = "GET"): Request {
  return Object.defineProperty(new Request(target, { method }), "referrer", { value: referrer });
}
function navigation(target = url, referrer = ""): Request {
  return Object.defineProperty(request(target, referrer), "mode", { value: "navigate" });
}
function fixture(extra: { transientRetryMs?: number; retryDelaysMs?: readonly number[] } = {}) {
  const requests: Request[] = [];
  const response = Promise.withResolvers<Response>();
  const responses = [response];
  const clients = new Map<string, { url: string }>();
  const router = previewNavigations({ scope, clients: { async get(id) { return clients.get(id); } }, ...extra, fetch(request) {
    if (requests.length) responses.push(Promise.withResolvers<Response>());
    requests.push(request);
    return responses[requests.length - 1]!.promise;
  } });
  const begin = (target = url) => {
    const result = router.fetch(navigation(target), "owner");
    if (!(result instanceof Response)) throw new Error("Expected immediate loading redirect");
    const loading = result.headers.get("location");
    if (!loading) throw new Error("Missing loading URL");
    clients.set(loading, { url: loading });
    // Opens the loading page and its status stream as a browser would; later reads observe the outcome.
    void router.fetch(navigation(loading), "", loading);
    void router.fetch(request(loading + "/status", loading), loading);
    return loading;
  };
  return { router, response, responses, requests, clients, begin };
}
async function status(router: ReturnType<typeof previewNavigations>, loading: string): Promise<Response> {
  const response = await router.fetch(request(loading + "/status", loading), loading);
  if (!response) throw new Error("Missing loading status response");
  return response;
}
async function until(accept: () => boolean | Promise<boolean>): Promise<void> {
  while (!await accept()) await Bun.sleep(0);
}
async function ready(router: ReturnType<typeof previewNavigations>, loading: string): Promise<void> {
  await until(async () => (await (await status(router, loading)).json()).state === "ready");
}

// Redirects a navigation to its loading page, then opens that page and its status stream as a
// browser would; later reads observe the outcome.
async function openLoadingPage(router: ReturnType<typeof previewNavigations>, clients: Map<string, { url: string }>): Promise<string> {
  const redirect = router.fetch(navigation(url), "owner");
  if (!(redirect instanceof Response)) throw new Error("Expected redirect");
  const loading = redirect.headers.get("location")!;
  clients.set(loading, { url: loading });
  void router.fetch(navigation(loading), "", loading);
  void router.fetch(request(loading + "/status", loading), loading);
  await ready(router, loading);
  return loading;
}

test("loading navigation hands back the original status, headers and stream without another guest request", async () => {
  const { router, requests, response, begin } = fixture();
  const loading = begin();
  expect(await (await status(router, loading)).json()).toEqual({ state: "waiting" });
  const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode("guest body")); controller.close(); } });
  const original = new Response(body, { status: 451, statusText: "Unavailable For Legal Reasons", headers: { "x-guest": "preserved", "content-security-policy": "default-src 'none'", "content-type": "text/plain" } });
  response.resolve(original);
  await ready(router, loading);
  expect(await (await status(router, loading)).json()).toEqual({ state: "ready" });
  const delivered = await router.fetch(navigation(url, loading), "loading-client");
  expect(delivered?.status).toBe(451);
  expect(delivered?.statusText).toBe("Unavailable For Legal Reasons");
  expect(delivered?.headers.get("x-guest")).toBe("preserved");
  expect(delivered?.headers.get("content-security-policy")).toBe("default-src 'none'");
  expect(await delivered?.text()).toBe("guest body");
  expect(requests).toHaveLength(1);
  expect(requests[0]?.url).toBe(url);
  expect(await (await status(router, loading)).json()).toEqual({ state: "committed" });
  await router.fetch(request(loading + "/cancel/1", loading, "POST"), loading);
  expect((await status(router, loading)).status).toBe(410);
});

test("same-URL navigations have separate loading identities and reject foreign status requests", async () => {
  const { router, response, responses, begin } = fixture();
  const first = begin();
  const second = begin();
  expect(first).not.toBe(second);
  expect((await router.fetch(request(first + "/status", second), "other"))?.status).toBe(403);
  expect(await (await status(router, first)).json()).toEqual({ state: "waiting" });
  response.resolve(new Response("done"));
  await response.promise;
  expect((await router.fetch(navigation(url, first), "first"))?.status).toBe(200);
  expect(await (await status(router, second)).json()).toEqual({ state: "waiting" });
  responses[1]!.resolve(new Response("second response"));
  await ready(router, second);
  expect(await (await status(router, second)).json()).toEqual({ state: "ready" });
  await router.fetch(request(second + "/cancel/1", second, "POST"), second);
});

test("closing a loading page cancels a late body and releases its pending response", async () => {
  const { router, response, begin } = fixture();
  const loading = begin();
  let cancelled = false;
  expect((await router.fetch(request(loading + "/cancel/1", loading, "POST"), loading))?.status).toBe(204);
  response.resolve(new Response(new ReadableStream({ cancel() { cancelled = true; } })));
  await until(() => cancelled);
  expect(cancelled).toBe(true);
  expect((await status(router, loading)).status).toBe(410);
});

test("closing a loaded waiting response cancels the stream", async () => {
  const { router, response, begin } = fixture();
  const loading = begin();
  let cancelled = false;
  response.resolve(new Response(new ReadableStream({ cancel() { cancelled = true; } })));
  await ready(router, loading);
  await router.fetch(request(loading + "/cancel/1", loading, "POST"), loading);
  expect(cancelled).toBe(true);
});

test("a failed guest request remains a failure when the loading page returns to the application URL", async () => {
  const { router, response, begin } = fixture();
  const loading = begin();
  const failure = new TypeError("Original guest request failure");
  response.reject(failure);
  await response.promise.catch(() => {});
  expect(await (await status(router, loading)).json()).toEqual({ state: "ready" });
  await expect(router.fetch(navigation(url, loading), "loader")).rejects.toBe(failure);
  expect((await status(router, loading)).status).toBe(410);
});

test("subresources, other origins and non-GET navigations keep their existing routing", () => {
  const { router, requests } = fixture();
  expect(router.fetch(new Request(url), "owner")).toBeUndefined();
  expect(router.fetch(navigation("https://other.test/__preview/5173/"), "owner")).toBeUndefined();
  expect(router.fetch(navigation("https://example.test/app/other"), "owner")).toBeUndefined();
  const post = Object.defineProperty(new Request(url, { method: "POST", body: "keep the body" }), "mode", { value: "navigate" });
  expect(router.fetch(post, "owner")).toBeUndefined();
  expect(requests).toHaveLength(0);
});

test("a replaced loading document cannot cancel its replacement's request", async () => {
  const { router, response, begin } = fixture();
  const loading = begin();
  await router.fetch(navigation(loading), "", loading);
  await router.fetch(request(loading + "/cancel/1", loading, "POST"), loading);
  expect(await (await status(router, loading)).json()).toEqual({ state: "waiting" });
  response.resolve(new Response("Reloaded preview"));
  await response.promise;
  expect(await (await router.fetch(navigation(url, loading), "replacement-document"))?.text()).toBe("Reloaded preview");
});

test("only the bound loading client can poll or cancel, and a closed client cannot deliver a saved body", async () => {
  const { router, response, clients, begin } = fixture();
  const loading = begin();
  expect((await router.fetch(request(loading + "/status", loading), "foreign-client"))?.status).toBe(403);
  expect((await router.fetch(request(loading + "/cancel/1", loading, "POST"), "foreign-client"))?.status).toBe(403);
  response.resolve(new Response("owned body"));
  await response.promise;
  clients.delete(loading);
  expect((await router.fetch(navigation(url, loading), "", "new-document"))?.status).toBe(403);
  expect((await status(router, loading)).status).toBe(410);
});

test("simultaneous consumers cannot both own the saved response body", async () => {
  const { router, response, begin } = fixture();
  const loading = begin();
  response.resolve(new Response("one owner"));
  await ready(router, loading);
  const results = await Promise.all([
    router.fetch(navigation(url, loading), "", "first-result"),
    router.fetch(navigation(url, loading), "", "second-result"),
  ]);
  expect(results.map(result => result?.status).toSorted()).toEqual([200, 403]);
  expect(await results.find(result => result?.status === 200)?.text()).toBe("one owner");
});

/** Runs the loading document's served script against the router, with timers run on demand. */
async function loadingDocument(target: { router: ReturnType<typeof previewNavigations> }, loading: string) {
  const page = await target.router.fetch(navigation(loading), "", loading);
  const script = /<script>(.*)<\/script>/s.exec(await page?.text() ?? "")?.[1];
  if (!script) throw new Error("Missing loading document script");
  const replaced: string[] = [];
  const timers: (() => void)[] = [];
  const stalls: (() => void)[] = [];
  let text = "Waiting for the development server…";
  type Element = { href: string; rel: string; textContent: string; append(...parts: (Element | string)[]): void };
  const element = (): Element => {
    const created: Element = { href: "", rel: "", textContent: "", append(...parts) { created.textContent += parts.map(part => typeof part === "string" ? part : part.textContent).join(""); } };
    return created;
  };
  let link: Element | undefined;
  const notes: string[] = [];
  let dropped = 0;
  let lostReplies = 0;
  let statusRequests = 0;
  const status = { replaceChildren: (...parts: ({ textContent: string } | string)[]) => { text = parts.map(part => typeof part === "string" ? part : part.textContent).join(""); } };
  const scope = {
    location: { hash: "", replace(next: string) { replaced.push(next); } },
    document: {
      querySelector: () => status,
      createElement: (tag: string) => tag === "a" ? (link = element()) : element(),
      body: { append: (note: Element) => { notes.push(note.textContent); } },
    },
    addEventListener() {},
    // Polls wait at most a second; the stall bound is far longer and runs only on `stall()`.
    setTimeout(callback: () => void, delay: number) { (delay > 1000 ? stalls : timers).push(callback); },
    async fetch(resource: string, init?: RequestInit) {
      if (resource.endsWith("/status")) statusRequests++;
      // A status request the browser drops rejects without reaching the worker.
      if (dropped > 0 && resource.endsWith("/status")) {
        dropped--;
        throw new TypeError("Fetch API cannot load the status due to access control checks.");
      }
      const response = await target.router.fetch(request(resource, loading, init?.method), loading) ?? new Response(null, { status: 404 });
      // The worker answered, but the reply never reached the page.
      if (lostReplies > 0 && resource.endsWith("/status")) {
        lostReplies--;
        throw new TypeError("The status reply was lost.");
      }
      return response;
    },
  };
  new Function(...Object.keys(scope), script)(...Object.values(scope));
  return {
    replaced,
    location: scope.location,
    /** Runs the stall bound, as if the document were still here that long after it navigated. */
    stall() { for (const callback of stalls.splice(0)) callback(); },
    text: () => text,
    link: () => ({ href: link?.href, rel: link?.rel, textContent: link?.textContent }),
    notes,
    statusRequests: () => statusRequests,
    drop(count: number) { dropped = count; },
    loseReplies(count: number) { lostReplies = count; },
    /** Lets the pending poll finish, then runs the next one. False once the document stopped polling. */
    async poll(): Promise<boolean> {
      for (let wait = 0; wait < 50 && timers.length === 0; wait++) await Bun.sleep(2);
      const next = timers.shift();
      if (!next) return false;
      next();
      return true;
    },
    /** Polls until the document stops, failing if it is still polling after `limit` polls. */
    async settle(limit = 100): Promise<void> {
      for (let polls = 0; polls < limit; polls++) if (!await this.poll()) return;
      throw new Error("The loading document never stopped polling");
    },
  };
}
const failureText = "The preview request failed. Try again";
function failingBody(): Response {
  return new Response(new ReadableStream({ pull(controller) { controller.error(new TypeError("Final hop lost")); } }), { headers: { "content-type": "text/html" } });
}
async function navigated(page: Awaited<ReturnType<typeof loadingDocument>>): Promise<void> {
  await until(async () => { await page.poll(); return page.replaced.length === 1; });
}

test("a final hop that loses its body before any byte shows the failure, and only its link asks the guest again", async () => {
  const { router, requests, response, begin } = fixture();
  const loading = begin();
  const page = await loadingDocument({ router }, loading);
  response.resolve(failingBody());
  await navigated(page);
  const delivered = await router.fetch(navigation(url, loading), "");
  await expect(delivered!.text()).rejects.toThrow("Final hop lost");
  await page.settle();
  expect(page.text()).toBe(failureText);
  expect(page.replaced).toEqual([url]);
  expect(requests).toHaveLength(1);
  // The link sends no referrer, so it starts a new preview request.
  expect(page.link()).toEqual({ href: url, rel: "noreferrer", textContent: "Try again" });
  expect(page.notes).toEqual([]);
  expect((await router.fetch(navigation(url), ""))?.headers.get("location")).not.toBe(loading);
});

test("a loading document whose request is gone after it navigated keeps waiting, offers a reload, and never navigates again", async () => {
  const { router, response, begin } = fixture();
  const loading = begin();
  const target = { router };
  const page = await loadingDocument(target, loading);
  response.resolve(new Response("guest"));
  await navigated(page);
  // The worker lost its state, for example after a restart.
  target.router = fixture().router;
  await page.settle();
  expect(page.text()).toBe("Waiting for the development server…");
  expect(page.notes).toEqual(["Taking longer than expected? Reload preview"]);
  expect(page.link()).toEqual({ href: url, rel: "noreferrer", textContent: "Reload preview" });
  expect(page.replaced).toEqual([url]);
});

test("a status request the browser drops is asked again instead of ending the wait", async () => {
  const { router, requests, response, begin } = fixture();
  const loading = begin();
  const page = await loadingDocument({ router }, loading);
  page.drop(3);
  for (let poll = 0; poll < 3; poll++) await page.poll();
  expect(page.text()).toBe("Waiting for the development server…");
  response.resolve(new Response("guest"));
  await navigated(page);
  expect(await (await router.fetch(navigation(url, loading), ""))?.text()).toBe("guest");
  await page.settle();
  expect(page.text()).toBe("Waiting for the development server…");
  expect(requests).toHaveLength(1);
});

test("status requests dropped while its navigation is provisional never end the wait", async () => {
  const { router, requests, response, begin } = fixture();
  const loading = begin();
  const page = await loadingDocument({ router }, loading);
  response.resolve(failingBody());
  await navigated(page);
  // WebKit drops every status request while the navigation waits for its first byte.
  page.drop(20);
  for (let poll = 0; poll < 20; poll++) await page.poll();
  expect(page.text()).toBe("Waiting for the development server…");
  await expect((await router.fetch(navigation(url, loading), ""))!.text()).rejects.toThrow("Final hop lost");
  await page.settle();
  expect(page.text()).toBe(failureText);
  expect(requests).toHaveLength(1);
});

test("a status that keeps going unanswered before any navigation ends the wait with the failure", async () => {
  const { router, begin } = fixture();
  const page = await loadingDocument({ router }, begin());
  page.drop(4);
  await page.settle();
  expect(page.text()).toBe(failureText);
});

test("a delivered response whose first byte reached the page is never requested again, even when its body fails later", async () => {
  const { router, requests, response, begin } = fixture();
  const loading = begin();
  const page = await loadingDocument({ router }, loading);
  let fail: (error: Error) => void = () => {};
  response.resolve(new Response(new ReadableStream({ start(controller) {
    controller.enqueue(new TextEncoder().encode("first byte"));
    fail = error => controller.error(error);
  } }), { headers: { "content-disposition": "attachment" } }));
  await navigated(page);
  const reader = (await router.fetch(navigation(url, loading), ""))!.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe("first byte");
  fail(new TypeError("Later failure"));
  await expect(reader.read()).rejects.toThrow("Later failure");
  await page.settle();
  expect(page.text()).toBe("Waiting for the development server…");
  expect(page.replaced).toEqual([url]);
  expect(requests).toHaveLength(1);
});

test("an empty chunk is not a byte that reached the page", async () => {
  const { router, response, begin } = fixture();
  const loading = begin();
  const page = await loadingDocument({ router }, loading);
  let fail: (error: Error) => void = () => {};
  response.resolve(new Response(new ReadableStream({ start(controller) {
    controller.enqueue(new Uint8Array(0));
    fail = error => controller.error(error);
  } })));
  await navigated(page);
  const reader = (await router.fetch(navigation(url, loading), ""))!.body!.getReader();
  expect((await reader.read()).value?.byteLength).toBe(0);
  expect(await (await status(router, loading)).json()).toEqual({ state: "delivered" });
  fail(new TypeError("Lost after an empty chunk"));
  await expect(reader.read()).rejects.toThrow("Lost after an empty chunk");
  await page.settle();
  expect(page.text()).toBe(failureText);
});

test("a delivered response whose first byte is slow keeps its navigation", async () => {
  const { router, requests, response, begin } = fixture();
  const loading = begin();
  const page = await loadingDocument({ router }, loading);
  const body = Promise.withResolvers<void>();
  response.resolve(new Response(new ReadableStream({ async pull(controller) {
    await body.promise;
    controller.enqueue(new TextEncoder().encode("late"));
    controller.close();
  } })));
  await navigated(page);
  const delivered = await router.fetch(navigation(url, loading), "");
  const text = delivered!.text();
  for (let poll = 0; poll < 100; poll++) await page.poll();
  expect(await (await status(router, loading)).json()).toEqual({ state: "delivered" });
  body.resolve();
  expect(await text).toBe("late");
  await page.settle();
  expect(page.replaced).toEqual([url]);
  expect(requests).toHaveLength(1);
});

test("a body the browser cancels before any byte, such as a cancelled download, is not requested again", async () => {
  const { router, requests, response, begin } = fixture();
  const loading = begin();
  const page = await loadingDocument({ router }, loading);
  response.resolve(new Response(new ReadableStream({ pull() {} }), { headers: { "content-disposition": "attachment" } }));
  await navigated(page);
  await (await router.fetch(navigation(url, loading), ""))!.body!.cancel();
  await page.settle();
  expect(page.text()).toBe(failureText);
  expect(requests).toHaveLength(1);
});

test("a redirect is not a delivery: its follow-up starts a new navigation and the loading document stops", async () => {
  const { router, requests, response, begin } = fixture();
  const loading = begin();
  const page = await loadingDocument({ router }, loading);
  response.resolve(new Response("Moved", { status: 302, headers: { location: url, "cross-origin-embedder-policy": "require-corp" } }));
  await navigated(page);
  expect((await router.fetch(navigation(url, loading), ""))?.status).toBe(302);
  // The browser follows it without reading the body, keeping the loading document as referrer.
  const followUp = await router.fetch(navigation(url, loading), "");
  expect(followUp?.status).toBe(307);
  expect(followUp?.headers.get("location")).not.toBe(loading);
  await page.settle();
  expect(page.text()).toBe("Waiting for the development server…");
  expect(requests).toHaveLength(1);
});

test("a delivered navigation belongs to its first consumer, before and after its first byte", async () => {
  const { router, requests, response, begin } = fixture();
  const loading = begin();
  response.resolve(new Response("owned"));
  await ready(router, loading);
  const reader = (await router.fetch(navigation(url, loading), ""))!.body!.getReader();
  expect((await router.fetch(navigation(url, loading), ""))?.status).toBe(403);
  expect(await (await status(router, loading)).json()).toEqual({ state: "delivered" });
  expect(new TextDecoder().decode((await reader.read()).value)).toBe("owned");
  expect(await (await status(router, loading)).json()).toEqual({ state: "committed" });
  expect((await router.fetch(navigation(url, loading), ""))?.status).toBe(403);
  expect(requests).toHaveLength(1);
});

test("the cap counts every navigation, drops the oldest settled one, and otherwise answers plainly", async () => {
  const { router, response, begin } = fixture();
  const settled = begin();
  response.resolve(new Response("done"));
  await ready(router, settled);
  await (await router.fetch(navigation(url, settled), ""))?.text();
  const live = Array.from({ length: 63 }, () => begin());
  // The 65th navigation takes the settled one's place.
  begin();
  expect((await status(router, settled)).status).toBe(410);
  // Nothing else may go: the next navigation gets no loading document.
  expect(router.fetch(navigation(url), "owner")).toBeUndefined();
  for (const loading of live) expect((await status(router, loading)).status).toBe(200);
});

test("a fragment changed while the loading document waits is the one it navigates to", async () => {
  const { router, response, begin } = fixture();
  const loading = begin();
  const page = await loadingDocument({ router }, loading);
  page.location.hash = "#changed";
  response.resolve(new Response("guest"));
  await navigated(page);
  expect(page.replaced).toEqual([url + "#changed"]);
});

test("a loading document still here long after it navigated keeps waiting and offers a reload, whatever the worker saw", async () => {
  for (const body of ["read", "unread", "empty"] as const) {
    const { router, requests, response, begin } = fixture();
    const loading = begin();
    const page = await loadingDocument({ router }, loading);
    // A byte that left the worker but never reached the page, a body the browser never read, and a
    // response such as a 204 or a download that completes and leaves this document in place.
    response.resolve(body === "empty" ? new Response(null, { status: 204 }) : new Response("guest", { headers: { "content-disposition": "attachment-extra" } }));
    await navigated(page);
    const delivered = await router.fetch(navigation(url, loading), "");
    if (body !== "unread") {
      await delivered!.text();
      await page.settle();
    }
    for (let poll = 0; poll < 10; poll++) await page.poll();
    expect(page.notes).toEqual([]);
    page.stall();
    expect(page.text()).toBe("Waiting for the development server…");
    expect(page.notes).toEqual(["Taking longer than expected? Reload preview"]);
    expect(page.link()).toEqual({ href: url, rel: "noreferrer", textContent: "Reload preview" });
    expect(requests).toHaveLength(1);
  }
});

test("a loading document that offered a reload stops asking the worker and shows only that offer", async () => {
  const { router, response, begin } = fixture();
  const loading = begin();
  const page = await loadingDocument({ router }, loading);
  let fail: (error: Error) => void = () => {};
  // An attachment whose body stays open without a byte.
  response.resolve(new Response(new ReadableStream({ start(controller) { fail = error => controller.error(error); } }), { headers: { "content-disposition": "attachment" } }));
  await navigated(page);
  const reader = (await router.fetch(navigation(url, loading), ""))!.body!.getReader();
  const read = reader.read().catch(() => undefined);
  for (let poll = 0; poll < 3; poll++) await page.poll();
  page.stall();
  const asked = page.statusRequests();
  expect(await page.poll()).toBe(false);
  fail(new TypeError("Body failed after the offer"));
  await read;
  expect(await page.poll()).toBe(false);
  expect(page.statusRequests()).toBe(asked);
  expect(page.text()).toBe("Waiting for the development server…");
  expect(page.notes).toEqual(["Taking longer than expected? Reload preview"]);
});

test("a navigation dropped by the cap before its loading document got the final state only offers a reload", async () => {
  const { router, response, begin } = fixture();
  const loading = begin();
  const page = await loadingDocument({ router }, loading);
  response.resolve(new Response("done"));
  await navigated(page);
  await (await router.fetch(navigation(url, loading), ""))?.text();
  // The worker answers `committed`, but that reply never reaches the page.
  page.loseReplies(1);
  await page.poll();
  Array.from({ length: 64 }, () => begin());
  expect((await status(router, loading)).status).toBe(410);
  await page.settle();
  expect(page.text()).toBe("Waiting for the development server…");
  expect(page.notes).toEqual(["Taking longer than expected? Reload preview"]);
});

function transient502(onCancel?: () => void): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode("No bun.wasm server is listening on port 5173.\n")); },
    cancel() { onCancel?.(); },
  });
  return new Response(body, { status: 502, headers: { "content-type": "text/plain; charset=utf-8", "x-bun-preview-transient": "1" } });
}

test("transient preview-SW 502 retries across a probe-to-listen gap and cancels discarded bodies", async () => {
  const { router, requests, responses, begin } = fixture({ transientRetryMs: 500, retryDelaysMs: [5, 5] });
  const loading = begin();
  let cancelled = 0;
  responses[0]!.resolve(transient502(() => { cancelled++; }));
  await until(() => requests.length === 2);
  expect(await (await status(router, loading)).json()).toEqual({ state: "waiting" });
  responses[1]!.resolve(transient502(() => { cancelled++; }));
  await until(() => requests.length === 3);
  responses[2]!.resolve(new Response("<h1>Live Vite</h1>", { status: 200, headers: { "content-type": "text/html" } }));
  await ready(router, loading);
  expect(cancelled).toBe(2);
  const delivered = await router.fetch(navigation(url, loading), "loading-client");
  expect(delivered?.status).toBe(200);
  expect(await delivered?.text()).toBe("<h1>Live Vite</h1>");
});

test("non-transient 502 is delivered immediately without retry", async () => {
  const { router, requests, response, begin } = fixture({ transientRetryMs: 500, retryDelaysMs: [5] });
  const loading = begin();
  response.resolve(new Response("guest upstream 502", { status: 502 }));
  await ready(router, loading);
  expect(requests).toHaveLength(1);
  const delivered = await router.fetch(navigation(url, loading), "loading-client");
  expect(delivered?.status).toBe(502);
  expect(await delivered?.text()).toBe("guest upstream 502");
});

test("transient preview-SW 502 stops retrying after the budget expires and delivers the final 502", async () => {
  const clients = new Map<string, { url: string }>();
  let calls = 0;
  const router = previewNavigations({
    scope,
    clients: { async get(id) { return clients.get(id); } },
    transientRetryMs: 30,
    retryDelaysMs: [10],
    async fetch() { calls++; return new Response("No bun.wasm server is listening on port 5173.\n", { status: 502, headers: { "x-bun-preview-transient": "1" } }); },
  });
  const loading = await openLoadingPage(router, clients);
  expect(calls).toBeGreaterThanOrEqual(2);
  const delivered = await router.fetch(navigation(url, loading), "loading-client");
  expect(delivered?.status).toBe(502);
  expect(await delivered?.text()).toContain("No bun.wasm server is listening");
});

test("cancelling a loading document during transient 502 backoff aborts further retries", async () => {
  const { router, requests, responses, begin } = fixture({ transientRetryMs: 500, retryDelaysMs: [200] });
  const loading = begin();
  let cancelled = false;
  responses[0]!.resolve(transient502(() => { cancelled = true; }));
  await Bun.sleep(15);
  expect((await router.fetch(request(loading + "/cancel/1", loading, "POST"), loading))?.status).toBe(204);
  await until(() => cancelled);
  await Bun.sleep(20);
  expect(requests).toHaveLength(1);
  expect((await status(router, loading)).status).toBe(410);
});

test("cancelling during the post-backoff client lookup prevents dispatching another guest fetch", async () => {
  const clients = new Map<string, { url: string }>();
  let lookups = 0;
  let fetches = 0;
  let cancelled = false;
  const secondLookup = Promise.withResolvers<void>();
  const releaseSecondLookup = Promise.withResolvers<void>();
  const router = previewNavigations({
    scope,
    transientRetryMs: 500,
    retryDelaysMs: [5],
    clients: {
      async get(id) {
        lookups++;
        if (lookups === 2) {
          secondLookup.resolve();
          await releaseSecondLookup.promise;
        }
        return clients.get(id);
      },
    },
    async fetch() {
      fetches++;
      return transient502(() => { cancelled = true; });
    },
  });
  const redirect = router.fetch(navigation(url), "owner");
  if (!(redirect instanceof Response)) throw new Error("Expected redirect");
  const loading = redirect.headers.get("location")!;
  clients.set(loading, { url: loading });
  // Opens the loading page and its status stream as a browser would; later reads observe the outcome.
  void router.fetch(navigation(loading), "", loading);
  void router.fetch(request(loading + "/status", loading), loading);
  await secondLookup.promise;
  expect((await router.fetch(request(loading + "/cancel/1", loading, "POST"), loading))?.status).toBe(204);
  releaseSecondLookup.resolve();
  await until(() => cancelled);
  await Bun.sleep(20);
  expect(fetches).toBe(1);
});

test("budget expiring during backoff delivers the held 502 without dispatching an expired retry", async () => {
  const clients = new Map<string, { url: string }>();
  let fetches = 0;
  const router = previewNavigations({
    scope,
    transientRetryMs: 20,
    retryDelaysMs: [40],
    clients: { async get(id) { return clients.get(id); } },
    async fetch() {
      fetches++;
      return new Response(`transient-${fetches}`, { status: 502, headers: { "x-bun-preview-transient": "1" } });
    },
  });
  const loading = await openLoadingPage(router, clients);
  expect(fetches).toBe(1);
  const delivered = await router.fetch(navigation(url, loading), "loading-client");
  expect(delivered?.status).toBe(502);
  expect(await delivered?.text()).toBe("transient-1");
});
