import { spawn } from "node:child_process";

/** Own the subprocess group until it has stopped, including cancellation. */
export async function inputCommand(command: string, args: readonly string[], options: {
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal: AbortSignal;
}): Promise<void> {
  options.signal.throwIfAborted();
  const child = spawn(command, args.slice(), { cwd: options.cwd, env: options.env, stdio: "inherit", detached: true });
  let escalation: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    send("SIGTERM");
    escalation ??= setTimeout(() => send("SIGKILL"), 5000);
  };
  function send(signal: NodeJS.Signals): void {
    if (!child.pid) return;
    try { process.kill(-child.pid, signal); }
    catch (error) { if (!(error instanceof Error) || !("code" in error) || error.code !== "ESRCH") throw error; }
  }
  options.signal.addEventListener("abort", stop, { once: true });
  if (options.signal.aborted) stop();
  try {
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => code === 0 ? resolve() : reject(new Error(`${command} exited ${code}, signal ${signal}`)));
    });
    options.signal.throwIfAborted();
  } finally {
    options.signal.removeEventListener("abort", stop);
    if (escalation) clearTimeout(escalation);
  }
}
