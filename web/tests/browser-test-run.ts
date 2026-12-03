import { rm } from "node:fs/promises";

// One standalone browser test's server, browser launch and scratch directory.
// Cleanup runs once, closes the browser before stopping the server, and always
// removes the scratch directory. SIGINT exits 130, SIGTERM 143, and the
// deadline exits 1, each after cleanup. The first of these picks the status;
// the signal handlers stay installed, so a repeated signal never interrupts
// the teardown already in flight.

export interface TestServer {
  stop(closeActiveConnections?: boolean): void;
}

export interface TestBrowser {
  close(): Promise<void>;
}

export interface TestProcess {
  on(signal: "SIGINT" | "SIGTERM", listener: () => void): unknown;
  exit(code: number): void;
}

export interface BrowserTestRun<B extends TestBrowser> {
  server?: TestServer;
  /** Assign before awaiting, so an interruption during launch still closes the browser once launch settles. */
  browserLaunch?: Promise<B>;
  scratch?: string;
  cleanup(): Promise<void>;
  /** Cancels the deadline, then cleans up. Call from the test's `finally`. */
  finish(): Promise<void>;
}

export function browserTestRun<B extends TestBrowser>(label: string, deadlineMs = 60_000, host: TestProcess = process): BrowserTestRun<B> {
  let cleanupTask: Promise<void> | undefined;
  const run: BrowserTestRun<B> = {
    cleanup() {
      cleanupTask ??= release(run);
      return cleanupTask;
    },
    finish() {
      clearTimeout(deadline);
      return run.cleanup();
    },
  };
  let exiting = false;
  const exitAfterCleanup = (code: number) => {
    if (exiting) return;
    exiting = true;
    void run.cleanup().finally(() => host.exit(code));
  };
  host.on("SIGINT", () => exitAfterCleanup(130));
  host.on("SIGTERM", () => exitAfterCleanup(143));
  const deadline = setTimeout(() => {
    console.error(`${label} exceeded ${deadlineMs / 1000} seconds`);
    exitAfterCleanup(1);
  }, deadlineMs);
  return run;
}

async function release(run: BrowserTestRun<TestBrowser>): Promise<void> {
  try {
    // A failed launch has nothing to close; its rejection belongs to the test, not cleanup.
    const browser = await run.browserLaunch?.catch(() => undefined);
    await browser?.close();
  } finally {
    run.server?.stop(true);
    if (run.scratch) await rm(run.scratch, { recursive: true, force: true });
  }
}
