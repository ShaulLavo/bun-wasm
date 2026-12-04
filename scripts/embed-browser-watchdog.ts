// The hang report for scripts/embed-browser.test.ts. It runs on its own thread so its deadline
// still fires while synchronous setup (site verification, file reads) blocks the test's thread.
import { writeSync } from "node:fs";
import { parentPort } from "node:worker_threads";

export type WatchdogMessage =
  | { kind: "start"; at: number; reportAfterMs: number }
  | { kind: "phase"; name: string; at: number }
  | { kind: "line"; text: string }
  | { kind: "fail"; at: number };

const port = parentPort;
if (!port) throw new Error("embed-browser-watchdog.ts runs only as a worker");

let started = 0;
let phase = "setup";
let phaseStarted = 0;
let reported = false;
const lines: string[] = [];

/**
 * Prints once per test: the phase, how long it has lasted, and the last console lines. It writes
 * to stderr directly: Bun routes a worker's console through the test's thread, which may be blocked.
 */
function report(why: string, at: number): void {
  if (reported) return;
  reported = true;
  writeSync(2, `${why} in ${phase}, ${at - phaseStarted} ms into that phase and ${at - started} ms into the test. The last ${lines.length} console lines:\n${lines.join("\n")}\n`);
}

port.on("message", (message: WatchdogMessage) => {
  switch (message.kind) {
    case "start":
      started = message.at;
      phaseStarted = message.at;
      setTimeout(() => report("The embed test is near its limit", Date.now()), message.reportAfterMs);
      return;
    case "phase":
      phase = message.name;
      phaseStarted = message.at;
      return;
    case "line":
      lines.push(message.text);
      if (lines.length > 40) lines.shift();
      return;
    case "fail":
      report("The embed test failed", message.at);
      port.postMessage("reported");
  }
});
