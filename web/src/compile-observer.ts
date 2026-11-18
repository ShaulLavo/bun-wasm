/** Host-only direct WebAssembly compiler spans for the optional benchmark observer. */

export interface CompileObservationRequest {
  readonly runId: string;
  readonly program: { readonly kind: string };
  readonly [key: string]: unknown;
}

interface Span { readonly part: string; readonly startMs: number; readonly endMs: number }
interface ActiveObservation { readonly request: CompileObservationRequest; readonly spans: Span[] }

declare global {
  var __bunwasmCompileObserver: {
    begin(request: CompileObservationRequest): void;
    end(request: CompileObservationRequest): Record<string, unknown> | null;
  } | undefined;
}

let active: ActiveObservation | undefined;

/** Install the page control once; it does not patch WebAssembly by itself. */
export function installCompileObserver(): void {
  if (globalThis.__bunwasmCompileObserver) return;
  globalThis.__bunwasmCompileObserver = {
    begin(request) {
      if (!request.runId) throw new Error("compile observation runId is required");
      if (active) throw new Error("compile observation is already active");
      active = { request, spans: [] };
    },
    end(request) {
      if (!active || active.request.runId !== request.runId) return null;
      const current = active;
      active = undefined;
      const parts = current.request.program.kind === "single" ? ["core"] : ["core", "side"];
      if (current.spans.length !== parts.length || parts.some(part => current.spans.filter(span => span.part === part).length !== 1)) return null;
      return { ...current.request, spans: current.spans };
    },
  };
}

/** Measure one compiler call while preserving the native WebAssembly API. */
export async function observeCompile<T>(part: string, operation: () => Promise<T>): Promise<T> {
  if (!active) return operation();
  const startMs = performance.now();
  try {
    return await operation();
  } finally {
    active.spans.push({ part, startMs, endMs: performance.now() });
  }
}

/** Attribute the two direct paired-module compiles without observing tools or guest workers. */
export async function observeCompileParts<T>(parts: readonly string[], operation: () => Promise<T>): Promise<T> {
  if (!active) return operation();
  const original = WebAssembly.compile;
  let index = 0;
  WebAssembly.compile = source => {
    const part = parts[index++];
    if (part === undefined) return original(source);
    return observeCompile(part, () => original(source));
  };
  try {
    return await operation();
  } finally {
    WebAssembly.compile = original;
  }
}
