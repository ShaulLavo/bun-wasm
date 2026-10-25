import { productMarker, type ProductApp, type ProductCommand } from "./product-types.ts";

export interface OracleClock {
  now(): number;
  schedule(callback: () => void, milliseconds: number): () => void;
}

interface Context {
  app: ProductApp;
  command: ProductCommand;
  timeoutMs?: number;
  clock?: OracleClock;
}

interface IsrOptions extends Context {
  readResponse(path: string, signal: AbortSignal): Promise<{ status: number; body: string } | null>;
}

interface ProductionStream {
  status: number;
  /** Decoded raw response chunks, not DOM, response.text() or Flight metadata. Honor abort. */
  read(signal: AbortSignal): Promise<string | null>;
  close(): Promise<void>;
}

interface PprOptions extends Context {
  /** Read the guest's build output before requesting /ppr. Honor abort. */
  readArtifact(path: string, signal: AbortSignal): Promise<string | null>;
  /** The adapter owns its fetch/reader and must cancel them on abort or close. */
  openStream?: (path: string, signal: AbortSignal) => Promise<ProductionStream | null>;
}

type Result<Evidence> = { stage: "isr" | "ppr"; evidence: Evidence } & (
  | { status: "pass"; assertion: string }
  | { status: "fail" | "blocked"; blocker: string }
);

interface IsrSample {
  phase: "warm" | "repeat" | "trigger" | "poll";
  atMs: number;
  generation: string;
}

interface PprEvidence {
  artifactPath: string;
  artifactHtml: string | null;
  chunks: string[];
}

const pinnedMajors = new Map([
  ["14.2.33", "14"], ["15.5.6", "15"], ["16.4.3", "16"],
]);
const systemClock: OracleClock = {
  now: () => Date.now(),
  schedule: (callback, milliseconds) => {
    const timer = setTimeout(callback, milliseconds);
    return () => clearTimeout(timer);
  },
};
const pollMs = 100;
const revalidateMs = 1000;
const maxHtmlLength = 1_048_576;

class OracleProblem extends Error {
  readonly status: "fail" | "blocked";

  constructor(status: "fail" | "blocked", message: string) {
    super(message);
    this.status = status;
  }
}

function productionMajor({ app, command }: Context): string {
  const major = pinnedMajors.get(app.dependencies.next ?? "");
  if (!major) throw new OracleProblem("blocked", "No oracle for this unverified Next pin");
  const bin = command.args.indexOf("node_modules/next/dist/bin/next");
  if (command.name !== "start" || command.after !== "build" || bin < 0 || command.args[bin + 1] !== "start") {
    throw new OracleProblem("blocked", "Oracle requires production next start after a successful build, never dev or static preview");
  }
  return major;
}

function failed<Evidence>(stage: "isr" | "ppr", evidence: Evidence, error: unknown): Result<Evidence> {
  const status = error instanceof OracleProblem ? error.status : "blocked";
  return { stage, status, blocker: error instanceof Error ? error.message : String(error), evidence };
}

async function bounded<T>(clock: OracleClock, timeoutMs: number, timeout: OracleProblem, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 60_000) {
    throw new OracleProblem("blocked", "Oracle deadline must be positive and at most 60000 ms");
  }
  const controller = new AbortController();
  let cancel = () => {};
  const expired = new Promise<never>((_resolve, reject) => {
    cancel = clock.schedule(() => { reject(timeout); controller.abort(timeout); }, timeoutMs);
  });
  try { return await Promise.race([operation(controller.signal), expired]); }
  finally { cancel(); controller.abort(); }
}

function pause(clock: OracleClock, signal: AbortSignal, milliseconds: number): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const cancel = clock.schedule(() => { signal.removeEventListener("abort", aborted); resolve(); }, milliseconds);
    const aborted = () => { cancel(); reject(signal.reason); };
    signal.addEventListener("abort", aborted, { once: true });
  });
}

function markup(html: string): string {
  return html.replace(/<!--[\s\S]*?(?:-->|$)|<(script|style|textarea|title|template)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, "");
}

function generation(html: string, major: string): string {
  const matches = Array.from(markup(html).matchAll(/<main\s+data-isr-generation="([^"]+)"\s*>/g));
  const value = matches[0]?.[1];
  const prefix = `${productMarker} next-${major}-pages-server isr generation:`;
  if (matches.length !== 1 || !value?.startsWith(prefix) || !/^\d+$/.test(value.slice(prefix.length))) {
    throw new OracleProblem("fail", "/isr response lacks the fixture's unique server-rendered generation");
  }
  return value;
}

async function readGeneration(options: IsrOptions, major: string, phase: IsrSample["phase"], samples: IsrSample[], signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const response = await options.readResponse("/isr", signal);
  if (!response) throw new OracleProblem("blocked", "Production /isr response is unavailable");
  if (response.status !== 200) throw new OracleProblem("fail", `/isr returned HTTP ${response.status}`);
  if (response.body.length > maxHtmlLength) throw new OracleProblem("blocked", "/isr exceeded the bounded HTML measurement limit");
  const value = generation(response.body, major);
  samples.push({ phase, atMs: (options.clock ?? systemClock).now(), generation: value });
  return value;
}

async function stabilize(options: IsrOptions, major: string, samples: IsrSample[], signal: AbortSignal): Promise<string> {
  const clock = options.clock ?? systemClock;
  let previous = await readGeneration(options, major, "warm", samples, signal);
  for (let attempt = 0; attempt < 600; attempt++) {
    await pause(clock, signal, pollMs);
    const current = await readGeneration(options, major, "warm", samples, signal);
    if (current !== previous) { previous = current; continue; }
    const repeated = await readGeneration(options, major, "repeat", samples, signal);
    if (repeated !== current) { previous = repeated; continue; }
    return current;
  }
  throw new OracleProblem("fail", "/isr did not stabilize a cached generation");
}

async function checkIsr(options: IsrOptions, major: string, evidence: IsrSample[], signal: AbortSignal): Promise<void> {
  const clock = options.clock ?? systemClock;
  const baseline = await stabilize(options, major, evidence, signal);
  await pause(clock, signal, revalidateMs + pollMs);
  const triggered = await readGeneration(options, major, "trigger", evidence, signal);
  if (triggered !== baseline) return;
  for (let attempt = 0; attempt < 600; attempt++) {
    await pause(clock, signal, pollMs);
    if (await readGeneration(options, major, "poll", evidence, signal) !== baseline) return;
  }
  throw new OracleProblem("fail", "/isr never returned a changed generation");
}

/** Original measurement code for the catalog's Pages getStaticProps revalidate: 1 fixtures. */
export async function measureNextIsr(options: IsrOptions): Promise<Result<IsrSample[]>> {
  const evidence: IsrSample[] = [];
  try {
    const major = productionMajor(options);
    if (options.app.id !== `next-${major}-pages`) throw new OracleProblem("blocked", "No ISR oracle for this fixture");
    const clock = options.clock ?? systemClock;
    await bounded(clock, options.timeoutMs ?? 10_000,
      new OracleProblem("fail", "/isr deadline expired while stabilizing or polling for regeneration"),
      signal => checkIsr(options, major, evidence, signal));
    return { stage: "isr", status: "pass", assertion: "Production /isr stabilized, agreed on immediate repeat, then regenerated after revalidate: 1", evidence };
  } catch (error) { return failed("isr", evidence, error); }
}

function pprParagraph(html: string, part: "shell" | "fallback" | "deferred", text?: string): boolean {
  const pattern = new RegExp(`<p\\s+data-ppr-${part}(?:=(?:"true"|'true'|""|''))?\\s*>([^<]*)<\\/p>`);
  const content = pattern.exec(html)?.[1];
  return content !== undefined && (text === undefined || content === text);
}

function inspectPpr(html: string, major: string) {
  const clean = markup(html);
  const text = `${productMarker} next-${major}-app-server ppr ppr`;
  return {
    shell: pprParagraph(clean, "shell", `${text} early-shell`),
    fallback: pprParagraph(clean, "fallback", `${text} fallback`),
    deferred: pprParagraph(clean, "deferred", `${text} deferred`),
    anyDeferred: /<p\s+data-ppr-deferred(?:\s|=|>)/.test(clean),
  };
}

async function checkArtifact(options: PprOptions, major: string, evidence: PprEvidence, signal: AbortSignal): Promise<void> {
  const html = await options.readArtifact(evidence.artifactPath, signal);
  if (html === null) throw new OracleProblem("blocked", `Generated production shell unavailable at ${evidence.artifactPath}; metadata is not PPR proof`);
  if (html.length > maxHtmlLength) throw new OracleProblem("blocked", "PPR artifact exceeded the bounded HTML measurement limit");
  evidence.artifactHtml = html;
  const state = inspectPpr(html, major);
  if (!state.shell || !state.fallback) throw new OracleProblem("fail", "PPR artifact lacks the fixture's static shell/fallback markup");
  if (state.anyDeferred) throw new OracleProblem("fail", "PPR artifact already contains deferred server markup");
}

async function checkStream(stream: ProductionStream, major: string, evidence: PprEvidence, signal: AbortSignal): Promise<void> {
  let html = "";
  let shellBoundary = false;
  for (let read = 0; read < 4096; read++) {
    signal.throwIfAborted();
    const chunk = await stream.read(signal);
    if (chunk === null) break;
    if (html.length + chunk.length > maxHtmlLength) throw new OracleProblem("blocked", "PPR stream exceeded the bounded HTML measurement limit");
    evidence.chunks.push(chunk);
    html += chunk;
    const state = inspectPpr(html, major);
    if (shellBoundary && state.deferred) return;
    if (state.anyDeferred && (!state.shell || !state.fallback)) throw new OracleProblem("fail", "PPR deferred markup arrived before the shell/fallback");
    if (!shellBoundary && state.anyDeferred) throw new OracleProblem("blocked", "PPR shell and deferred markup were coalesced; no earlier shell-only read boundary was observed");
    if (state.shell && state.fallback) shellBoundary = true;
  }
  if (!html) throw new OracleProblem("blocked", "Production PPR stream is unavailable or empty");
  throw new OracleProblem("fail", "Production PPR stream ended without shell then deferred server markup");
}

async function readPpr(options: PprOptions, major: string, evidence: PprEvidence, signal: AbortSignal): Promise<void> {
  await checkArtifact(options, major, evidence, signal);
  if (!options.openStream) throw new OracleProblem("blocked", "Production stream reader unavailable; completed response text or DOM cannot prove PPR ordering");
  const stream = await options.openStream("/ppr", signal);
  if (!stream) throw new OracleProblem("blocked", "Production /ppr response stream is unavailable");
  try {
    if (stream.status !== 200) throw new OracleProblem("fail", `/ppr returned HTTP ${stream.status}`);
    await checkStream(stream, major, evidence, signal);
  } finally {
    try { await stream.close(); }
    catch { /* Adapter cleanup must not replace the measured outcome. */ }
  }
}

/**
 * Original oracle, not an upstream implementation. For these default-config fixtures,
 * next@15.5.6 and next@16.4.3 dist/export/worker.js and
 * dist/server/lib/incremental-cache/file-system-cache.js write/read app/ppr.html
 * under .next/server. A .meta postponed flag alone never passes this measurement.
 */
export async function measureNextPpr(options: PprOptions): Promise<Result<PprEvidence>> {
  const evidence: PprEvidence = { artifactPath: ".next/server/app/ppr.html", artifactHtml: null, chunks: [] };
  try {
    const major = productionMajor(options);
    const id = major === "15" ? "next-15-app-ppr-experimental" : "next-16-app-ppr";
    if (major === "14" || options.app.id !== id) throw new OracleProblem("blocked", "No PPR oracle for this pinned fixture");
    await bounded(options.clock ?? systemClock, options.timeoutMs ?? 10_000,
      new OracleProblem("blocked", "PPR deadline expired before artifact and ordered production stream proof completed"),
      signal => readPpr(options, major, evidence, signal));
    return { stage: "ppr", status: "pass", assertion: "Generated static shell/fallback excludes deferred markup; production /ppr then streams deferred server markup after a shell-only read", evidence };
  } catch (error) { return failed("ppr", evidence, error); }
}
