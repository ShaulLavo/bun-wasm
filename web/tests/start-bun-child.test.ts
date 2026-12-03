import { afterEach, expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startBunChild } from "./start-bun-child.ts";

const children: ChildProcess[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const closed = once(child, "close");
    child.kill("SIGKILL");
    await closed;
  }
});

const script = (source: string) => ["-e", source];
const stayAlive = "setInterval(() => {}, 1000);";

test("registers the child before it produces output", async () => {
  const started = startBunChild(children, tmpdir(), script(`console.log("ready 1"); ${stayAlive}`), /ready (\d)/);
  expect(children).toHaveLength(1);
  expect(children[0]!.pid).toBeGreaterThan(0);
  expect((await started)[1]).toBe("1");
});

test("matches readiness split across stdout chunks", async () => {
  const source = `process.stdout.write("listening at http://127."); setTimeout(() => process.stdout.write("0.0.1:4321/ (ready)\\n"), 100); ${stayAlive}`;
  const match = await startBunChild(children, tmpdir(), script(source), /at (http:\/\/\S+) \(ready\)/);
  expect(match[1]).toBe("http://127.0.0.1:4321/");
});

test("passes extra environment on top of the parent's", async () => {
  const match = await startBunChild(children, tmpdir(), script(`console.log("port", process.env.TEST_PORT, Boolean(process.env.PATH)); ${stayAlive}`), /port (\d+) true/, { TEST_PORT: "4180" });
  expect(match[1]).toBe("4180");
});

test("rejects with the exit code and stdout when the child exits before readiness", async () => {
  const args = script(`console.log("booting"); process.exit(3)`);
  await expect(startBunChild(children, tmpdir(), args, /ready/)).rejects.toThrow(`bun ${args.join(" ")} exited 3: booting\n`);
});

test("rejects when the child exits cleanly without readiness", async () => {
  await expect(startBunChild(children, tmpdir(), script(`console.log("done")`), /ready/)).rejects.toThrow(/exited 0: done/);
});

test("rejects and unregisters a child that cannot start", async () => {
  const started = startBunChild(children, join(tmpdir(), "bun-wasm-missing-start-dir"), script(""), /ready/);
  expect(children).toHaveLength(1);
  await expect(started).rejects.toThrow(/ENOENT/);
  expect(children).toEqual([]);
});

// "exit" can fire before stdout is drained. Here the child exits at once while a grandchild holds
// its stdout open and writes later, so only waiting for the streams to close sees that output.
test("rejects with stdout written after the child exits without readiness", async () => {
  const late = `setTimeout(() => console.log("done"), 200)`;
  const source = `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(late)}], { stdio: ["ignore", "inherit", "inherit"] }).unref()`;
  await expect(startBunChild(children, tmpdir(), script(source), /ready/)).rejects.toThrow(/exited 0: done\n$/);
});
