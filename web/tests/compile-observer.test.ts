import { expect, test } from "bun:test";
import { installCompileObserver, observeCompile, observeCompileParts } from "../src/compile-observer";

const request = (kind: string) => ({ runId: `fixture-${kind}`, program: { kind }, schemaVersion: 1 });

test("browser observer emits exactly the direct core and side spans", async () => {
  installCompileObserver();
  const input = request("spidermonkey");
  globalThis.__bunwasmCompileObserver?.begin(input);
  await observeCompileParts(["core", "side"], async () => {
    await WebAssembly.compile(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
    await WebAssembly.compile(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
  });
  const observation = globalThis.__bunwasmCompileObserver?.end(input);
  expect(observation?.spans).toHaveLength(2);
  expect(observation?.spans?.map(span => span.part)).toEqual(["core", "side"]);
});

test("browser observer leaves incomplete direct spans unavailable", async () => {
  installCompileObserver();
  const input = request("spidermonkey");
  globalThis.__bunwasmCompileObserver?.begin(input);
  await observeCompile("core", async () => WebAssembly.compile(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])));
  expect(globalThis.__bunwasmCompileObserver?.end(input)).toBeNull();
});
