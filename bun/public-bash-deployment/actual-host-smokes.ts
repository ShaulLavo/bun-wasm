/// <reference lib="dom" />
import assert from "node:assert/strict";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright";

type Terminal = {
  write(data: string, callback?: () => void): void;
  buffer: { active: { length: number; getLine(index: number): { translateToString(trim?: boolean): string } | undefined } };
};
type Playground = {
  term: Terminal;
  shell: { running: boolean; lastExit: number; submit(command: string): Promise<void> };
  fs: { writeFile(path: string, source: string): Promise<void> };
};
declare global {
  var playground: Playground;
  var __bunwasmBuilds: Record<string, string>;
}

const root = process.argv[2] ?? "/work/worktrees/bun-wasm/wave1029-public-bash-deploy";
const stage = process.argv[3] ?? "/work/tmp/bun-wasm-wave1029-public-bash-deploy";
const site = join(stage, "site-dist", "playground");
const port = Number(process.env.PUBLIC_BASH_SMOKE_PORT ?? "47865");
assert.ok(port > 1024 && port < 65536);

const server = Bun.spawn([process.execPath, join(root, "web/serve.ts")], {
  cwd: join(root, "web"),
  env: { ...process.env, ROOT: site, PORT: String(port) },
  stdout: "pipe", stderr: "pipe",
});
let browser: Browser | undefined;
const stop = async (): Promise<void> => {
  await browser?.close().catch(() => {});
  server.kill();
  await server.exited;
};
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => { void stop().finally(() => process.exit(128)); });

async function waitForServer(): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await fetch(`http://127.0.0.1:${port}/`).then(response => response.ok, () => false)) return;
    await Bun.sleep(50);
  }
  throw new Error("staged site server did not start");
}

async function terminal(page: Page): Promise<string> {
  return page.evaluate(async () => {
    await new Promise<void>(resolve => globalThis.playground.term.write("", resolve));
    const buffer = globalThis.playground.term.buffer.active;
    return Array.from({ length: buffer.length }, (_, index) => buffer.getLine(index)?.translateToString(true) ?? "").join("\n");
  });
}

async function ready(page: Page): Promise<void> {
  await page.waitForFunction(() => Boolean(globalThis.playground) && !globalThis.playground.shell.running && !document.querySelector<HTMLButtonElement>("#run")?.disabled, undefined, { timeout: 120_000 });
}

async function submit(page: Page, command: string): Promise<number> {
  return page.evaluate(async value => {
    await globalThis.playground.shell.submit(value);
    return globalThis.playground.shell.lastExit;
  }, command);
}

async function typeCommand(page: Page, command: string): Promise<void> {
  await page.locator(".xterm-helper-textarea").focus();
  await page.keyboard.type(command);
  await page.keyboard.press("Enter");
}

async function waitTerminal(page: Page, text: string): Promise<void> {
  console.log(`waiting for terminal: ${text}`);
  await page.waitForFunction(expected => {
    const terminal = globalThis.playground.term.buffer.active;
    const value = Array.from({ length: terminal.length }, (_, index) => terminal.getLine(index)?.translateToString(true) ?? "").join("\n");
    return value.includes(expected);
  }, text, { timeout: 30_000 });
}

async function smoke(page: Page): Promise<Record<string, unknown>> {
  await page.goto(`http://127.0.0.1:${port}/?engine=jsc&mode=memory`);
  await ready(page);
  console.log("jsc page ready");
  const builds = await page.evaluate(() => globalThis.__bunwasmBuilds);
  console.log("submitting program");
  const replExit = await submit(page, "bun -e 'console.log(\"JSC_PROGRAM_OK\")'");
  console.log(`program exit ${replExit}`);
  await waitTerminal(page, "JSC_PROGRAM_OK");
  await typeCommand(page, "bun repl");
  await waitTerminal(page, "Welcome to Bun");
  await typeCommand(page, "6 * 7");
  await waitTerminal(page, "42");
  await typeCommand(page, ".exit");
  await ready(page);
  console.log("repl exited");
  await typeCommand(page, "bun -e 'console.log(\"JSC_CTRL_READY\"); setInterval(() => {}, 1000)'");
  await waitTerminal(page, "JSC_CTRL_READY");
  await page.keyboard.press("Control+c");
  await page.waitForFunction(() => !globalThis.playground.shell.running, undefined, { timeout: 30_000 });
  const ctrlExit = await page.evaluate(() => globalThis.playground.shell.lastExit);
  console.log(`ctrl exit ${ctrlExit}`);
  assert.equal(replExit, 0);
  assert.equal(ctrlExit, 130);
  await page.evaluate(async () => globalThis.playground.fs.writeFile("/home/user/tool-source.ts", "export const answer: number = 42;\n"));
  const lintExit = await submit(page, "bun lint tool-source.ts");
  console.log(`lint exit ${lintExit}`);
  const fmtExit = await submit(page, "bun fmt --check tool-source.ts");
  console.log(`fmt exit ${fmtExit}`);
  assert.equal(lintExit, 0);
  assert.equal(fmtExit, 0);
  return { engine: "jsc", builds, replExit, ctrlExit, lintExit, fmtExit, terminal: await terminal(page) };
}

try {
  await waitForServer();
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.on("pageerror", error => { throw error; });
  const result = await smoke(page);
  await context.close();
  const output = { passed: true, server: `http://127.0.0.1:${port}/`, ...result };
  await Bun.write(join(stage, "ACTUAL-HOST-SMOKES.json"), JSON.stringify(output, null, 2) + "\n");
  console.log(JSON.stringify(output));
} finally {
  await stop();
}
