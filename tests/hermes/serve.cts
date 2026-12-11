const server = Bun.serve({
  port: 0,
  fetch: (req: Request) => new Response(`hello from ${new URL(req.url).pathname}`),
});
// CommonJS guest: no top-level await, and a failed request still surfaces as an unhandled rejection.
void fetch(`http://127.0.0.1:${server.port}/hermes`)
  .then(res => res.text().then(body => console.log(res.status, body)))
  .finally(() => { void server.stop(); });
