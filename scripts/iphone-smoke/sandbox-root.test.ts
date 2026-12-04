import { expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import type { Transport } from "../goals-matrix/transport";
import { probeSandboxSource, runIphoneSandboxRoot } from "./sandbox-root";

/** A sandbox page whose workspace keeps files across visits, unless `lose` drops them on revisit. */
function fakeSandbox(lose = false) {
  let stored: string | undefined;
  let visits = 0;
  const transport = (): Transport => {
    visits++;
    if (lose && visits > 1) stored = undefined;
    const fake = {
      capabilities: {},
      async navigate() {},
      async evaluate(source: string) {
        if (source === probeSandboxSource) return { ready: true, status: "dev server ready", databases: ["bun-wasm-sandbox-vite-react"] };
        if (source.includes("writeFile")) { stored = /"(iphone-root-[^"]+)"/.exec(source)?.[1]; return; }
        if (source.includes("readFile")) {
          if (stored === undefined) throw new Error("ENOENT: .iphone-smoke-marker");
          return stored;
        }
      },
      async close() {},
    };
    return fake as unknown as Transport;
  };
  return { transport: async () => transport(), visits: () => visits };
}

test("the root sandbox passes when a flushed workspace write survives a revisit", async () => {
  const sandbox = fakeSandbox();
  expect(await runIphoneSandboxRoot(sandbox.transport)).toMatchObject({ status: "pass", databases: ["bun-wasm-sandbox-vite-react"] });
  expect(sandbox.visits()).toBe(2);
});

test("the root sandbox fails when the revisit lost the workspace write", async () => {
  const result = await runIphoneSandboxRoot(fakeSandbox(true).transport);
  expect(result).toMatchObject({ status: "fail", error: expect.stringContaining("ENOENT") });
});

test("the probe waits for the page's own status and server dot, never the cross-origin preview", async () => {
  const page = (kind: string, text: string, dot: string) => ({
    document: { querySelector: (selector: string) => ({
      "#status": { getAttribute: () => kind, textContent: text },
      "#server-dot": { getAttribute: () => dot },
    } as Record<string, unknown>)[selector] ?? null },
    indexedDB: { databases: async () => [{ name: "bun-wasm-sandbox-vite-react" }] },
  });
  expect(await runInNewContext(probeSandboxSource, page("ok", "dev server ready in 2.0 s", "up"))).toMatchObject({ ready: true, databases: ["bun-wasm-sandbox-vite-react"] });
  expect(await runInNewContext(probeSandboxSource, page("", "starting dev server…", "down"))).toMatchObject({ ready: false });
  expect(await runInNewContext(probeSandboxSource, page("error", "startup failed", "down"))).toMatchObject({ ready: false, error: "startup failed" });
});
