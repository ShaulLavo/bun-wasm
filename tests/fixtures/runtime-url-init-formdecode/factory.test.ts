import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runInNewContext } from "node:vm";

const root = resolve(import.meta.dir, "../../..");
const scratch = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "bun-wasm-formdecode-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
function emitted(path: string) {
  const output = join(scratch, "emitted.js");
  const result = Bun.spawnSync(["node", join(root, "scripts/transpile-runtime.ts"), path, output]);
  expect(result.exitCode).toBe(0);
  return readFileSync(output, "utf8");
}

test("actual URLSearchParams class and emitted helper match native callable and form inputs", () => {
  const lines: string[] = [];
  const context = { console: { log: (...items: unknown[]) => lines.push(items.map(String).join(" ")) } };
  const internal = {
    native: {
      timeOrigin: () => 0, platformInfo: { version: "test", arch: "test" },
      utf8Encode: (value: string) => new TextEncoder().encode(value),
      utf8Decode: (bytes: Uint8Array) => Buffer.from(bytes).toString("utf8"),
    },
    require(name: string): unknown {
      if (name === "web_brand") return () => {};
      if (name !== "url_search_params") return {};
      const factory: unknown = runInNewContext(emitted(join(root, "crates/bunwasm-runtime/src/js/url_search_params.ts")), context);
      if (typeof factory !== "function") throw new TypeError("Expected runtime factory");
      return factory(internal);
    },
    web: { URLSearchParams },
  };
  const install: unknown = runInNewContext(readFileSync(join(root, "crates/bunwasm-runtime/src/js/web.js"), "utf8"), context);
  if (typeof install !== "function") throw new TypeError("Expected web installer");
  install(internal);
  runInNewContext(emitted(join(import.meta.dir, "params.ts")), { ...context, URLSearchParams: internal.web.URLSearchParams });
  const expected = readFileSync(join(import.meta.dir, "expected.txt"), "utf8").split("\n").filter(line => line && !line.startsWith("url "));
  expect(lines).toEqual(expected);
});
