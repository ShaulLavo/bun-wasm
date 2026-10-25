import { expect, test } from "bun:test";
import { nextApps } from "./product-next";
import { measureNextIsr, measureNextPpr, type OracleClock } from "./product-next-oracles";

class Clock implements OracleClock {
  time = 0;
  timers = new Map<object, { at: number; callback: () => void }>();

  now() { return this.time; }

  schedule(callback: () => void, milliseconds: number) {
    const key = {};
    this.timers.set(key, { at: this.time + milliseconds, callback });
    return () => { this.timers.delete(key); };
  }

  async finish<T>(promise: Promise<T>): Promise<T> {
    let settled = false;
    void promise.then(() => { settled = true; }, () => { settled = true; });
    for (let tick = 0; tick < 1000; tick++) {
      await flushMicrotasks();
      if (settled) return promise;
      const next = Array.from(this.timers.entries()).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) throw new Error("Oracle stalled without a deadline");
      this.timers.delete(next[0]);
      this.time = next[1].at;
      next[1].callback();
    }
    throw new Error("Oracle exceeded deterministic scheduler bound");
  }
}

async function flushMicrotasks() {
  for (let step = 0; step < 30; step++) await Promise.resolve();
}

function fixture(id: string) {
  const app = nextApps.find(candidate => candidate.id === id);
  if (!app) throw new Error(`Missing catalog fixture ${id}`);
  const command = app.commands.find(candidate => candidate.name === "start");
  if (!command) throw new Error(`Missing production start ${id}`);
  return { app, command };
}

function marker(id: string) {
  const { command } = fixture(id);
  if (command.check.kind !== "page") throw new Error("Expected real fixture page check");
  return command.check.text;
}

function isrHtml(id: string, generation: number) {
  const generated = `${marker(id)} isr generation:${generation}`;
  return `<main data-isr-generation="${generated}"><h1>${generated}</h1></main>`;
}

function isrRun(id: string, generations: readonly number[]) {
  const clock = new Clock();
  const reads: { at: number; path: string }[] = [];
  const pending = generations.slice();
  let last = 0;
  const promise = measureNextIsr({
    ...fixture(id), clock,
    readResponse: async path => {
      reads.push({ at: clock.now(), path });
      last = pending.shift() ?? last;
      return { status: 200, body: isrHtml(id, last) };
    },
  });
  return { clock, reads, promise };
}

function pprHtml(id: string) {
  const text = `${marker(id)} ppr ppr`;
  return {
    shell: `<main><p data-ppr-shell="true">${text} early-shell</p><p data-ppr-fallback="true">${text} fallback</p>`,
    deferred: `<div hidden id="S:0"><p data-ppr-deferred="true">${text} deferred</p></div>`,
  };
}

function pprRun(id: string, artifact: string | null, chunks: readonly string[]) {
  const clock = new Clock();
  const paths: string[] = [];
  const pending = chunks.slice();
  let closed = 0;
  const promise = measureNextPpr({
    ...fixture(id), clock,
    readArtifact: async path => { paths.push(path); return artifact; },
    openStream: async path => {
      paths.push(path);
      return { status: 200, read: async () => pending.shift() ?? null, close: async () => { closed++; } };
    },
  });
  return { clock, paths, promise, closed: () => closed };
}

for (const major of ["14", "15", "16"]) {
  test(`Next ${major} ISR warms an expired build generation and allows a stale trigger`, async () => {
    const run = isrRun(`next-${major}-pages`, [100, 101, 101, 101, 101, 101, 102]);
    const result = await run.clock.finish(run.promise);
    expect(result.status).toBe("pass");
    expect(run.reads.every(read => read.path === "/isr")).toBe(true);
    const [repeat, trigger] = run.reads.slice(3, 5);
    if (!repeat || !trigger) throw new Error("Missing repeat/trigger evidence");
    expect(trigger.at - repeat.at).toBeGreaterThan(1000);
    expect(run.clock.timers.size).toBe(0);
  });
}

for (const id of ["next-15-app-ppr-experimental", "next-16-app-ppr"]) {
  test(`${id} needs a static shell artifact followed by deferred server markup`, async () => {
    const html = pprHtml(id);
    const run = pprRun(id, html.shell, [html.shell, html.deferred]);
    const result = await run.clock.finish(run.promise);
    expect(result.status).toBe("pass");
    expect(run.paths).toEqual([".next/server/app/ppr.html", "/ppr"]);
    expect(run.closed()).toBe(1);
    expect(run.clock.timers.size).toBe(0);
  });
}

function expectProblem(result: Awaited<ReturnType<typeof measureNextIsr>> | Awaited<ReturnType<typeof measureNextPpr>>, status: "fail" | "blocked", reason: string) {
  expect(result.status).toBe(status);
  if (result.status === "pass") throw new Error("Negative control passed");
  expect(result.blocker).toContain(reason);
}

for (const major of ["14", "15", "16"]) {
  test(`Next ${major} ISR restabilizes when regeneration appears on the immediate repeat`, async () => {
    const run = isrRun(`next-${major}-pages`, [100, 100, 101, 101, 101, 101, 102]);
    const result = await run.clock.finish(run.promise);
    expect(result.status).toBe("pass");
    expect(result.evidence.map(sample => sample.phase)).toEqual(["warm", "warm", "repeat", "warm", "repeat", "trigger", "poll"]);
    const [repeat, trigger] = result.evidence.slice(4, 6);
    if (!repeat || !trigger) throw new Error("Missing restabilized repeat/trigger evidence");
    expect(repeat.generation).toEndWith("generation:101");
    expect(trigger.generation).toBe(repeat.generation);
    expect(trigger.atMs - repeat.atMs).toBeGreaterThan(1000);
    expect(run.reads.length).toBe(7);
    expect(run.clock.timers.size).toBe(0);
  });
}

test("ISR repeated immediate mismatches exhaust the stabilization deadline", async () => {
  const run = isrRun("next-15-pages", Array.from({ length: 220 }, (_value, index) => Math.floor(index / 2)));
  const result = await run.clock.finish(run.promise);
  expectProblem(result, "fail", "deadline");
  expect(result.evidence.some(sample => sample.phase === "repeat")).toBe(true);
  expect(result.evidence.some(sample => sample.phase === "trigger")).toBe(false);
  expect(run.clock.now()).toBe(10_000);
  expect(run.clock.timers.size).toBe(0);
});

test("ISR accepts regeneration already visible on the triggering request", async () => {
  const run = isrRun("next-16-pages", [100, 100, 100, 101]);
  const result = await run.clock.finish(run.promise);
  expect(result.status).toBe("pass");
  expect(result.evidence.map(sample => sample.phase)).toEqual(["warm", "warm", "repeat", "trigger"]);
});

test("constant cached generation fails at the bounded poll deadline", async () => {
  const run = isrRun("next-14-pages", [100]);
  expectProblem(await run.clock.finish(run.promise), "fail", "deadline");
  expect(run.clock.now()).toBe(10_000);
  expect(run.reads.length).toBeLessThan(110);
  expect(run.clock.timers.size).toBe(0);
});

test("uncached SSR never stabilizes and cannot masquerade as ISR", async () => {
  const run = isrRun("next-15-pages", Array.from({ length: 110 }, (_value, index) => index));
  const result = await run.clock.finish(run.promise);
  expectProblem(result, "fail", "deadline");
  expect(result.evidence.every(sample => sample.phase === "warm")).toBe(true);
  expect(run.clock.timers.size).toBe(0);
});

for (const body of [
  '<script>self.__next_f.push(["data-isr-generation", "100"])</script>',
  '<script>const value = \'<main data-isr-generation="bun-wasm product matrix next-15-pages-server isr generation:100">\';</script>',
  '<main data-isr-generation="wrong fixture isr generation:100">',
  isrHtml("next-15-pages", 100).repeat(2),
]) {
  test("ISR rejects missing, wrong, duplicate or script-only generation markup", async () => {
    const clock = new Clock();
    const result = await clock.finish(measureNextIsr({ ...fixture("next-15-pages"), clock, readResponse: async () => ({ status: 200, body }) }));
    expectProblem(result, "fail", "unique server-rendered generation");
  });
}

const nonProductionContexts = ["isr", "ppr"].flatMap(kind => ["dev", "build", "preview"].map(stage => ({ kind, stage })));
for (const { kind, stage } of nonProductionContexts) {
  test(`${kind} never runs on ${stage}`, async () => {
    const context = fixture(kind === "isr" ? "next-15-pages" : "next-15-app-ppr-experimental");
    let reads = 0;
    const command = { ...context.command, name: stage };
    const result = kind === "isr"
      ? await measureNextIsr({ ...context, command, readResponse: async () => { reads++; return null; } })
      : await measureNextPpr({ ...context, command, readArtifact: async () => { reads++; return null; } });
    expectProblem(result, "blocked", "production next start");
    expect(reads).toBe(0);
  });
}

test("unverified Next pins stay blocked", async () => {
  const context = fixture("next-15-pages");
  const app = { ...context.app, dependencies: { ...context.app.dependencies, next: "15.5.7" } };
  expectProblem(await measureNextIsr({ ...context, app, readResponse: async () => null }), "blocked", "unverified Next pin");
});

test("unsupported ISR/PPR fixtures stay blocked", async () => {
  expectProblem(await measureNextPpr({ ...fixture("next-14-pages"), readArtifact: async () => null }), "blocked", "No PPR oracle");
  expectProblem(await measureNextIsr({ ...fixture("next-15-app"), readResponse: async () => null }), "blocked", "No ISR oracle");
});

for (const response of [null, { status: 500, body: "server failed" }]) {
  test("ISR distinguishes absent response from an observed HTTP failure", async () => {
    const result = await measureNextIsr({ ...fixture("next-14-pages"), readResponse: async () => response });
    expectProblem(result, response === null ? "blocked" : "fail", response === null ? "unavailable" : "HTTP 500");
  });
}

function abortedRead<T>(signal: AbortSignal): Promise<T> {
  return new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

test("ISR aborts a hung read and removes its deadline", async () => {
  const clock = new Clock();
  let signal: AbortSignal | undefined;
  const result = await clock.finish(measureNextIsr({
    ...fixture("next-14-pages"), clock, timeoutMs: 50,
    readResponse: (_path, active) => { signal = active; return abortedRead(active); },
  }));
  expectProblem(result, "fail", "deadline");
  expect(signal?.aborted).toBe(true);
  expect(clock.timers.size).toBe(0);
});

for (const timeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 60_001]) {
  test("invalid deadlines cannot produce an unbounded measurement", async () => {
    const result = await measureNextIsr({ ...fixture("next-15-pages"), timeoutMs, readResponse: async () => null });
    expectProblem(result, "blocked", "deadline must be positive");
  });
}

for (const id of ["next-15-app-ppr-experimental", "next-16-app-ppr"]) {
  const html = pprHtml(id);
  const controls: { label: string; artifact: string | null; chunks: string[]; status: "fail" | "blocked"; reason: string }[] = [
    { label: "streaming SSR without a generated artifact", artifact: null, chunks: [html.shell, html.deferred], status: "blocked", reason: "shell unavailable" },
    { label: "postponed metadata instead of HTML", artifact: '{"postponed":"dynamic hole"}', chunks: [html.shell, html.deferred], status: "fail", reason: "static shell/fallback" },
    { label: "a fully rendered static page", artifact: html.shell + html.deferred, chunks: [html.shell, html.deferred], status: "fail", reason: "already contains deferred" },
    { label: "no static fallback", artifact: html.shell.replace(/<p data-ppr-fallback[^>]*>[^<]*<\/p>/, ""), chunks: [html.shell, html.deferred], status: "fail", reason: "static shell/fallback" },
    { label: "a buffered response", artifact: html.shell, chunks: [html.shell + html.deferred], status: "blocked", reason: "coalesced" },
    { label: "deferred markup preceding the shell", artifact: html.shell, chunks: [html.deferred, html.shell], status: "fail", reason: "before the shell" },
    { label: "a static/client-render boundary", artifact: html.shell, chunks: [html.shell, '<script>self.__next_f.push([1,"data-ppr-deferred"])</script>'], status: "fail", reason: "without shell then deferred" },
    { label: "script-only deferred HTML", artifact: html.shell, chunks: [html.shell, `<script>const html = ${JSON.stringify(html.deferred)};</script>`], status: "fail", reason: "without shell then deferred" },
    { label: "no response chunks", artifact: html.shell, chunks: [], status: "blocked", reason: "unavailable or empty" },
  ];
  for (const control of controls) {
    test(`${id} rejects ${control.label}`, async () => {
      const run = pprRun(id, control.artifact, control.chunks);
      expectProblem(await run.clock.finish(run.promise), control.status, control.reason);
      expect(run.closed()).toBe(run.paths.includes("/ppr") ? 1 : 0);
      expect(run.clock.timers.size).toBe(0);
    });
  }
}

test("PPR handles markup split across raw stream read boundaries", async () => {
  const id = "next-15-app-ppr-experimental";
  const html = pprHtml(id);
  const run = pprRun(id, html.shell, [html.shell.slice(0, 20), html.shell.slice(20), html.deferred.slice(0, 15), html.deferred.slice(15)]);
  const result = await run.clock.finish(run.promise);
  expect(result.status).toBe("pass");
  expect(result.evidence.chunks.length).toBe(4);
  expect(run.closed()).toBe(1);
});

for (const id of ["next-15-app-ppr-experimental", "next-16-app-ppr"]) {
  test(`${id} continues after a deferred opening tag following an observed shell boundary`, async () => {
    const html = pprHtml(id);
    const split = html.deferred.indexOf(">", html.deferred.indexOf("data-ppr-deferred")) + 1;
    const run = pprRun(id, html.shell, [html.shell, html.deferred.slice(0, split), html.deferred.slice(split)]);
    const result = await run.clock.finish(run.promise);
    expect(result.status).toBe("pass");
    expect(result.evidence.chunks.length).toBe(3);
    expect(run.closed()).toBe(1);
    expect(run.clock.timers.size).toBe(0);
  });

  test(`${id} rejects a deferred opening tag coalesced with the first shell`, async () => {
    const html = pprHtml(id);
    const split = html.deferred.indexOf(">", html.deferred.indexOf("data-ppr-deferred")) + 1;
    const run = pprRun(id, html.shell, [html.shell + html.deferred.slice(0, split), html.deferred.slice(split)]);
    expectProblem(await run.clock.finish(run.promise), "blocked", "coalesced");
    expect(run.closed()).toBe(1);
  });
}

test("PPR ignores deferred strings in artifact scripts but not real deferred markup", async () => {
  const id = "next-16-app-ppr";
  const html = pprHtml(id);
  const artifact = `${html.shell}<script>const value = ${JSON.stringify(html.deferred)};</script>`;
  const run = pprRun(id, artifact, [html.shell, html.deferred]);
  expect((await run.clock.finish(run.promise)).status).toBe("pass");
});

test("PPR does not accept script-only static shell markup", async () => {
  const id = "next-16-app-ppr";
  const html = pprHtml(id);
  const run = pprRun(id, `<script>const html = ${JSON.stringify(html.shell)};</script>`, [html.shell, html.deferred]);
  expectProblem(await run.clock.finish(run.promise), "fail", "static shell/fallback");
});

test("PPR does not accept a different pinned fixture's artifact", async () => {
  const run = pprRun("next-16-app-ppr", pprHtml("next-15-app-ppr-experimental").shell, []);
  expectProblem(await run.clock.finish(run.promise), "fail", "static shell/fallback");
});

test("missing stream capability stays blocked after reading the actual artifact", async () => {
  const id = "next-16-app-ppr";
  const result = await measureNextPpr({ ...fixture(id), readArtifact: async () => pprHtml(id).shell });
  expectProblem(result, "blocked", "stream reader unavailable");
  expect(result.evidence.artifactHtml).toBe(pprHtml(id).shell);
});

for (const status of [200, 503]) {
  test("PPR closes the stream on reader failure or bad HTTP status", async () => {
    const id = "next-16-app-ppr";
    let closed = 0;
    const result = await measureNextPpr({
      ...fixture(id), readArtifact: async () => pprHtml(id).shell,
      openStream: async () => ({ status, read: async () => { throw new Error("reader unavailable"); }, close: async () => { closed++; } }),
    });
    expectProblem(result, status === 200 ? "blocked" : "fail", status === 200 ? "reader unavailable" : "HTTP 503");
    expect(closed).toBe(1);
  });
}

for (const outcome of ["http", "reader", "proof"]) {
  test(`PPR rejecting close preserves the primary ${outcome} outcome`, async () => {
    const id = "next-16-app-ppr";
    const html = pprHtml(id);
    const pending = [html.shell, html.deferred];
    const clock = new Clock();
    let closed = 0;
    let reads = 0;
    const result = await clock.finish(measureNextPpr({
      ...fixture(id), clock, readArtifact: async () => html.shell,
      openStream: async () => ({
        status: outcome === "http" ? 503 : 200,
        read: async () => {
          reads++;
          if (outcome === "reader") throw new Error("primary read error");
          return pending.shift() ?? null;
        },
        close: async () => { closed++; throw new Error("secondary close error"); },
      }),
    }));
    if (outcome === "http") expectProblem(result, "fail", "HTTP 503");
    if (outcome === "reader") expectProblem(result, "blocked", "primary read error");
    if (outcome === "proof") expect(result.status).toBe("pass");
    expect(reads).toBe(outcome === "http" ? 0 : outcome === "reader" ? 1 : 2);
    expect(closed).toBe(1);
    expect(clock.timers.size).toBe(0);
  });
}

test("PPR aborts a hung stream read, closes it and removes all timers", async () => {
  const id = "next-16-app-ppr";
  const clock = new Clock();
  let closed = 0;
  const result = await clock.finish(measureNextPpr({
    ...fixture(id), clock, timeoutMs: 50, readArtifact: async () => pprHtml(id).shell,
    openStream: async () => ({ status: 200, read: signal => abortedRead(signal), close: async () => { closed++; } }),
  }));
  expectProblem(result, "blocked", "deadline");
  expect(closed).toBe(1);
  expect(clock.timers.size).toBe(0);
});

test("PPR bounds artifact and stream capture sizes", async () => {
  const id = "next-16-app-ppr";
  const html = pprHtml(id);
  const artifact = pprRun(id, html.shell + " ".repeat(1_048_576), []);
  expectProblem(await artifact.clock.finish(artifact.promise), "blocked", "artifact exceeded");
  const stream = pprRun(id, html.shell, [html.shell, " ".repeat(1_048_576)]);
  expectProblem(await stream.clock.finish(stream.promise), "blocked", "stream exceeded");
  expect(stream.closed()).toBe(1);
});
