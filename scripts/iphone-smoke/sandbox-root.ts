import { cleanupTimeoutMs } from "../goals-matrix/deadlines";
import { until } from "../goals-matrix/playground";
import { admit, Scope, type Admission } from "../goals-matrix/scope";
import type { Transport } from "../goals-matrix/transport";
import type { SandboxRootOutcome } from "./model";
import { installTimeoutMs, phaseTimeoutMs } from "./options";

const sandboxRootUrl = "http://127.0.0.1/";
const markerPath = "/home/user/app/.iphone-smoke-marker";

interface SandboxProbe {
  ready: boolean;
  error?: string;
  status?: string;
  databases?: string[];
}

/**
 * Evaluated in the sandbox page. The preview runs on its own origin, so readiness is the page's own
 * status line and server dot; the live cases check the preview's render and click natively.
 */
export const probeSandboxSource = `(async () => {
  const status = document.querySelector("#status");
  const kind = status?.getAttribute("data-kind") ?? "";
  const text = status?.textContent ?? "";
  if (kind === "error") return { ready: false, error: text || "sandbox error", status: text };
  const dot = document.querySelector("#server-dot")?.getAttribute("data-state") ?? null;
  if (kind !== "ok" || !/dev server ready/.test(text) || dot !== "up") return { ready: false, status: text };
  const databases = (await indexedDB.databases()).map(db => db.name).filter(name => typeof name === "string");
  return { ready: true, status: text, databases };
})()`;

const writeMarkerSource = (marker: string) => `(async () => {
  const api = globalThis.sandbox;
  if (!api) throw new Error("Missing sandbox API");
  await api.fs.writeFile(${JSON.stringify(markerPath)}, ${JSON.stringify(marker)});
  await api.fs.flush(${JSON.stringify(markerPath)});
})()`;

const readAndRemoveMarkerSource = `(async () => {
  const api = globalThis.sandbox;
  if (!api) throw new Error("Missing sandbox API");
  const text = new TextDecoder().decode(await api.fs.readFile(${JSON.stringify(markerPath)}));
  await api.fs.remove(${JSON.stringify(markerPath)});
  await api.fs.flush();
  return text;
})()`;

const flushAndDisposeSource = `(async () => {
  const api = globalThis.sandbox;
  if (!api) return;
  await api.fs.flush();
  if (typeof api.dispose === "function") await api.dispose();
  else await api.runtime.dispose();
})()`;

async function waitSandboxReady(transport: Transport, timeoutMs: number, admission: Admission): Promise<SandboxProbe> {
  return until(async () => {
    const result = await transport.evaluate<SandboxProbe>(probeSandboxSource, admission, { observation: true });
    if (result.error) throw new Error(`Root sandbox failed: ${result.error}`);
    return result;
  }, result => result.ready, Math.min(timeoutMs, admit(admission)));
}

async function runVisit(
  createTransport: () => Promise<Transport>,
  timeoutMs: number,
  marker: { write?: string; expect?: string },
  signal?: AbortSignal,
): Promise<{ durationMs: number; databases: string[] }> {
  const transport = await createTransport();
  const started = performance.now();
  let result: { durationMs: number; databases: string[] } | undefined;
  let runError: unknown;
  let cleanupError: unknown;
  const scope = Scope.open(timeoutMs, signal);
  try {
    result = await scope.run(async admission => {
      await transport.navigate(sandboxRootUrl, admission);
      const probe = await waitSandboxReady(transport, timeoutMs, admission);
      const databases = probe.databases ?? [];
      if (!databases.includes("bun-wasm-sandbox-vite-react")) {
        throw new Error(`Root sandbox did not persist bun-wasm-sandbox-vite-react; saw ${JSON.stringify(databases)}`);
      }
      if (marker.expect !== undefined) {
        const persisted = await transport.evaluate<string>(readAndRemoveMarkerSource, admission);
        if (persisted !== marker.expect) {
          throw new Error(`Root sandbox marker did not persist across revisit: expected ${JSON.stringify(marker.expect)}, got ${JSON.stringify(persisted)}`);
        }
      }
      if (marker.write !== undefined) await transport.evaluate(writeMarkerSource(marker.write), admission);
      await transport.evaluate(flushAndDisposeSource, admission);
      return { durationMs: Math.round(performance.now() - started), databases };
    });
  } catch (error) {
    runError = error;
  } finally {
    scope.close();
    const cleanupScope = Scope.open(cleanupTimeoutMs);
    try {
      await transport.beginCleanup?.(cleanupScope);
      if (transport.cleanup) await transport.cleanup(cleanupTimeoutMs);
      else await transport.close(true, cleanupTimeoutMs);
    } catch (error) {
      cleanupError = error;
    } finally {
      cleanupScope.close();
    }
  }
  if (runError !== undefined && cleanupError !== undefined) throw new AggregateError([runError, cleanupError], "Root sandbox visit and cleanup failed");
  if (runError !== undefined) throw runError;
  if (cleanupError !== undefined) throw cleanupError;
  return result!;
}

/**
 * Local mode: opens the prepared root `/` on default persistent IndexedDB storage (not `mode=memory`),
 * writes a flushed workspace marker, then reopens `/` on the same Safari profile and reads it back.
 * Live mode cannot inject this; its root case checks render and a native tap instead.
 */
export async function runIphoneSandboxRoot(
  createTransport: () => Promise<Transport>,
  signal?: AbortSignal,
): Promise<SandboxRootOutcome> {
  const token = `iphone-root-${crypto.randomUUID()}`;
  try {
    const initial = await runVisit(createTransport, installTimeoutMs, { write: token }, signal);
    const reload = await runVisit(createTransport, phaseTimeoutMs, { expect: token }, signal);
    return {
      url: sandboxRootUrl,
      status: "pass",
      initialMs: initial.durationMs,
      reloadMs: reload.durationMs,
      databases: reload.databases,
    };
  } catch (error) {
    return {
      url: sandboxRootUrl,
      status: "fail",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
