import { afterEach, expect } from "bun:test";
import { createRuntime } from "waffle";
import { startBun } from "../../src/run-bun.js";
import { test } from "./hang-cap.ts";

/** How long a test watches for an unhandled rejection after the runtime is disposed. */
const WATCH_MS = 1000;

const unhandled: unknown[] = [];
const record = (reason: unknown) => void unhandled.push(reason);
afterEach(() => {
  process.off("unhandledRejection", record);
  unhandled.length = 0;
});

// No Bun adapter is installed: disposal wins while the command is still starting.
const start = () => {
  const runtime = createRuntime({ filesystem: { mode: "memory" } });
  return { runtime, process: startBun(runtime, ["-e", "0"]) };
};

test("disposing the runtime under a Bun process whose result nobody reads rejects nothing unhandled", async () => {
  process.on("unhandledRejection", record);
  const { runtime } = start();
  await runtime.dispose();
  const deadline = performance.now() + WATCH_MS;
  while (unhandled.length === 0 && performance.now() < deadline) await Bun.sleep(10);
  expect(unhandled).toEqual([]);
});

test("an awaited Bun result still rejects when the runtime is disposed", async () => {
  const started = start();
  const disposed = started.runtime.dispose();
  await expect(started.process.result).rejects.toThrow("Runtime was disposed while running a command");
  await disposed;
});
