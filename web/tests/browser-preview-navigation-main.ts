import { Previews } from "../src/preview";
import type { PreviewServer } from "waffle/preview";

type PreviewSink = Parameters<PreviewServer["request"]>[2];

const previews = new Previews();
const requests = new Map<string, PreviewSink[]>();
previews.register(5173, {
  request(_port, request, sink) {
    const sinks = requests.get(request.target) ?? [];
    sinks.push(sink);
    requests.set(request.target, sinks);
    return true;
  },
  connect() { return null; },
});
Reflect.set(globalThis, "navigationFixture", {
  ready: previews.ready,
  url: (path: string) => previews.url(5173, path),
  count: (target: string) => requests.get(target)?.length ?? 0,
  answer(target: string, status: number, body: string) {
    const sink = requests.get(target)?.at(-1);
    if (!sink) throw new Error("Missing original guest request");
    sink.head({ status, statusText: "Guest status", headers: [["content-type", "text/html"], ["x-guest-response", "original"], ["referrer-policy", "no-referrer"]] });
    // One small chunk: its backpressure promise is irrelevant before the sink finishes.
    void sink.data(new TextEncoder().encode(`<!doctype html><body><h1>${body}</h1></body>`));
    sink.end();
  },
  /** Answers the latest request with only its head; `finish` sends the body. */
  head(target: string, disposition: string) {
    const sink = requests.get(target)?.at(-1);
    if (!sink) throw new Error("Missing original guest request");
    sink.head({ status: 200, statusText: "Guest status", headers: disposition ? [["content-type", "text/html"], ["content-disposition", disposition]] : [["content-type", "text/html"]] });
  },
  finish(target: string, body: string) {
    const sink = requests.get(target)?.at(-1);
    if (!sink) throw new Error("Missing original guest request");
    // One small chunk: its backpressure promise is irrelevant before the sink finishes.
    void sink.data(new TextEncoder().encode(`<!doctype html><body><h1>${body}</h1></body>`));
    sink.end();
  },
  /** Answers the latest request with a head, then fails its body before any byte arrives. */
  fail(target: string, delayMs: number) {
    const sink = requests.get(target)?.at(-1);
    if (!sink) throw new Error("Missing original guest request");
    sink.head({ status: 200, statusText: "Guest status", headers: [["content-type", "text/html"]] });
    if (delayMs === 0) sink.error("Injected final-hop failure");
    else setTimeout(() => sink.error("Injected final-hop failure"), delayMs);
  },
  /** Answers the latest request with a head and one chunk, then fails the body at once. */
  partial(target: string) {
    const sink = requests.get(target)?.at(-1);
    if (!sink) throw new Error("Missing original guest request");
    sink.head({ status: 200, statusText: "Guest status", headers: [["content-type", "text/html"]] });
    // One small chunk: its backpressure promise is irrelevant before the sink finishes.
    void sink.data(new TextEncoder().encode("<!doctype html><body><h1>Partial guest"));
    sink.error("Injected failure after the first chunk");
  },
  /** Answers the latest request with a redirect, with a body, to `location`. */
  redirect(target: string, location: string) {
    const sink = requests.get(target)?.at(-1);
    if (!sink) throw new Error("Missing original guest request");
    sink.head({ status: 302, statusText: "Found", headers: [["location", location], ["content-type", "text/html"], ["cross-origin-embedder-policy", "require-corp"]] });
    // One small chunk: its backpressure promise is irrelevant before the sink finishes.
    void sink.data(new TextEncoder().encode("<!doctype html><p>Moved</p>"));
    sink.end();
  },
});
