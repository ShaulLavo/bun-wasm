import { afterEach, expect } from "bun:test";
import { createRuntime } from "waffle";
import { startBun } from "../../src/run-bun.js";
import { test } from "./hang-cap.ts";

const DISPOSED = "Runtime was disposed while running a command";

const unhandled: unknown[] = [];
const record = (reason: unknown) => void unhandled.push(reason);
afterEach(() => {
  process.off("unhandledRejection", record);
  unhandled.length = 0;
});

// No Bun adapter is installed: disposal wins while the command is still starting.
const memoryRuntime = () => createRuntime({ filesystem: { mode: "memory" } });

/** Waits for `result` to reject without handling it, then lets the process report it. */
async function settled(result: Promise<unknown>): Promise<void> {
  while (Bun.peek.status(result) === "pending") await Bun.sleep(1);
  await Bun.sleep(0);
  expect(Bun.peek.status(result)).toBe("rejected");
}

test("disposing the runtime under a Bun process whose result nobody reads rejects nothing unhandled", async () => {
  process.on("unhandledRejection", record);
  const runtime = memoryRuntime();
  const started = startBun(runtime, ["-e", "0"]);
  await runtime.dispose();
  await settled(started.result);
  expect(unhandled).toEqual([]);
});

test("an awaited Bun result still rejects when the runtime is disposed", async () => {
  const runtime = memoryRuntime();
  const started = startBun(runtime, ["-e", "0"]);
  const disposed = runtime.dispose();
  await expect(started.result).rejects.toThrow(DISPOSED);
  await disposed;
});
