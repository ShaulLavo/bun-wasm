import { expect, test } from "bun:test";
import type { Frame, Page } from "playwright";
import { Scope } from "./scope";
import { createPageTransport } from "./transport";

/** A stand-in tab: `evaluate` answers with the tab's name, so a test sees which document ran. */
function fakeTab(name: string, frame?: Promise<Frame | null>, waiting?: () => void): Page {
  const tab = {
    setDefaultTimeout() {},
    on() {}, off() {},
    async goto() {},
    async close() {},
    async evaluate() { return name; },
    async waitForSelector() { waiting?.(); return { contentFrame: () => frame }; },
  };
  return tab as unknown as Page;
}

test("a preview frame that resolves after its phase was cancelled leaves the host as the evaluation target", async () => {
  const frame = Promise.withResolvers<Frame | null>();
  const host = fakeTab("host");
  const framing = Promise.withResolvers<void>();
  const wrapper = fakeTab("wrapper", frame.promise, framing.resolve);
  const transport = createPageTransport({ newPage: async () => wrapper }, host, {}, 5000, 5000, async () => {});

  const phase = Scope.open(5000);
  const opening = transport.openPreview!("https://bun.waffleos.dev/preview-frame.html?url=https%3A%2F%2Fexample.dev%2F", phase).catch(error => error);
  await framing.promise;
  phase.close(new Error("phase cancelled"));
  expect(String(await opening)).toContain("phase cancelled");

  const cleanup = Scope.open(5000);
  await transport.useHost!(cleanup);
  frame.resolve({ evaluate: async () => "preview" } as unknown as Frame);
  await Bun.sleep(5);
  expect(await transport.evaluate("document.title", cleanup)).toBe("host");
  cleanup.close();
});
