import { expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { chromium, webkit } from "playwright";
import { nativeStreamBridgeSource } from "./fixtures/native-stream-source";

// Tests here start real processes or browsers. The limit only catches a hang.
setDefaultTimeout(120_000);

const transpiler = new Bun.Transpiler({ loader: "ts" });
const controls = transpiler.transformSync(readFileSync(new URL("../web/tests/native-stream-dictionary-controls.ts", import.meta.url), "utf8")).replaceAll("export function", "function").replaceAll("export async function", "async function");
const initialize = nativeStreamBridgeSource();

test("ordinary dictionaries reach the actual Node native constructor", () => {
  const code = `import { types } from 'node:util';
    for (const Ctor of [ReadableStream, WritableStream]) {
      Reflect.deleteProperty(Ctor.prototype, Symbol.for('nodejs.webstream.isClosedPromise'));
      Reflect.deleteProperty(Ctor.prototype, Symbol.for('nodejs.webstream.controllerErrorFunction'));
    }
    ${controls}\nawait dictionaryRepresentation(() => new Function(${JSON.stringify(initialize)})(), types.isProxy);`;
  const result = spawnSync("node", ["--input-type=module", "-e", code], { encoding: "utf8", timeout: 10000 });
  expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" });
});
function conversions({ controls, initialize }: { controls: string; initialize: string }) {
  return new Function(`${controls}\n${initialize ? `new Function(${JSON.stringify(initialize)})();` : ""}\nreturn dictionaryConversions(${!initialize});`)();
}
function representation({ controls, initialize }: { controls: string; initialize: string }) {
  return new Function(`${controls}\nreturn dictionaryRepresentation(() => new Function(${JSON.stringify(initialize)})());`)();
}
async function runInFreshPage<T>(
  browser: Awaited<ReturnType<typeof webkit.launch>>,
  errors: string[],
  fn: (arg: { controls: string; initialize: string }) => T,
  arg: { controls: string; initialize: string },
): Promise<T> {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    page.on("pageerror", error => errors.push(error.message));
    return await page.evaluate(fn, arg);
  } finally { await context.close(); }
}
async function browserDictionaryControl(engine: typeof webkit | typeof chromium) {
  const browser = await engine.launch({ headless: true });
  try {
    const errors: string[] = [];
    const [native, patched] = await Promise.all([
      runInFreshPage(browser, errors, conversions, { controls, initialize: "" }),
      runInFreshPage(browser, errors, conversions, { controls, initialize }),
      runInFreshPage(browser, errors, representation, { controls, initialize }),
    ]);
    expect(patched).toEqual(native);
    expect(errors).toEqual([]);
  } finally { await browser.close(); }
}
for (const engine of [webkit, chromium]) {
  test(`${engine.name()} dictionary shape and native conversion parity`, () => browserDictionaryControl(engine));
}
